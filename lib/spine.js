/**
 * 脊柱核心 —— 神经中枢。
 *
 * 职责：
 *   1. 肢体注册表：挂上/卸下肢体，脊柱代码不因新肢体改动
 *   2. 模式判定（揉面 / 醒面）：
 *        sync   = 我在场等（需要我的判断参与过程）
 *        detach = 撒手不管，完成时唤醒我
 *   3. 后台监视器：轮询肢体状态，done 时通过 inbox 通知
 *   4. 本体感：生成"我有哪些肢体、各是什么状态"的摘要
 *
 * 不知道"当前会话"是谁时降级为纯同步，不会崩。
 */

import { LimbError, STATUS } from './protocol.js'

/** 醒面任务的轮询间隔（毫秒）。不盯面盆，但也不至于太久才叫。 */
const DEFAULT_POLL_MS = 4000

/** 醒面任务最长等多久（毫秒），超时视为失败，避免泄漏。 */
const DEFAULT_DEADLINE_MS = 2 * 60 * 60 * 1000

/** 任务台账保留多少条最近记录。 */
const HISTORY_LIMIT = 20

/**
 * 模式判定：这是揉面还是醒面？
 *
 * 判据不是时长，而是「中间需不需要我的手」：
 *   - 只有 run/wait 可能醒面（起任务、等结果）
 *   - send/read/keys/kill 一律揉面（要即时判断）
 *   - cmd 命中长任务特征（pi/build/test/serve…）→ 倾向醒面
 *
 * @param {string} action - 'run' | 'wait' | 'send' | 'read' | 'keys' | 'kill' | 'list'
 * @param {object} opts - 调用参数
 * @returns {'sync'|'detach'}
 */
export function decideMode(action, opts = {}) {
  // 显式指定优先
  if (opts.mode === 'sync' || opts.mode === 'detach') return opts.mode

  // 只有"起任务"和"等完成"有醒面的可能
  if (action !== 'run' && action !== 'wait') return 'sync'

  if (action === 'wait') {
    // wait 天然是醒面：没人看着面盆等醒发
    return 'detach'
  }

  // run：看命令性质
  const cmd = String(opts.cmd || (opts.argv || []).join(' ') || '')
  if (!cmd) return 'sync'

  // 明确的睡眠/等待：不需要我在场，天然醒面
  if (/\bsleep\s+\d+/i.test(cmd)) return 'detach'

  // 长任务特征 → 醒面
  const LONG = /\b(pi|claude|codex|npm (run )?(build|test)|pnpm (build|test)|cargo (build|test)|pytest|make|docker build|serve|watch)\b/i
  if (LONG.test(cmd)) return 'detach'

  return 'sync'
}

export class Spine {
  /** @param {{logger?: object}} opts */
  constructor({ logger } = {}) {
    /** @type {Map<string, import('./protocol.js').Limb>} */
    this.limbs = new Map()
    /** @type {Map<string, object>} 键 `${limb}:${id}` */
    this.watchers = new Map()
    /**
     * 任务台账：已经结束的醒面任务，最近的在最后。
     * 作用不是审计，是让我积累「什么样的任务扔进 herdr 是对的」这个经验，
     * 而不是每轮都从零猜。
     * @type {Array<object>}
     */
    this.history = []
    this.logger = logger ?? console
    this._pollTimer = null
  }

  // ── 肢体注册表 ────────────────────────────────────────────────────────────

  /** 挂上一根肢体。 */
  attach(limb) {
    if (!limb?.name) throw new LimbError('limb must have a name')
    this.limbs.set(limb.name, limb)
    return limb
  }

  /** 卸下一根肢体。 */
  detach(name) {
    this.limbs.delete(name)
  }

  /** 取一根肢体，不存在时给清晰错误。 */
  limb(name) {
    const l = this.limbs.get(name)
    if (!l) {
      throw new LimbError(
        `unknown limb "${name}"; attached: ${[...this.limbs.keys()].join(', ') || '(none)'}`,
        { limb: name, code: 'NO_LIMB' },
      )
    }
    return l
  }

  /** 所有肢体的可用性。一根挂掉不影响其它。 */
  async probeAll() {
    const out = []
    for (const [name, limb] of this.limbs) {
      try {
        const r = await limb.probe()
        out.push({ name, label: limb.label, available: r.available, detail: r.detail })
      } catch (err) {
        out.push({ name, label: limb.label, available: false, detail: err?.message ?? String(err) })
      }
    }
    return out
  }

  // ── 感觉 ──────────────────────────────────────────────────────────────────

