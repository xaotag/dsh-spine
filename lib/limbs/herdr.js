/**
 * herdr 肢体 —— 直连 herdr-core，用 OSC 7501 上报状态。
 *
 * ## 为什么是 herdr-core，不是 TUI
 *
 * 手机 Herdr App 的 Inbox **只认 herdr-core**。TUI 那套（`~/.config/herdr/herdr.sock`、
 * `pane.*` 方法）是给 herdr CLI/界面自己用的，App 看不到 —— 起在 TUI 里的东西，
 * App 永远显示 "No agents yet"。
 *
 * doc 原文（herdr-core README）：
 *   "An agent can say it is working, done, blocked, or in error through OSC 7501,
 *    the Program Status Protocol. Core stores what it reports.
 *    It does not guess from screen text or recognize agent brands.
 *    A program that does not report status has none."
 *
 * 所以可见性的关键不是「有没有 pane」，而是**程序有没有自己上报状态**。
 *
 * ## 两个实测坑（都踩过）
 *
 * 1. **OSC 格式**：只有 `state=working` 这种 `key=value` 形式被解析。
 *    `working` / `state:working` / `app=pi;state=working` 全部无效（status 为 null）。
 * 2. **必须从脚本文件跑**：把整条命令塞进 `bash -lc "..."` 时，参数会被
 *    `terminal.run` 拆开，sleep/printf 根本没执行（终端立刻 finished）。
 *    写成文件再 `bash /tmp/x.sh` 才稳定。
 */

import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { writeFile } from 'node:fs/promises'

import { waitForEvent } from './events.js'

import { Limb, LimbError, normalizeStatus, STATUS } from '../protocol.js'

/** 默认 socket 路径：herdr-core（App 认的那一套）。 */
function defaultSocket() {
  const uid = process.getuid?.() ?? os.userInfo().uid
  return path.join('/run/user', String(uid), 'herdr-core', 'default.sock')
}

/**
 * 把任意标签变成 herdr 能接受的 name。
 *
 * 约束（来自 core 的报错）：
 *   1-32 个字符，只能用 a-z 0-9 - _ .，且首个字符是字母或数字，
 *   不能长得像终端 id（如 t7）。
 *
 * 中文/大写等一律替换成 '-'，去掉首尾多余符号；为空则给个兜底名。
 * 人读的中文标签仍然保留在 App 布局的 tab 名里。
 */
export function safeName(raw) {
  const original = String(raw ?? '')
  // 官方约束（herdr v0.9.5 文档原文）：
  //   Names must match [a-z][a-z0-9_-]{0,31} and be unique among live agents.
  // 即：首字符必须是 a-z 字母，后续只能 a-z 0-9 _ -，长度 ≤32，**不允许点号**。
  let s = original
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')   // 点号也换成连字符
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 32)

  // 首字符必须是小写字母；中文名会整段塌空，用时间戳保唯一
  if (!/^[a-z]/.test(s)) {
    const stamp = Date.now().toString(36).slice(-6)
    const ascii = s.replace(/^[0-9]+/, '')
    s = ascii ? `t-${ascii}-${stamp}` : `t-${stamp}`
  }
  return s.slice(0, 32)
}

/** 屏幕里是否已经出现结束标记。 */
// ── 状态自报（OSC 7501 / Program Status Protocol）────────────────────────
//
// 格式实测：`ESC ] 7501 ; state=<state> ESC \`
// 终止符必须是 ESC \（ST），不是 BEL。payload 用 key=value。
const OSC = (state) => `printf '\\033]7501;state=${state}\\033\\\\'`

/**
 * 把命令包成脚本。
 *
 * 两种执行形态都用它：
 *   - shell 托管（默认）：脚本被投进长驻 shell 执行，终端不退出
 *   - 直接 argv：脚本本身是终端主进程，跑完终端结束
 *
 * 原命令放子 shell，保证即使它自己 exit / set -e 提前退出，外层仍能拿到退出码。
 *
 * 除了 OSC 状态，还在屏幕打两个结束标记 —— shell 托管时进程不退出，
 * 「跑完了」只能靠屏幕内容判断（见 screenFinished / screenExitCode）。
 */
