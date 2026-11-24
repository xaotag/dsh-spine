/**
 * herdr-app 布局登记 —— 让 spine 起的终端真正出现在手机 App 里。
 *
 * ## UI 的真实几何（据实机截图）
 *
 *   Space  竖向列表（可滚动）→ 能放很多
 *   Tab    横向胶囊（一屏约 3 个）→ 很快挤满
 *   Block  每个 tab 内竖向堆叠的 terminal
 *
 * 所以分配原则是：**sapce 按轮次铺开（多的那个轴），tab 按任务（少的那个轴）**。
 * 反过来会把横向胶囊挤爆。
 *
 * ## 不能碰 spaces[0]
 *
 * `hc-layout`（每 5 分钟）硬编码只操作 `spaces[0]`，而且用 new_tabs
 * **整体替换**它的 tabs。所以：
 *   - 我们的 space 一律 **追加到末尾**，永远不进 index 0
 *   - 写入前校验 `spaces[0].name === 'home'`，不是就放弃写入，避免误伤
 *
 * ## 轮次标识
 *
 * DSH 的 `turn/start` 事件在工具插件里收不到（实测无报错但回调不来），
 * 所以用「同一批任务的时间窗口」近似一轮：距上次派任务超过 ROUND_GAP_MS
 * 就开新 space。space 名带时分，手机上直接看得到是哪一轮。
 */

import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

import { shouldJoin, commandFamily, groupLabel } from './grouping.js'

const DOC = 'herdr-app'

/** 我们自己的 space 名前缀，用来识别和清理。 */
const SPACE_PREFIX = 'spine '

/** 超过这么久没有新任务，就算新的一轮（毫秒）。 */
const ROUND_GAP_MS = 15 * 60 * 1000

/** 最多保留多少个 spine space，超出删最旧的（竖向列表再长也会看着累）。 */
const MAX_SPACES = 12

/** 单个 space 最多几个 tab。 */
const MAX_TABS = 8

function defaultSocket() {
  const uid = process.getuid?.() ?? os.userInfo().uid
  return path.join('/run/user', String(uid), 'herdr-core', 'default.sock')
}

const newId = (p) => p + randomBytes(16).toString('hex')

function call(socketPath, method, params = {}, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath)
    const id = Math.floor(Math.random() * 1e9)
    let buf = ''
    let settled = false
    const finish = (fn, v) => {
      if (settled) return
      settled = true
      try { sock.destroy() } catch {}
      fn(v)
    }
    const timer = setTimeout(() => finish(reject, new Error(`${method} timed out`)), timeoutMs)
    sock.setEncoding('utf8')
    sock.on('error', (e) => { clearTimeout(timer); finish(reject, e) })
    sock.on('connect', () => sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'))
    sock.on('data', (chunk) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      let msg
      try { msg = JSON.parse(buf.slice(0, nl).trim()) } catch { return }
      clearTimeout(timer)
      if (msg.error) finish(reject, new Error(msg.error.message ?? JSON.stringify(msg.error)))
      else finish(resolve, msg.result)
    })
    sock.on('close', () => {
      clearTimeout(timer)
      if (!settled) finish(reject, new Error(`${method}: closed before reply`))
    })
  })
}