  /** 汇总所有肢体的实体（本体感数据源）。 */
  async census() {
    const result = []
    for (const [name, limb] of this.limbs) {
      try {
        const probe = await limb.probe()
        if (!probe.available) {
          result.push({ limb: name, label: limb.label, available: false, detail: probe.detail, entities: [] })
          continue
        }
        const entities = await limb.list()
        result.push({ limb: name, label: limb.label, available: true, entities })
      } catch (err) {
        result.push({
          limb: name,
          label: limb.label,
          available: false,
          detail: err?.message ?? String(err),
          entities: [],
        })
      }
    }
    return result
  }

  // ── 运动 ──────────────────────────────────────────────────────────────────

  /** 起实体。sync 直接返回；detach 立刻返回并挂监视器。 */
  async run({ limb: limbName, agent, ...opts }) {
    const limb = this.limb(limbName)
    const mode = decideMode('run', opts)
    const entity = await limb.run(opts)

    if (mode === 'detach') {
      this._watch(limb, entity.id, {
        ...opts,
        agent,
        cmd: opts.cmd,
        name: opts.name,
        address: entity.address,
      })
      return { ...entity, mode, watching: true }
    }
    return { ...entity, mode }
  }

  /** 发文本（永远同步）。 */
  async send({ limb: limbName, id, text }) {
    const limb = this.limb(limbName)
    await limb.send(id, text)
    return { limb: limbName, id, sent: true, mode: 'sync' }
  }

  /** 按键（永远同步）。 */
  async keys({ limb: limbName, id, keys }) {
    const limb = this.limb(limbName)
    if (!limb.capabilities().keys) {
      throw new LimbError(`${limbName} does not support keys()`, { limb: limbName, code: 'UNSUPPORTED' })
    }
    await limb.keys(id, keys)
    return { limb: limbName, id, keys, mode: 'sync' }
  }

  /** 读输出（永远同步）。 */
  async read({ limb: limbName, id, lines = 120 }) {
    const limb = this.limb(limbName)
    const text = await limb.read(id, { lines })
    return { limb: limbName, id, text, mode: 'sync' }
  }

  /** 终止（永远同步，并撤监视器）。 */
  async kill({ limb: limbName, id }) {
    const limb = this.limb(limbName)
    await limb.kill(id)
    this.watchers.delete(`${limbName}:${id}`)
    return { limb: limbName, id, killed: true, mode: 'sync' }
  }

  /**
   * 等完成。
   *   mode=sync   → 阻塞等（我在场）
   *   mode=detach → 立刻返回，完成时唤醒（默认）
   */
  async wait({ limb: limbName, id, timeoutMs = 300000, mode, agent }) {
    const limb = this.limb(limbName)
    const decided = decideMode('wait', { mode })

    if (decided === 'detach') {
      // 关键：先把调用方给的名字解析成**终端地址**再挂监视器。
      //
      // 否则会挂出第二套监视器：spine_run 建的那个用 address（t63），
      // 而 spine_wait 用名字（waitfix-probe），`_watch` 的键是
      // `${limb}:${id}` —— 两者不相等，重入保护形同虚设。
      // 结果同一任务结算两次：事件那套报「完成」，另一套在 deadline
      // 到期后报「超时」，凭空多出一条【脊柱急报】。
      const address = await this._resolveAddress(limb, id)
      const key = `${limb.name}:${address}`
      // 已经有监视器盯着它了 —— 直接复用，不要重复挂
      if (this.watchers.has(key)) {
        const w = this.watchers.get(key)
        return { limb: limbName, id, mode: 'detach', watching: true, deadlineMs: w.deadlineAt - Date.now() }
      }
      this._watch(limb, address, { deadlineMs: timeoutMs, agent, name: id })
      return { limb: limbName, id, mode: 'detach', watching: true }
    }

    if (!limb.capabilities().wait) {
      throw new LimbError(`${limbName} does not support wait()`, { limb: limbName, code: 'UNSUPPORTED' })
    }
    const r = await limb.wait(id, { timeoutMs })
    return { limb: limbName, id, mode: 'sync', ...r }
  }

  /**
   * 把「终端名字」或「终端地址」统一解析成地址。
   *
   * spine 的实体对外用名字（waitfix-probe），但事件通道和监视器内部
   * 一律用地址（t63）。两个字符串不能互相顶替，否则会挂出两套监视器。
   * 查不到时原样返回 —— 让上游把它当作名字用，行为退回到修改前。
   */
  async _resolveAddress(limb, id) {
    try {
      const rows = await limb.list()
      const hit = rows.find((e) => e.id === id || e.address === id)
      return hit?.address ?? id
    } catch {
      return id
    }
  }

