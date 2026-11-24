/**
 * 命令形态判定 —— 决定一条 bash 命令该不该被拦下来改走 herdr。
 *
 * ## 为什么只做「事前判定」
 *
 * DSH 的扩展点里，只有 `tools/pre-execute` 能在执行前拦住调用。
 * 它在**执行前**跑，看不到耗时，所以判据只能是**命令形态**：
 *
 *   看到 `tail -f`      → 必定不退出
 *   看到 `pnpm install` → 网络/依赖不确定
 *   看到 `cargo build`  → 编译时间不确定
 *
 * 这比「先跑 15 秒再发现超时」更好：不用白跑，也不用等。
 *
 * ## 为什么必须全同步
 *
 * `tools/pre-execute` 是 waterfall，每次工具调用都会经过。
 * 里面任何一次 await（查 herdr 是否可用、读配置）都会给所有工具调用加延迟。
 * 所以这里**只做正则匹配，不碰 IO**。
 *
 * ## 判据的边界
 *
 * 宁可漏，不可错杀。误拒一条真该同步跑的短命令，比漏掉一条长命令更烦人。
 * 所以：
 *   - 只匹配**明确会长时间阻塞**的形态
 *   - `sleep 1` 这种短等待不拦
 *   - 带 `&` 后台化、或 `timeout` 包裹的不拦（用户已经自己处理了）
 */

/** 命中即判定为「耗时不预测」，需要改走肌肉。 */
const PATTERNS = [
  // ── 字面量：等待本身，一律拦（用户 2026-11-25 要求）──────────────
  //   `sleep 30` 这类除了浪费 8 秒、再掐断、再改道，没有任何价值。
  //   任何 sleep 都拦，不看秒数 —— 秒数小也说明「这里需要等」，
  //   而等是睡面，不该占着对话。
  { id: 'sleep', re: /(^|[\s;&|])sleep\s+[\d.]/, why: '显式等待：属于睡面，不该占着对话' },
  //   `timeout N cmd` 的意思是「我预期它会久」。既然预期会久，
  //   就不该在 bash 里等 N 秒被掐断，直接交给 spine。
  { id: 'timeout-wrapper', re: /(^|[\s;&|])timeout\s+[\d.]/, why: '用 timeout 包裹说明预期耗时长' },

  // ── 永不退出的观察类 ────────────────────────────────────────────
  { id: 'watch', re: /(^|[\s;&|])watch\s+/, why: 'watch 定期重跑，永不退出' },
  {
    id: 'tui',
    re: /(^|[\s;&|])(vim?|nvim|nano|top|htop|btop|less|more|man)\b/,
    why: '全屏交互程序，需要真 PTY',
  },

  // ── 包管理器 ────────────────────────────────────────────────────
  {
    id: 'pkg-install',
    re: /(^|[\s;&|])(pnpm|npm|yarn|bun)\s+(i|install|add|ci|update|upgrade)\b/,
    why: '装依赖：网络和解析都不定',
  },
  {
    id: 'pkg-build',
    re: /(^|[\s;&|])(pnpm|npm|yarn|bun)\s+(run\s+)?(build|compile|bundle)\b/,
    why: '构建：耗时不可预测',
  },
  { id: 'cargo', re: /(^|[\s;&|])cargo\s+(build|test|run|install|check)\b/, why: 'cargo 编译/测试耗时不定' },
  { id: 'make', re: /(^|[\s;&|])make\b(?!\s+(-v|--version))/, why: 'make 编译耗时不定' },
  { id: 'pip', re: /(^|[\s;&|])(pip3?|uv|poetry|conda)\s+(install|add|sync|lock)\b/, why: '装 Python 依赖：网络不定' },
  { id: 'apt', re: /(^|[\s;&|])(apt|apt-get|dnf|yum|pacman|apk)\s+(install|upgrade|update)\b/, why: '包管理器：网络与解包耗时不定' },

  // ── 容器 / 镜像 ─────────────────────────────────────────────────
  { id: 'docker-build', re: /(^|[\s;&|])docker\s+(build|pull|push)\b/, why: '镜像操作：大小与网络不定' },
  { id: 'compose', re: /(^|[\s;&|])docker\s+compose\s+(up|build|pull)\b/, why: 'compose 启停耗时不定' },

  // ── 网络 ────────────────────────────────────────────────────────
  { id: 'clone', re: /(^|[\s;&|])git\s+(clone|fetch|pull)\b/, why: '仓库大小与网络不定' },
  { id: 'rsync', re: /(^|[\s;&|])rsync\s+/, why: '同步大目录耗时不定' },
  {
    id: 'curl-download',
    re: /(^|[\s;&|])(curl|wget)\s+[^|;]*(-o\s|-O\b|--output)/,
    why: '下载文件：大小与网络不定',
  },
]

