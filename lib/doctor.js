/**
 * 自检 —— 一次跑完所有"会坏的地方"，不用再靠猜。
 *
 * ## 为什么需要它
 *
 * 这套系统有几处沉默失败点，坏了以后表现都很像"没反应"：
 *
 *   1. herdr-core socket 不通        → 所有调用超时
 *   2. `events.subscribe` 不工作      → 任务跑完不回调（但任务本身是成功的）
 *   3. `spaces[0]` 不是 home          → 布局写入被安全闸拒绝
 *   4. 登记的终端已经 finished        → App 里空壳，看不到东西
 *   5. 事件通道用错 id（名字 vs 地址）→ 事件永远匹配不上
 *
 * 这些都不会抛异常，只会"安静地不工作"。所以要有一次显式自检。
 *
 * ## 原则
 *
 * **只读。** 不创建终端、不写 doc、不改任何状态。
 * 每一项返回 ok / warn / fail 加一句人话解释。
 */

import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

function defaultSocket() {
  const uid = process.getuid?.() ?? os.userInfo().uid
  return path.join('/run/user', String(uid), 'herdr-core', 'default.sock')
}

function call(socketPath, method, params = {}, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath)
    const id = Math.floor(Math.random() * 1e9)
    let buf = ''
    let settled = false
    const finish = (fn, v) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { sock.destroy() } catch {}
      fn(v)
    }
    const timer = setTimeout(() => finish(reject, new Error(`${method} 超时 ${timeoutMs}ms`)), timeoutMs)
    sock.setEncoding('utf8')
    sock.on('error', (e) => finish(reject, e))
    sock.on('close', () => { if (!settled) finish(reject, new Error('连接提前关闭')) })
    sock.on('connect', () => sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'))
    sock.on('data', (chunk) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      let msg
      try { msg = JSON.parse(buf.slice(0, nl).trim()) } catch { return }
      if (msg.error) finish(reject, new Error(msg.error.message ?? JSON.stringify(msg.error)))
      else finish(resolve, msg.result)
    })
  })
}

/** 一次自检的结果集合。 */
export class Doctor {
  constructor({ socketPath, logger } = {}) {
    this.socketPath = socketPath || defaultSocket()
    this.logger = logger ?? console
    this.checks = []
  }

  _add(name, level, detail) {
    this.checks.push({ check: name, level, detail })
    return { check: name, level, detail }
  }

  /** 1. socket 通不通 + 对方是谁。 */
  async probe() {
    const t0 = Date.now()
    try {
      const hello = await call(this.socketPath, 'hello', {}, 4000)
      const ms = Date.now() - t0
      const ver = hello?.version ?? hello?.core ?? '未知版本'
      return this._add('probe', 'ok', `herdr-core 可达（${ver}，${ms}ms）`)
    } catch (err) {
      return this._add('probe', 'fail', `连不上 ${this.socketPath}：${err?.message ?? err}`)
    }
  }

  /**
   * 2. 事件订阅能不能用。
   *
   * 这是最容易坏、又最难发现的一项：坏了以后任务照跑，
   * 但完成通知永远不来，表现就是"撒手之后就没了"。
   */
  async events() {
    return new Promise((resolve) => {
      const sock = net.createConnection(this.socketPath)
      sock.setEncoding('utf8')
      let buf = ''
      let done = false
      const finish = (r) => {
        if (done) return
        done = true
        clearTimeout(timer)
        try { sock.destroy() } catch {}
        resolve(r)
      }
      const timer = setTimeout(
        () => finish(this._add('events', 'fail', '订阅 4 秒内没有回执，完成通知不会到达')),
        4000,
      )
      sock.on('error', (e) => finish(this._add('events', 'fail', `订阅出错：${e?.message ?? e}`)))
      // 注意：判定完之后我们会主动 destroy，那也会触发 close。
      // 所以 close 只在"还没判定过"时才算失败，否则会重复记一条假失败。
      sock.on('close', () => {
        if (done) return
        finish(this._add('events', 'fail', '订阅连接提前关闭'))
      })
      sock.on('connect', () => {
        sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events.subscribe', params: {} }) + '\n')
      })
      sock.on('data', (chunk) => {
        buf += chunk
        const nl = buf.indexOf('\n')
        if (nl < 0) return
        let msg
        try { msg = JSON.parse(buf.slice(0, nl).trim()) } catch { return }
        if (msg.error) {
          return finish(this._add('events', 'fail', `订阅被拒：${msg.error.message}`))
        }
        const seq = msg.result?.seq
        const n = Array.isArray(msg.result?.terminals) ? msg.result.terminals.length : 0
        finish(this._add('events', 'ok', `订阅正常（seq=${seq}，快照 ${n} 个终端）`))
      })
    })
  }