  // ── 醒面：后台监视器 ──────────────────────────────────────────────────────

  /**
   * 挂一个醒面监视器。
   *
   * 用轮询而不是长连接：肢体可以没有事件订阅能力，轮询是所有肢体都能用的公共地板。
   * 轮询只在有 watcher 时启动，全部结束后自动停，不空转。
   */
  /**
   * 挂监视器。
   *
   * 肢体如果声明 `watchEvents` 能力，就用事件驱动（零轮询）；
   * 否则退回轮询（兼容没有事件通道的肢体）。
   */
  _watch(limb, id, { deadlineMs = DEFAULT_DEADLINE_MS, onDone, agent, cleanup, cmd, name, address } = {}) {
    const key = `${limb.name}:${id}`
    if (this.watchers.has(key)) return

    const entry = {
      key,
      limb: limb.name,
      id,
      agent: agent ?? null,
      cmd: cmd ?? null,
      name: name ?? null,
      startedAt: Date.now(),
      deadlineAt: Date.now() + deadlineMs,
      onDone,
      // 事件通道要的是终端地址（t4t），不是名字（id-test）——两者不同
      address: address ?? id,
      cleanup: cleanup === true,
      lastStatus: null,
    }
    this.watchers.set(key, entry)
    const w = entry
    // 优先事件驱动：肢体能订阅就用订阅，不轮询
    if (typeof limb.watchTerminal === 'function') {
      this._attachEventWatch(w, limb)
    } else {
      this._ensurePolling()
    }
  }

  /** 用事件通道盯一个实体，命中即完成，不再轮询。 */
  _attachEventWatch(w, limb) {
    const remaining = Math.max(1000, w.deadlineAt - Date.now())
    Promise.resolve()
      .then(() => limb.watchTerminal(w.address ?? w.id, { timeoutMs: remaining }))
      .then((result) => {
        // 期间可能已被轮询或 kill 处理掉了
        if (!this.watchers.has(w.key)) return
        this.watchers.delete(w.key)
        this._notify(w, {
          status: result.ok ? 'done' : 'failed',
          exitCode: result.exitCode ?? null,
          ...(result.reason ? { reason: result.reason } : {}),
        })
        if (w.cleanup) this._cleanup(w).catch(() => {})
      })
      .catch((err) => {
        if (!this.watchers.has(w.key)) return
        this.watchers.delete(w.key)
        this._notify(w, { status: 'timeout', reason: err?.message ?? String(err) })
      })
  }

  _ensurePolling() {
    if (this._pollTimer) return
    this._pollTimer = setInterval(() => {
      this._pollOnce().catch((err) => this.logger.warn?.('[spine] poll failed:', err?.message ?? err))
    }, DEFAULT_POLL_MS)
    // 不要让定时器阻止进程退出
    this._pollTimer.unref?.()
  }

  async _pollOnce() {
    if (this.watchers.size === 0) {
      if (this._pollTimer) {
        clearInterval(this._pollTimer)
        this._pollTimer = null
      }
      return
    }

    for (const [key, w] of [...this.watchers]) {
      const limb = this.limbs.get(w.limb)
      if (!limb) {
        this.watchers.delete(key)
        continue
      }

      let status = STATUS.UNKNOWN
      let exitCode = null
      try {
        const entities = await limb.list()
        // 监视器的 id 存的是**地址**（t63），这里必须同时比对 address 和名字。
        // 早先只比对 e.id（名字），地址永远匹配不上 → 每一轮都走
        // "实体消失 → 视为结束" 分支，轮询兜底会把还在跑的任务误判成完成。
        const hit = entities.find((e) => e.address === w.id || e.id === w.id || e.address === w.address)
        if (!hit) {
          // 实体消失：视为结束（可能是被清理）
          status = STATUS.DONE
        } else {
          status = hit.status
          exitCode = hit.exitCode ?? null
          w.lastStatus = status
        }
      } catch (err) {
        this.logger.warn?.(`[spine] watch ${key} list failed:`, err?.message ?? err)
        // 肢体暂时不可用不判死，等下次
        if (Date.now() > w.deadlineAt) {
          this.watchers.delete(key)
          this._notify(w, { status: 'failed', reason: 'deadline exceeded while limb unavailable' })
        }
        continue
      }

      if (status === STATUS.DONE) {
        this.watchers.delete(key)
        this._notify(w, { status: 'done', exitCode })
        continue
      }

      if (Date.now() > w.deadlineAt) {
        this.watchers.delete(key)
        this._notify(w, { status: 'timeout', reason: `no completion within ${Math.round((w.deadlineAt - w.startedAt) / 1000)}s` })
      }
    }

    if (this.watchers.size === 0 && this._pollTimer) {
      clearInterval(this._pollTimer)
      this._pollTimer = null
    }
  }