/**
 * 是否在「跟随输出」。
 *
 * 单独判断而不是塞进正则表：`-f` 可能出现在任意位置
 * （`journalctl -u x -f`、`tail -F file`），正则里用 `[^|;]*\s-f`
 * 会被贪婪匹配吃掉，写成独立函数更可靠。
 */
function isFollow(cmd) {
  // 按管道 / 分号切开，只看每个命令段自己的参数
  for (const seg of cmd.split(/[|;]/)) {
    const tokens = seg.trim().split(/\s+/)
    if (!tokens.length) continue
    const head = tokens[0]
    const rest = tokens.slice(1)
    const isFollowCmd = head === 'tail' || head === 'journalctl'
      || (head === 'docker' && rest[0] === 'logs')
    if (!isFollowCmd) continue
    // -f / -F / --follow 都算跟随（-F 是 tail 的重试模式，同样不退出）
    if (rest.some((t) => t === '-f' || t === '-F' || t === '--follow')) return true
  }
  return false
}

/** 这些标记说明用户已经自己处理了长任务，不要拦。 */
const ESCAPES = [
  // 注意：`timeout N` 不在豁免里 —— 它是「我预期这命令会久」的信号，
  // 正是该改道的时机。以前把它当豁免是错的。
  /\bnohup\b/,            // 已经脱离
  /&\s*$/,                // 结尾后台化
  /\brun_in_background\b/,
  // 查版本 / 看帮助：只是打印一行，不会真的装或构建
  /(--version|--help)\b/,
  /\s-v\b/,
]

/** 这些是短命令，即便包含关键词也放行。 */
const SHORT_ALLOW = [
  /^\s*(ls|cat|head|tail(?!\s+-\w*f)|sed|awk|grep|rg|find|stat|wc|which|echo|pwd|cd|git\s+(status|log|diff|show|branch|remote))\b/,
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

  // 跟随输出单独判（正则写不可靠）
  if (isFollow(cmd)) return { block: true, id: 'follow', why: '跟随输出（-f），永不退出' }

  // 顺序很重要：先跑「必定阻塞」的强规则，
  // 再让短命令白名单兜底。反过来会让 `tail -f` 被 `tail` 放行。
  // sleep / timeout 也是强规则：`timeout 3 ls` 会被 `ls` 白名单放行，
  // 但它恰恰是「预期耗时长」的信号，必须先命中。
  const STRONG = new Set(['follow', 'watch', 'tui', 'sleep', 'timeout-wrapper'])
  for (const p of PATTERNS) {
    if (STRONG.has(p.id) && p.re.test(cmd)) {
      return { block: true, id: p.id, why: p.why }
    }
  }

  // 明确的短命令（到这里强规则都没命中，可以放心放行）
  for (const re of SHORT_ALLOW) if (re.test(cmd)) return { block: false }

  for (const p of PATTERNS) {
    if (p.re.test(cmd)) return { block: true, id: p.id, why: p.why }
  }
  return { block: false }
}

/** 生成给模型看的拒绝理由。 */
export function denyReason(hit, command) {
  const first = String(command ?? '').trim().split('\n')[0].slice(0, 80)
  // sleep / timeout 是「字面量」拦截：不是命令会很久，而是它明摆着在等。
  // 这类事情压根不该占用一次工具往返，所以理由写得直白些。
  const hint = hit.id === 'sleep'
    ? '等待本身不需要占着对话窗口 —— 用 spine_run 起一个后台终端等，等完它会叫你。'
    : hit.id === 'timeout-wrapper'
      ? '你在用 timeout 包裹命令，说明预期它耗时长；那就直接交给 spine，不要在 bash 里死等。'
      : '这条命令会长时间阻塞，改用 spine_run 派出去。'
  return (
    `${hint}\n`
    + `命中规则：${hit.id}（${hit.why}）\n`
    + `命令：${first}\n`
    + `用法：spine_run({ cmd: "<同样的命令>", cwd: "<同样的目录>", name: "<短标签>" })`
    + ` —— 会撒手，完成时通知；手机 App 里也能看到进度。`
  )
}