/** 把本地时间格式化成 `11-24 07:26`，用作 space 名。 */
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export class AppLayout {
  constructor({ socketPath, logger } = {}) {
    this.socketPath = socketPath || defaultSocket()
    this.logger = logger ?? console
    /** 当前轮的 space 与最后一次派任务的时间。 */
    this.current = null
  }

  async _read() {
    const res = await call(this.socketPath, 'doc.get', { name: DOC })
    const value = res?.value
    if (!value || !Array.isArray(value.spaces)) return { version: res?.version ?? 0, value: { spaces: [] } }
    return { version: res.version ?? 0, value }
  }

  /** 读-改-写 + 版本冲突重试。mutate 返回 true 表示有改动。 */
  async _update(mutate, { attempts = 4 } = {}) {
    for (let i = 0; i < attempts; i++) {
      const { version, value } = await this._read()
      // 安全闸：spaces[0] 必须是 hc-layout 的 home，否则宁可不写
      const first = value.spaces[0]
      if (first && first.name !== 'home') {
        throw new Error(`refusing to write: spaces[0] is "${first.name}", not home`)
      }
      const changed = mutate(value)
      if (!changed) return value
      try {
        await call(this.socketPath, 'doc.set', { name: DOC, value, version })
        return value
      } catch (err) {
        if (i === attempts - 1) throw err
        await new Promise((r) => setTimeout(r, 120 * (i + 1)))
      }
    }
    return null
  }

  /**
   * 开始/复用一轮的 space。
   * 距上次派任务超过 ROUND_GAP_MS 就新开一个。
   */
  async _ensureRound() {
    const now = Date.now()
    if (this.current && now - this.current.lastAt < ROUND_GAP_MS) {
      this.current.lastAt = now
      return this.current
    }

    const name = `${SPACE_PREFIX}${stamp()}`
    let spaceId = null

    await this._update((value) => {
      const existing = value.spaces.find((s) => s?.name === name)
      if (existing) {
        spaceId = existing.id
        return false
      }
      spaceId = newId('sp')
      // 追加到末尾：绝不占用 index 0
      value.spaces.push({ id: spaceId, name, folder: os.homedir(), tabs: [] })

      // 只保留最近 MAX_SPACES 个 spine space，删最旧的
      const mine = value.spaces.filter((s) => String(s?.name ?? '').startsWith(SPACE_PREFIX))
      if (mine.length > MAX_SPACES) {
        const drop = new Set(mine.slice(0, mine.length - MAX_SPACES).map((s) => s.id))
        value.spaces = value.spaces.filter((s) => !drop.has(s.id))
      }
      return true
    })

    this.current = { name, spaceId, lastAt: now, tabs: [] }
    return this.current
  }

  /**
   * 登记一个终端。
   *
   * 关键不是「一任务一 tab」，而是**相关的任务挤进同一个 tab**：
   * `pnpm test` 与 `pnpm build` 同目录同族，并排放一个 tab 里才好对照。
   * 判定交给 grouping.shouldJoin；并进去时按 row 嵌套（App 实测能渲染）。
   *
   * @param {string} terminal 终端地址
   * @param {string} label 人看的名字
   * @param {{cwd?: string, cmd?: string}} meta 归组依据
   */
  async addTask(terminal, label, meta = {}) {
    const round = await this._ensureRound()
    const taskLabel = String(label || terminal).slice(0, 24)

    let result = null
    await this._update((value) => {
      const space = value.spaces.find((s) => s?.id === round.spaceId)
      if (!space) return false
      if (!Array.isArray(space.tabs)) space.tabs = []

      // 已经登记过这个终端 → 只更新名字
      for (const t of space.tabs) {
        const hit = findBlock(t.root, terminal)
        if (hit) {
          if (t.name !== taskLabel) { t.name = taskLabel; return true }
          return false
        }
      }

      // 找一个能并进去的 tab
      let target = null
      for (const t of space.tabs) {
        const blocks = countBlocks(t.root)
        if (blocks === 0) continue
        const first = firstBlock(t.root)
        const gTerm = first?.content?.terminal
        const gMeta = round.tabs.find((x) => x.terminal === gTerm)
        const decision = shouldJoin(
          { cwd: meta.cwd, cmd: meta.cmd },
          { cwd: gMeta?.cwd, family: gMeta?.family, count: blocks },
        )
        if (decision.join) { target = t; break }
      }

      if (target) {
        // 竖向堆叠：把 tab 根改成 column，追加新 block
        appendBlock(target.root, terminal, taskLabel)
        if (target.name.length > 20) target.name = taskLabel
        result = { tabId: target.id, joined: true }
        return true
      }

      // 没有合适的组 → 新开 tab
      const tabId = newId('tb')
      space.tabs.push({
        id: tabId,
        name: taskLabel,
        root: {
          id: tabId,
          type: 'column',
          children: [{ id: newId('p'), type: 'block', content: { terminal } }],
        },
      })
      if (space.tabs.length > MAX_TABS) space.tabs.splice(0, space.tabs.length - MAX_TABS)
      result = { tabId, joined: false }
      return true
    })

    if (result) {
      round.tabs.push({
        tabId: result.tabId,
        terminal,
        label: taskLabel,
        cwd: meta.cwd,
        family: commandFamily(meta.cmd),
      })
    }
    return { spaceId: round.spaceId, spaceName: round.name, ...(result ?? {}) }
  }

  /** 把终端从布局摘掉（App 不再显示，进程不受影响）。 */
  async removeTask(terminal) {
    if (!this.current) return
    const { spaceId } = this.current
    await this._update((value) => {
      const space = value.spaces.find((s) => s?.id === spaceId)
      if (!space || !Array.isArray(space.tabs)) return false
      const before = space.tabs.length
      space.tabs = space.tabs.filter(
        (t) => t?.root?.children?.[0]?.content?.terminal !== terminal,
      )
      return space.tabs.length !== before
    })
    this.current.tabs = this.current.tabs.filter((t) => t.terminal !== terminal)
  }
}

export { stamp as roundStamp }

// ── 布局树工具 ────────────────────────────────────────────────────────────

/** 在树里找某个 terminal 所在的 block。 */
function findBlock(node, terminal) {
  if (!node) return null
  if (node.type === 'block' && node.content?.terminal === terminal) return node
  for (const c of node.children ?? []) {
    const hit = findBlock(c, terminal)
    if (hit) return hit
  }
  return null
}

/** 树里第一个 block。 */
function firstBlock(node) {
  if (!node) return null
  if (node.type === 'block') return node
  for (const c of node.children ?? []) {
    const hit = firstBlock(c)
    if (hit) return hit
  }
  return null
}

/** 树里 block 总数。 */
function countBlocks(node) {
  if (!node) return 0
  if (node.type === 'block') return 1
  return (node.children ?? []).reduce((n, c) => n + countBlocks(c), 0)
}

/**
 * 往 tab 里追加一个窗格（竖向堆叠）。
 *
 * 根节点统一成 col：手机窄屏竖排比横排好用，而且任务多了向下滚动即可。
 */
function appendBlock(root, terminal, label) {
  if (!Array.isArray(root.children)) root.children = []
  root.type = 'column'
  root.children.push({
    id: newId('p'),
    type: 'block',
    content: { terminal, ...(label ? { label } : {}) },
  })
}