  /**
   * 3. 布局文档能不能安全写。
   *
   * 重点看 `spaces[0]` 是不是 home —— 是别人的地盘，
   * 一写就会被 hc-layout 下次运行时覆盖，而且可能误伤。
   */
  async layout() {
    try {
      const res = await call(this.socketPath, 'doc.get', { name: 'herdr-app' })
      const value = res?.value
      if (!value || !Array.isArray(value.spaces)) {
        return this._add('layout', 'warn', '布局文档为空，下次登记时会新建')
      }
      const first = value.spaces[0]
      const mine = value.spaces.filter((s) => String(s?.name ?? '').startsWith('spine'))
      if (!first) return this._add('layout', 'warn', '没有任何 space')
      if (first.name !== 'home') {
        return this._add(
          'layout',
          'fail',
          `spaces[0] 是「${first.name}」而不是 home —— 安全闸会拒绝写入，布局登记全部失效`,
        )
      }
      const tabCount = mine.reduce((n, s) => n + (s.tabs?.length ?? 0), 0)
      return this._add(
        'layout',
        'ok',
        `可写（spaces[0]=home，共 ${value.spaces.length} 个 space，其中 ${mine.length} 个 spine / ${tabCount} 个 tab）`,
      )
    } catch (err) {
      return this._add('layout', 'fail', `读不到 herdr-app：${err?.message ?? err}`)
    }
  }

  /**
   * 4. 登记过的终端是不是还活着。
   *
   * App 只渲染活着的终端，finished 的会让 tab 变成空壳。
   */
  async registry() {
    try {
      const res = await call(this.socketPath, 'doc.get', { name: 'herdr-app' })
      const spaces = res?.value?.spaces ?? []
      const listed = await call(this.socketPath, 'terminal.list', { all: true })
      const arr = Array.isArray(listed) ? listed : (listed?.terminals ?? [])
      const byAddr = new Map(arr.map((t) => [t.address, t]))

      const stale = []
      let refs = 0
      for (const s of spaces) {
        if (!String(s?.name ?? '').startsWith('spine')) continue
        for (const tab of s.tabs ?? []) {
          const walk = (n) => {
            if (!n) return
            if (n.type === 'block') {
              refs++
              const addr = n.content?.terminal
              const t = byAddr.get(addr)
              if (!t || t.state !== 'live') stale.push(`${s.name}/${tab.name}→${addr}`)
            }
            for (const c of n.children ?? []) walk(c)
          }
          walk(tab.root)
        }
      }
      if (refs === 0) return this._add('registry', 'ok', '没有 spine 布局引用（尚无任务）')
      if (stale.length === 0) return this._add('registry', 'ok', `${refs} 个引用全部指向活终端`)
      return this._add(
        'registry',
        'warn',
        `${stale.length}/${refs} 个引用指向已结束终端（App 里是空壳）：${stale.slice(0, 3).join(', ')}`,
      )
    } catch (err) {
      return this._add('registry', 'fail', `检查失败：${err?.message ?? err}`)
    }
  }

  /** 5. 插件自己的状态：监视器、台账、学习样本。 */
  async internal({ spine } = {}) {
    const parts = []
    if (spine) {
      parts.push(`监视中 ${spine.watchers?.size ?? 0} 个`)
      parts.push(`台账 ${spine.history?.length ?? 0} 条`)
    }
    if (!parts.length) return this._add('internal', 'ok', '无运行时状态可查')
    return this._add('internal', 'ok', parts.join('，'))
  }

  /** 全部跑一遍。 */
  async runAll(ctx = {}) {
    this.checks = []
    await this.probe()
    // socket 不通后面没意义
    if (this.checks[0]?.level === 'fail') return this.checks
    await this.events()
    await this.layout()
    await this.registry()
    await this.internal(ctx)
    return this.checks
  }
}

/** 把检查结果排成人话。 */
export function renderReport(checks) {
  const icon = { ok: '✅', warn: '⚠️', fail: '❌' }
  const lines = checks.map((c) => `${icon[c.level] ?? '·'} ${c.check.padEnd(10)} ${c.detail}`)
  const bad = checks.filter((c) => c.level === 'fail').length
  const warn = checks.filter((c) => c.level === 'warn').length
  lines.push('')
  lines.push(bad ? `有 ${bad} 项失败${warn ? `、${warn} 项警告` : ''}` : warn ? `全部通过，${warn} 项警告` : '全部通过')
  return lines.join('\n')
}
