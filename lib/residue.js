/**
 * 残留释放 —— 命令被掐断后，收拾它在磁盘上留下的半成品。
 *
 * ## 为什么需要这个
 *
 * 8 秒掐断解决了「进程还在跑」，但没解决「磁盘上留下了什么」。
 * 实测（2026-11-25）：跑一个会被掐断的 `git clone`，目标目录留下了，
 * 但里面是空的 —— 再跑一次同一个 clone，git 直接报
 *
 *   fatal: destination path 'x' already exists and is not an empty directory.
 *
 * 用户就卡死了：命令没跑完，重跑又被挡。
 * 构建类更隐蔽：`pnpm install` 被掐断会留下半装的 node_modules，
 * 下次 install 基于半损状态继续，错误信息毫无关联。
 *
 * ## 为什么不是「杀了就删」
 *
 * 粗暴删除比残留更危险：
 *   - `git clone` 的目标可能用户本来就有东西（clone 到已存在目录）
 *   - 用户可能自己在命令里 `cd` 了别处、或者写的是 `~/data`
 *   - 构建缓存（`.cargo`、`target/`）删了要重新下几百 MB，反而更慢
 *
 * 所以这里只做**检测 + 告知**：列出掐断后工作目录里新增/变化了什么，
 * 给出可执行的清理命令，由模型（或用户）决定删不删。
 * 这不是「强行拦截」的延伸，而是「让它可恢复」。
 *
 * ## 快照怎么取
 *
 * 在命令启动前拍一次工作目录的浅快照（只看一层 + 几个已知的重目录的
 * 存在性），掐断后再拍一次，比对出差异。只看浅层是因为：
 *   - 深遍历一个刚 clone 一半的大仓库可能比命令本身还慢
 *   - 我们只需要知道「有没有新东西」，不需要完整清单
 */

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 常见的「半成品」标记：这些目录/文件出现在差异里，很可能就是残留。 */
const PARTIAL_MARKERS = [
  '.git',            // clone 到一半
  'node_modules',    // install 到一半
  'target',          // cargo build 到一半
  'dist', 'build',   // 构建输出
  '.venv', 'venv',   // python 环境
  'vendor',
  '__pycache__',
  '.pnpm-store',
]

/**
 * 拍一层浅快照。失败不抛 —— 快照只是诊断信息，不值得为它中断流程。
 * @param {string} dir
 * @returns {Promise<{ok: boolean, entries: Map<string, number>}>}
 */
export async function snapshotTop(dir) {
  const entries = new Map()
  if (!dir) return { ok: false, entries }
  let names
  try {
    names = await readdir(dir)
  } catch {
    return { ok: false, entries }
  }
  await Promise.all(names.map(async (name) => {
    try {
      const st = await stat(join(dir, name))
      entries.set(name, st.size)
    } catch {
      // 边拍边被删是正常的，忽略
    }
  }))
  return { ok: true, entries }
}

/**
 * 比对两次快照，找出新增和变化的条目。
 * @param {{entries: Map<string,number>}} before
 * @param {{entries: Map<string,number>}} after
 */
export function diffSnapshot(before, after) {
  const created = []
  const changed = []
  for (const [name, size] of after.entries) {
    if (!before.entries.has(name)) created.push(name)
    else if (before.entries.get(name) !== size) changed.push(name)
  }
  const suspects = [...created, ...changed].filter((n) => PARTIAL_MARKERS.includes(n))
  return { created, changed, suspects }
}

/**
 * 把差异渲染成给模型看的一段话 + 可执行的清理建议。
 *
 * 只列**可能是半成品**的那几个（suspects）+ 全部新增（不超过 20 个），
 * 避免刷屏。清理命令只给 rm -rf 参考，不自动执行。
 *
 * @param {{created: string[], changed: string[], suspects: string[]}} diff
 * @param {string} cwd
 * @param {number} killAfterMs
 */
export function renderResidueHint(diff, cwd, killAfterMs) {
  const { created, changed, suspects } = diff
  if (created.length === 0 && changed.length === 0) {
    return `工作目录没有留下新增文件（${cwd}）。`
  }

  const lines = []
  lines.push(`这条命令跑了 ${killAfterMs}ms 还没结束，已掐断（进程本身已终止，不留后台 job）。`)

  if (suspects.length > 0) {
    lines.push('')
    lines.push(`⚠ 工作目录里留下了可能是半成品的条目：${suspects.join('、')}`)
    lines.push('  它们会让**重跑同一条命令**失败（例如 git 报 "already exists and is not an empty directory"，')
    lines.push('  或构建基于半损状态继续）。重跑前先清掉：')
    for (const s of suspects.slice(0, 5)) {
      lines.push(`    rm -rf ${join(cwd, s)}`)
    }
  }

  if (created.length > 0) {
    // suspects 上面已经单列过了，这里不再重复
    const others = created.filter((n) => !suspects.includes(n))
    if (others.length > 0) {
      const shown = others.slice(0, 20)
      lines.push('')
      lines.push(`新增的其它条目：${shown.join('、')}${others.length > shown.length ? ` …等 ${others.length} 个` : ''}`)
    }
  }
  if (changed.length > 0) {
    const shown = changed.slice(0, 10)
    lines.push(`内容有变化的条目：${shown.join('、')}${changed.length > shown.length ? ' …' : ''}`)
  }

  lines.push('')
  lines.push('长任务改用 spine_run 派出去 —— 会撒手，完成时通知，手机上也能看进度，')
  lines.push('而且不会半途掐断，也就没有这些残留。')
  return lines.join('\n')
}