function buildScript(cmd, title) {
  const lines = ['#!/bin/bash']
  // 先把终端标题设成任务名：App 里每个 terminal 区块的标题栏读的就是它。
  if (title) {
    const safe = String(title).replace(/[\\'\u0000-\u001f]/g, ' ').slice(0, 60)
    lines.push(`printf '\\033]0;%s\\007' '${safe}'`)
  }
  lines.push(
    OSC('working'),
    `( ${cmd}`,
    ')',
    '__spine_rc=$?',
    `if [ "$__spine_rc" -eq 0 ]; then ${OSC('done')}; else ${OSC('error')}; fi`,
    // 结束标记：一行，人能看懂，程序也能读。
    // 必须是可见文本 —— 清屏/覆盖掉的话 status 判定就读不到了。
    `if [ "$__spine_rc" -eq 0 ]; then echo "[spine] 完成 exit=0"; else echo "[spine] 失败 exit=$__spine_rc"; fi`,
    '',
  )
  return lines.join('\n')
}

export function screenFinished(text) {
  return /\[spine\] (完成|失败) exit=\d+/.test(String(text ?? ''))
}

/** 从屏幕里的结束标记取退出码；没标记就返回 null。 */
export function screenExitCode(text) {
  const m = String(text ?? '').match(/\[spine\] (?:完成|失败) exit=(\d+)/g)
  if (!m || !m.length) return null
  // 取最后一次（同一终端可能跑过多条命令）
  const last = m[m.length - 1].match(/(\d+)/)
  return last ? Number(last[1]) : null
}

export class HerdrLimb extends Limb {
  name = 'herdr'
  label = 'herdr 终端'

  constructor({ socketPath, timeoutMs = 30000 } = {}) {
    super()
    this.socketPath = socketPath || defaultSocket()
    this.timeoutMs = timeoutMs
    this._seq = 0
    /** shell 托管的实体：address → {scriptPath, startedAt}。 */
    this._hosted = new Map()
  }

  /** 一次性 JSON-RPC：连接 → 发请求 → 收结果 → 断开。 */
  _call(method, params = {}, { timeoutMs } = {}) {
    const budget = timeoutMs ?? this.timeoutMs
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.socketPath)
      const id = ++this._seq
      let buf = ''
      let settled = false

      const finish = (fn, value) => {
        if (settled) return
        settled = true
        try { sock.destroy() } catch {}
        fn(value)
      }

      const timer = setTimeout(() => {
        finish(reject, new LimbError(`herdr ${method} timed out after ${budget}ms`, {
          limb: this.name, code: 'TIMEOUT',
        }))
      }, budget + 2000)

      sock.setEncoding('utf8')
      sock.on('error', (err) => {
        clearTimeout(timer)
        finish(reject, new LimbError(`herdr socket error: ${err.message}`, {
          limb: this.name, cause: err, code: 'SOCKET',
        }))
      })

      sock.on('connect', () => {
        sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })

      sock.on('data', (chunk) => {
        buf += chunk
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          let msg
          try { msg = JSON.parse(line) } catch { continue }
          if (msg.id !== id) continue
          clearTimeout(timer)
          if (msg.error) {
            finish(reject, new LimbError(`herdr ${method} failed: ${msg.error.message || JSON.stringify(msg.error)}`, {
              limb: this.name, code: msg.error.code,
            }))
          } else {
            finish(resolve, msg.result)
          }
        }
      })

      sock.on('close', () => {
        clearTimeout(timer)
        if (!settled) {
          finish(reject, new LimbError(`herdr ${method}: socket closed before reply`, {
            limb: this.name, code: 'CLOSED',
          }))
        }
      })
    })
  }

  /**
   * 保证 name 不与任何**活着的**终端重名。
   *
   * herdr 的约束（实测报错原文）：
   *   a live terminal is already named "pnpm-test"
   *
   * 不复用同名终端 —— 那是上一次的任务，屏幕和状态混在一起没意义。
   * 直接加短后缀开新的。查真实列表而不是内存集合，这样 DSH 重启后也正确。
   */
  async _uniqueName(base) {
    let taken = new Set()
    try {
      const arr = await this._all()
      taken = new Set(
        arr.filter((t) => t.state === 'live' && t.name).map((t) => t.name),
      )
    } catch {
      // 查不到就退回不加后缀，让 herdr 自己的错误暴露出来
      return base
    }
    let n = base
    let i = 1
    while (taken.has(n) && i < 50) {
      const suffix = `-${(++i).toString(36)}`
      n = base.slice(0, 32 - suffix.length) + suffix
    }
    return n
  }

  async probe() {
    try {
      const hello = await this._call('hello', {}, { timeoutMs: 3000 })
      return { available: true, detail: `herdr-core ${hello?.version ?? '?'}` }
    } catch (err) {
      return { available: false, detail: err?.message ?? String(err) }
    }
  }

  /**
   * 把 core 的终端记录规整成统一形状。
   *
   * 状态优先取程序自己上报的 `status.state`（OSC 7501）；
   * 没有上报时退回 `state`（live/finished）——那只说明进程死活，不是 agent 状态。
   */
  _normalize(t) {
    const reported = t.status?.state ?? null
    const status = reported
      ? normalizeStatus(reported, { exitCode: t.exit_code })
      : normalizeStatus(t.state === 'finished' ? 'done' : t.state === 'live' ? 'working' : null, {
        exitCode: t.exit_code,
      })
    return {
      id: t.name || t.address,
      name: t.name || t.address,
      address: t.address,
      status,
      reported,
      title: t.title || '',
      cwd: t.cwd || '',
      pid: t.pid ?? null,
      exitCode: t.exit_code ?? null,
      createdAt: t.created_ms ?? null,
      raw: t,
    }
  }

  async _all() {
    const res = await this._call('terminal.list', { all: true })
    const arr = Array.isArray(res) ? res : (res?.terminals ?? [])
    return arr
  }

  async list() {
    // all=true 才包含已结束的终端：否则跑完的实体会从列表消失，
    // 监视器误判成"不见了"，也拿不到 exit_code。
    const rows = (await this._all()).map((t) => this._normalize(t))

    // shell 托管的实体：进程不退出，state 永远是 live，
    // 所以完成与否只能看屏幕上有没有结束标记。
    for (const e of rows) {
      if (!this._hosted.has(e.address)) continue
      try {
        const screen = await this.read(e.address, { lines: 80 })
        if (screenFinished(screen)) {
          e.status = STATUS.DONE
          e.exitCode = screenExitCode(screen)
        } else {
          e.status = STATUS.WORKING
          e.exitCode = null
        }
      } catch {
        // 读不到屏就保持原判，不硬改
      }
    }
    return rows
  }

  /**
   * 起实体：**终端托管一个长驻 shell，命令投进 shell 执行**。
   *
   * 这是实测 + 官方文档共同指向的正确形态。区别在于：
   *
   *   错误做法：argv = ['bash', script]    命令是主进程 → 跑完终端 finished
   *                                         → App 的 herdr-app 布局里那块就空了
   *   正确做法：argv = ['bash','-l']       终端是 shell，命令 send 进去
   *            terminal.send(脚本)         → 命令跑完 shell 还在 → 终端保持 live
   *                                         → App 一直渲染，屏幕留着，还能直接接管打字
   *
   * 文档原文：Use pane commands for shells, tests, servers, CI watchers,
   * and other ordinary terminal processes. A pane exists whether or not it
   * contains an agent.
   */
  async run({ name, cmd, argv, cwd } = {}) {
    const params = { background: true }
    // name 约束（官方原文）：[a-z][a-z0-9_-]{0,31}，且活终端间唯一。
    // 中文会被拒；同名活终端会被拒，所以统一走 safeName + 去重。
    if (name) params.name = await this._uniqueName(safeName(name))
    if (cwd) params.cwd = cwd

    // 显式给了 argv 就照用（调用方自负责）；否则托管 shell。
    const hostShell = !(Array.isArray(argv) && argv.length)
    params.argv = hostShell ? ['bash', '-l'] : argv

    const res = await this._call('terminal.run', params, { timeoutMs: Math.max(this.timeoutMs, 30000) })
    const entity = this._normalize(res)

    if (hostShell) {
      // 等 shell 就绪再投命令，否则 send 可能落进未初始化的终端
      await this._waitReady(entity.address)
      const scriptPath = path.join(
        os.tmpdir(),
        `spine-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.sh`,
      )
      await writeFile(scriptPath, buildScript(String(cmd ?? ''), name), { mode: 0o700 })
      // 用 `bash <script>` 而不是 source：退出码能拿到，且不污染当前 shell
      await this._call('terminal.send', { terminal: entity.address, text: `bash ${scriptPath}` })
      entity.shellHosted = true
      entity.scriptPath = scriptPath
      this._hosted.set(entity.address, { scriptPath, startedAt: Date.now() })
    }

    return entity
  }

  /** 等终端能接收输入（出现提示符或读屏不再变化）。 */
  async _waitReady(addr, { timeoutMs = 8000 } = {}) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const txt = await this.read(addr, { lines: 5 })
        // 提示符出现即视为就绪
        if (/[$#]\s*$/.test(String(txt).trimEnd())) return true
      } catch {}
      await new Promise((r) => setTimeout(r, 150))
    }
    return false
  }

  async send(id, text) {
    await this._call('terminal.send', { terminal: id, text: String(text) })
  }

  async keys(id, keys) {
    await this._call('terminal.keys', { terminal: id, keys })
  }

  async read(id, { lines = 120 } = {}) {
    const res = await this._call('terminal.read', { terminal: id, lines })
    if (typeof res === 'string') return res
    return res?.text ?? ''
  }

  async wait(id, { timeoutMs = 300000 } = {}) {
    const res = await this._call('terminal.wait', { terminal: id, timeoutMs }, { timeoutMs })
    const status = res?.status === 'done' ? STATUS.DONE : STATUS.IDLE
    return { status, exitCode: res?.exit_code ?? null, raw: res }
  }

  async kill(id) {
    await this._call('terminal.kill', { terminal: id })
  }

  /**
   * 删除一个实体。运行中的不硬删（会留孤儿进程）。
   *
   * ## 为什么 live 也能删（仅限托管的空闲 shell）
   *
   * spine 的终端是**长驻 shell 托管**的（`bash -l` + `terminal.send`），
   * 所以任务跑完后终端永远停在 `live` 的提示符上 —— 它永远不会变成
   * `finished`。早先这里一律要求 `state === 'finished'`，结果
   * `cleanup: true` 从来没有一次真的生效，只会打出
   *   `herdr t63 is still live; kill it before rm`
   * 而终端越攒越多。
   *
   * 关键在：那条约束（不硬删活进程）对「空闲 shell」并不成立 ——
   * 前台已经没有任务了，kill 掉一个停在提示符的 bash 不会产生孤儿。
   * 所以判据从「终端 finished 了吗」换成「**里面还有活着的前台进程吗**」：
   *
   *   - 前台还是我们起的 bash / shell → 空闲，kill 后 rm
   *   - 前台是别的进程 → 真在干活，拒绝（保持原来的保护）
   *
   * 只对 shell 托管的地址生效？不需要 —— 这个判据本身是安全的，
   * 对任何终端都能问：前台是不是一个没人用的 shell。
   */
  async rm(id) {
    const arr = await this._all()
    const hit = arr.find((t) => t.address === id || t.name === id)
    if (hit && hit.state !== 'finished') {
      const fg = hit.foreground?.name ?? hit.foreground ?? null
      const fgName = typeof fg === 'string' ? fg : fg?.name ?? ''
      // 空闲判据：前台就是 shell 本身（没有子任务在跑）
      const idleShell = /^(bash|sh|zsh|dash|-bash|login)$/i.test(String(fgName).trim())
      if (!idleShell) {
        throw new LimbError(`herdr ${id} is still ${hit.state} (foreground: ${fgName || '未知'}); kill it before rm`, {
          limb: this.name, code: 'NOT_FINISHED',
        })
      }
      // 任务已结束、前台只剩提示符 —— 先结束这个 shell，再删
      await this.kill(id)
    }
    await this._call('terminal.rm', { terminal: id })
  }

  /**
   * 盯一个终端到结束 —— 纯事件驱动，不轮询、不读屏。
   *
   * 三个信号源，谁先到算谁：
   *   1. `status` 事件 state=done/error —— OSC 7501 上报的状态（最快，最准）
   *   2. `finished` 事件 —— 进程真的退出了（非 shell 托管时才有）
   *   3. `removed` 事件 —— 终端被删掉
   *
   * 为什么不读屏：屏幕输出会被截断，靠正则猜退出码很脆；
   * 而事件里的 `exit_code` 是 core 直接给的。
   *
   * @returns {Promise<{ok: boolean, exitCode: number|null, reason?: string}>}
   */
  async watchTerminal(addr, { timeoutMs = 3600_000 } = {}) {
    const ev = await waitForEvent({
      socketPath: this.socketPath,
      terminal: addr,
      timeoutMs,
      match: (e) => {
        if (e.type === 'status') {
          const st = e.data?.status?.state
          if (st === 'done') return true
          if (st === 'error' || st === 'blocked') return true
          return false
        }
        if (e.type === 'finished' || e.type === 'removed') return true
        return false
      },
    })

    if (ev.type === 'finished') {
      const code = ev.data?.exit_code ?? null
      return { ok: code === 0, exitCode: code, reason: ev.data?.reason }
    }
    if (ev.type === 'removed') {
      return { ok: false, exitCode: null, reason: 'terminal removed' }
    }

    // status 事件
    const st = ev.data?.status?.state
    if (st === 'done') {
      // OSC 没带退出码，回到终端记录里取一次（一次性，不是轮询）
      let code = null
      try {
        const rows = await this.list()
        code = rows.find((x) => x.address === addr)?.exitCode ?? null
      } catch {}
      return { ok: true, exitCode: code }
    }
    return { ok: false, exitCode: null, reason: `reported state=${st}` }
  }

  capabilities() {
    // App 的可见性靠 OSC 上报 + core 的 Inbox，不需要手工改布局文档
    return { wait: true, keys: true, pin: false, rm: true }
  }
}