  /** 通知挂钩：由插件注入，缺省只记日志。 */
  notify = null

  _notify(w, outcome) {
    // id 现在存的是终端地址（t63），给人看的应该还是名字（waitfix-probe）。
    // 地址留在 key 和内部查找里用，通知和台账一律显示名字。
    const label = w.name || w.id
    const payload = { limb: w.limb, id: label, agent: w.agent, ...outcome, elapsedMs: Date.now() - w.startedAt }
    this._record(w, payload)
    try {
      if (typeof w.onDone === 'function') w.onDone(payload)
      if (typeof this.notify === 'function') this.notify(payload)
      else this.logger.info?.('[spine] watch settled:', JSON.stringify(payload))
    } catch (err) {
      this.logger.warn?.('[spine] notify failed:', err?.message ?? err)
    }
    // 用完即清：任务结束后把终端连同里面的 agent 一起删掉，不留残骸。
    // 先抓尾屏再删，否则输出就永远丢了。
    if (w.cleanup) this._cleanup(w).catch((err) => this.logger.warn?.('[spine] cleanup failed:', err?.message ?? err))
  }

  /** 记一笔台账（只留最近 HISTORY_LIMIT 条）。 */
  _record(w, payload) {
    const entry = {
      at: new Date().toISOString(),
      limb: w.limb,
      id: w.id,
      name: w.name || w.id,
      status: payload.status,
      exitCode: payload.exitCode ?? null,
      elapsedMs: payload.elapsedMs ?? null,
    }
    if (w.cmd) entry.cmd = String(w.cmd).slice(0, 120)
    if (payload.reason) entry.reason = payload.reason
    this.history.push(entry)
    if (this.history.length > HISTORY_LIMIT) this.history.splice(0, this.history.length - HISTORY_LIMIT)
  }

  /**
   * 清理一个已结束的实体：先抓尾屏，再删终端。
   *
   * 参数统一成**监视器记录** `w`（和其他内部方法一致）。
   * 早先两条路径传的形态不同（一条传 w、一条传 (limb, id)），
   * 后者进了这个函数就是拿 limb 当 w，`w.id` 恒为 undefined，静默空转。
   *
   * @param {object} w 监视器记录（至少要有 limb / id）
   */
  async _cleanup(w) {
    const limb = this.limbs.get(w?.limb)
    if (!limb?.capabilities?.().rm) return
    // 地址和 id 不是一回事：terminal.rm 两种写法 core 都认，但优先用地址更稳
    const target = w.address ?? w.id
    if (!target) return
    let tail = ''
    try {
      tail = await limb.read(target, { lines: 12 })
    } catch {}

    // 收尾记一笔：无论终端是被我们删掉的，还是本来就已消失，
    // 尾屏都值得留下 —— 那是排查「跑完了到底输出了什么」的唯一线索。
    const done = (how) => {
      const head = `[spine] cleaned up ${w.limb}:${target}${how ? ` (${how})` : ''}`
      this.logger.info?.(tail ? `${head}; tail:\n${tail}` : head)
    }

    try {
      await limb.rm(target)
      return done('')
    } catch (err) {
      // 两种情况都不算清理失败：
      //   1. `no terminal` —— 目标已经不在了（可能刚被 kill、被 hc-prune 回收、
      //      或用户自己关掉）。目标状态已达成。
      //      实测：rm() 的 live 分支先 kill 再 rm，而 core 的 kill 往往已经把
      //      记录一并移除，紧跟的 rm 就报 `no terminal "t65"`。
      //      hc-prune 对同样情况的态度也是「rm 失败不算大事」。
      //   2. `NOT_FINISHED` —— 终端还活着（前台有真任务），这种不能硬删，
      //      但也没有「清理失败」可讲，留给 hc-prune / hc-gc 收尾。
      const msg = String(err?.message ?? err)
      if (err?.code === 'NOT_FINISHED') return done('still running, left to hc-prune')
      if (/no terminal|not found/i.test(msg)) return done('already gone')
      this.logger.warn?.(`[spine] rm ${target} failed:`, msg)
    }
  }

  /** 插件卸载时清理。 */
  dispose() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer)
      this._pollTimer = null
    }
    this.watchers.clear()
    this.limbs.clear()
  }
}
