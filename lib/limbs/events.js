/**
 * herdr-core 事件订阅 —— 不轮询、不读屏。
 *
 * ## 传输层是什么
 *
 * **Unix domain socket，不是 HTTP。**
 *
 *   unix:///run/user/<uid>/herdr-core/default.sock
 *
 * 协议是 JSON-RPC 2.0，**一行一个 JSON 帧**（`\n` 分隔）。请求/响应之外，
 * 服务端会主动往下推 `method: "event"` 的通知帧 —— 这就是订阅通道：
 *
 *   → {"jsonrpc":"2.0","id":1,"method":"events.subscribe","params":{}}
 *   ← {"jsonrpc":"2.0","id":1,"result":{"seq":1475,"terminals":[...]}}
 *   ← {"jsonrpc":"2.0","method":"event","params":{
 *        "type":"status","terminal":"t4q","seq":1480,
 *        "data":{"reported":true,"status":{"state":"working"}}}}
 *
 * 订阅是**长连接**：连上后持续推，直到 socket 关闭。
 *
 * ## 为什么需要它
 *
 * 之前用「每秒轮询 terminal.list + 读 80 行屏幕」判断任务是否完成，问题是：
 *   - 每秒 2 个请求，白烧 CPU 和 socket
 *   - 屏幕输出会被截断，靠正则猜退出码很脆
 *   - 延迟最多 1 秒
 *
 * 事件流里本来就有全部信号，而且**退出码是直接给的**：
 *
 *   type=created     终端建立
 *   type=foreground  前台进程变化
 *   type=status      OSC 7501 上报的状态（working / done / error）
 *   type=turn        回合结束，带 state
 *   type=finished    进程退出，带 exit_code / reason / signal
 *   type=removed     终端被删
 *
 * 注意一个实测细节：shell 托管模式下子进程退出后，core 会把 status 清成
 * `null`，紧接着还会有 foreground 事件。所以**判定必须先落定、后忽略**，
 * 不能"看到 status=null 就当没完成"。
 */

import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'

function defaultSocket() {
  const uid = process.getuid?.() ?? os.userInfo().uid
  return path.join('/run/user', String(uid), 'herdr-core', 'default.sock')
}

/**
 * 常驻订阅器。
 *
 * 用法：
 *   const bus = new EventBus({ socketPath })
 *   await bus.start()
 *   bus.on('event', ({type, terminal, data}) => ...)
 *   bus.close()
 *
 * 断线会自动重连（指数退避，上限 30 秒）。重连后 seq 会跳变，
 * 消费方应把「重连」当成一次全量失效。
 */
export class EventBus extends EventEmitter {
  constructor({ socketPath, logger } = {}) {
    super()
    this.socketPath = socketPath || defaultSocket()
    this.logger = logger ?? console
    this.sock = null
    this.buf = ''
    this.started = false
    this.retry = 0
    this.timer = null
    this.seq = 0
    this._id = 1
  }

  async start() {
    if (this.started) return this
    this.started = true
    this._connect()
    return this
  }

  _connect() {
    if (!this.started) return
    const sock = net.createConnection(this.socketPath)
    this.sock = sock
    sock.setEncoding('utf8')
    this.buf = ''

    sock.on('connect', () => {
      this.retry = 0
      // 订阅；params 留空表示"全部事件"
      sock.write(JSON.stringify({ jsonrpc: '2.0', id: this._id++, method: 'events.subscribe', params: {} }) + '\n')
      this.emit('connected')
    })

    sock.on('data', (chunk) => {
      this.buf += chunk
      let nl
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim()
        this.buf = this.buf.slice(nl + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        this._handle(msg)
      }
    })

    const onDrop = (err) => {
      if (this.sock !== sock) return
      this.sock = null
      try { sock.destroy() } catch {}
      if (!this.started) return
      this.emit('disconnected', err)
      // 指数退避重连：1s, 2s, 4s, ... 上限 30s
      const delay = Math.min(30000, 1000 * 2 ** this.retry++)
      this.timer = setTimeout(() => this._connect(), delay)
      this.timer.unref?.()
    }
    sock.on('error', onDrop)
    sock.on('close', () => onDrop())
  }

  _handle(msg) {
    // 订阅回执：带 seq 和首帧快照
    if (msg.id !== undefined && msg.result) {
      const r = msg.result
      if (typeof r.seq === 'number') this.seq = r.seq
      this.emit('subscribed', r)
      return
    }
    if (msg.method === 'event') {
      const p = msg.params ?? {}
      if (typeof p.seq === 'number') this.seq = p.seq
      this.emit('event', { type: p.type, terminal: p.terminal, data: p.data, seq: p.seq })
      return
    }
    if (msg.error) {
      this.emit('error', new Error(msg.error.message ?? JSON.stringify(msg.error)))
    }
  }

  close() {
    this.started = false
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    try { this.sock?.destroy() } catch {}
    this.sock = null
  }
}

/**
 * 单次订阅（一次性等待）：开一条临时连接，等到满足条件的那条事件就关。
 *
 * 适合「派了任务，等它结束」这种一次性的场景 —— 不用在 DSH 进程里
 * 维护常驻连接，也不会把事件泄漏到别的任务上。
 *
 * @param {object} opts
 * @param {string} [opts.socketPath]
 * @param {string} opts.terminal 关注的终端地址
 * @param {(ev: {type: string, data: any}) => boolean} opts.match 命中就 resolve
 * @param {number} [opts.timeoutMs] 超时后 reject
 */
export function waitForEvent({ socketPath, terminal, match, timeoutMs = 3600_000 }) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath || defaultSocket())
    sock.setEncoding('utf8')
    let buf = ''
    let done = false

    const finish = (fn, v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { sock.destroy() } catch {}
      fn(v)
    }
    const timer = setTimeout(
      () => finish(reject, new Error(`waitForEvent timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    timer.unref?.()

    sock.on('connect', () => {
      sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events.subscribe', params: {} }) + '\n')
    })
    sock.on('error', (e) => finish(reject, e))
    sock.on('close', () => finish(reject, new Error('event socket closed before match')))
    sock.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line || done) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.method !== 'event') continue
        const p = msg.params ?? {}
        if (p.terminal !== terminal) continue
        try {
          if (match({ type: p.type, data: p.data })) {
            finish(resolve, { type: p.type, data: p.data })
          }
        } catch (e) {
          finish(reject, e)
        }
      }
    })
  })
}
