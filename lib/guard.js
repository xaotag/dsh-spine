/**
 * 命令形态判定 —— 只拦两种「膝跳反射」级的命令。
 *
 * ## 为什么只剩两个规则
 *
 * 早先这里挂了十几条：pkg-install / cargo / make / docker build / git clone /
 * tail -f / watch / tui …… 试图靠命令长什么样预测它会不会久。实践下来这套
 * 判据既不可靠又招人烦：
 *
 *   - 不可靠：`pnpm install` 有缓存时 2 秒就完，`make` 增量编译也是。
 *     按名字猜耗时，猜错的代价是模型被迫多绕一轮。
 *   - 没必要：8 秒掐断（tools/execute）已经能兜住所有「真跑久了」的情况，
 *     而且它是**看实际耗时**，不是看名字 —— 这才是真正的判据。
 *
 * 所以现在的分工是：
 *
 *   字面量反射（这里）  —— 只看两种「明摆着要等」的写法，不看秒数
 *   8 秒掐断（execute）  —— 其余全部交给它，谁真跑久了谁被掐
 *
 * ## 为什么这两条值得单独拦
 *
 * 它们不是「可能久」，而是**明摆着在等**：
 *
 *   sleep 1      —— 等 1 秒也是白占一次工具往返，而且必然先耗满 8 秒
 *                   再被掐断、再改道，纯属绕圈。
 *   timeout 30 x —— 显式写 timeout 的字面意思就是「我预期它久」。
 *                   既然预期会久，就该一开始就交给 spine。
 *
 * 这是纯字面量匹配，不理解上下文 —— 这是刻意的：反射要快、要可预测。
 * 代价是 commit message 里出现这两个词也会被拒，换个写法（-F 文件）即可。
 */

/** 命中即拦：只有这两条，都是「明摆着要等」的字面量。 */
const PATTERNS = [
  // 显式等待。不看秒数 —— 秒数小也说明「这里需要等」，
  // 而等是睡面，不该占着对话窗口。
  { id: 'sleep', re: /(^|[\s;&|])sleep\s+[\d.]/, why: '显式等待：属于睡面，不该占着对话' },
  // timeout 包裹 = 「我预期这条命令会久」。那正是该交给 spine 的时机，
  // 不是在 bash 里死等 N 秒。早先把它当豁免，方向是反的。
  { id: 'timeout-wrapper', re: /(^|[\s;&|])timeout\s+[\d.]/, why: '用 timeout 包裹说明预期耗时长' },
]

/**
 * 这些标记说明用户已经自己处理了，不要拦。
 *
 * 注意：`timeout N` **不在**豁免里 —— 它是「我预期会久」的信号，
 * 正是该改道的时机。真需要限时的场景，用 spine_run 派出去再限时。
 */
const ESCAPES = [
  /\bnohup\b/,            // 已经脱离
  /&\s*$/,                // 结尾后台化
  /\brun_in_background\b/,
]

/**
 * 判定一条 bash 命令。
 *
 * @param {string} command
 * @returns {{block: boolean, id?: string, why?: string}}
 */
export function classifyBash(command) {
  const cmd = String(command ?? '').trim()
  if (!cmd) return { block: false }

  // 用户自己处理过了
  for (const re of ESCAPES) if (re.test(cmd)) return { block: false }

  for (const p of PATTERNS) {
    if (p.re.test(cmd)) return { block: true, id: p.id, why: p.why }
  }
  return { block: false }
}

/** 生成给模型看的拒绝理由。 */
export function denyReason(hit, command) {
  const first = String(command ?? '').trim().split('\n')[0].slice(0, 80)
  // 两条反射理由不同，都写得直白些 —— 模型看了才知道为什么不能这么写。
  const hint = hit.id === 'sleep'
    ? '等待本身不需要占着对话窗口 —— 用 spine_run 起一个后台终端等，等完它会叫你。'
    : '你在用 timeout 包裹命令，说明预期它耗时长；那就直接交给 spine，不要在 bash 里死等。'
  return (
    `${hint}\n`
    + `命中规则：${hit.id}（${hit.why}）\n`
    + `命令：${first}\n`
    + `用法：spine_run({ cmd: "<同样的命令>", cwd: "<同样的目录>", name: "<短标签>" })`
    + ` —— 会撒手，完成时通知；手机 App 里也能看到进度。`
  )
}
