/**
 * 任务归组 —— 决定哪些任务该挤在同一个 tab 里。
 *
 * ## 为什么需要它
 *
 * 一个 tab 里可以竖向/横向堆多个 terminal（App 实测支持嵌套 row）。
 * 所以布局不是「一任务一 tab」最好，而是**相关的任务放一起**：
 * `pnpm test` 和 `pnpm build` 是同一件事的两个侧面，分两个 tab 反而要来回切。
 *
 * ## 相关性怎么判
 *
 * 按信号强弱排序，命中就归组：
 *
 *   1. **同一个工作目录**（最强）—— 同一项目/模块下的任务天然相关
 *   2. **命令族相同** —— 都是包管理器/构建/测试/Git 操作
 *   3. **同类语义** —— build/test/lint/typecheck 都算"验证类"，logs/pull/deploy 算"运维持久类"
 *   4. 以上都不中 → 新开一个 tab
 *
 * 反向规则（强制分开）：只要 cwd 不同且命令族也不同，就绝不塞一起。
 *
 * ## 容量
 *
 * 手机屏幕窄，一个 tab 最多 4 个窗格；超了就另开 tab（同轮次的第 2 个 tab）。
 */

/** 命令族：把这些归为同一类工作。 */
const FAMILIES = [
  { id: 'pkg', re: /\b(pnpm|npm|yarn|bun)\b/ },
  { id: 'test', re: /\b(jest|vitest|pytest|mocha|playwright|test)\b/ },
  { id: 'build', re: /\b(build|compile|tsc|webpack|vite|rollup|esbuild|make|cargo)\b/ },
  { id: 'git', re: /\bgit\b/ },
  { id: 'docker', re: /\b(docker|podman|compose)\b/ },
  { id: 'python', re: /\b(python3?|pip|uv|poetry)\b/ },
  { id: 'node', re: /\bnode\b/ },
  { id: 'watch', re: /\b(watch|serve|dev|tail\s+-f)\b/ },
  { id: 'net', re: /\b(curl|wget|ssh|scp|rsync)\b/ },
]

/** 语义分组：不同命令族但做的是同一类事。 */
const INTENTS = {
  verify: new Set(['test', 'build']),      // 验证类：跑测试、编译
  ship: new Set(['git', 'docker']),        // 交付类：提交、打包、部署
  inspect: new Set(['net']),               // 观察类：看远端、拉东西
}

/** 单 tab 最多几个窗格（手机屏窄，再多就看不清了）。 */
export const MAX_PANES = 4

/** 从命令里抽出第一段可执行体，作为归族依据。 */
export function commandFamily(cmd) {
  const s = String(cmd ?? '')
  for (const f of FAMILIES) {
    if (f.re.test(s)) return f.id
  }
  const head = s.trim().split(/\s+/)[0] || ''
  return head ? `raw:${head}` : 'unknown'
}

/** 两个族是否属于同一"意图"。 */
function sameIntent(a, b) {
  if (a === b) return true
  for (const set of Object.values(INTENTS)) {
    if (set.has(a) && set.has(b)) return true
  }
  return false
}

/**
 * 判断新任务能否并入既有 tab。
 *
 * @param {{cwd?: string, cmd?: string}} task 新任务
 * @param {{cwd?: string, family?: string, count?: number}} group 候选 tab
 * @returns {{join: boolean, reason: string}}
 */
export function shouldJoin(task, group) {
  const fam = commandFamily(task.cmd)
  const gFam = group.family ?? 'unknown'

  // 容量上限：满了就不并
  if ((group.count ?? 0) >= MAX_PANES) {
    return { join: false, reason: `tab 已有 ${group.count} 个窗格（上限 ${MAX_PANES}）` }
  }

  const sameCwd = !!task.cwd && !!group.cwd && task.cwd === group.cwd

  // 同目录 + 同/近似命令族 → 并
  if (sameCwd && sameIntent(fam, gFam)) {
    return { join: true, reason: `同目录且同属 ${fam}/${gFam} 类` }
  }
  // 同目录 + 同命令族（如两个 pnpm）→ 并
  if (sameCwd && fam === gFam) {
    return { join: true, reason: `同目录且同族 ${fam}` }
  }
  // 不同目录但同族且同意图（比如两个项目都在跑 build）→ 不并，避免混乱
  if (!sameCwd) {
    return { join: false, reason: `目录不同（${task.cwd ?? '?'} vs ${group.cwd ?? '?'}）` }
  }
  // 同目录但意图不同 → 不并
  return { join: false, reason: `同目录但意图不同（${fam} vs ${gFam}）` }
}

/** 给一个 tab 起个能概括组内任务的名字。 */
export function groupLabel(tasks) {
  const fams = [...new Set(tasks.map((t) => commandFamily(t.cmd)))]
  const intent = Object.entries(INTENTS).find(([, set]) => fams.every((f) => set.has(f)))?.[0]
  if (intent === 'verify') return 'verify'
  if (intent === 'ship') return 'ship'
  if (intent === 'inspect') return 'inspect'
  if (fams.length === 1) return fams[0]
  return tasks[0]?.name ? String(tasks[0].name).slice(0, 16) : 'group'
}
