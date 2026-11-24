/**
 * tools/execute 回调 —— 把被 guard 判为「长命令」的 bash 调用无缝转给 spine。
 *
 * 为什么是它：
 *   `tools/execute` 是环绕 dispatch 的 waterfall，签名
 *   `(exec, next) => Promise<ToolExecutionResult>`。不调 next() 就等于
 *   **根本不执行 bash**；直接返回一个结果，模型看到的是一次正常的工具返回。
 *   这才是「无缝」——模型不需要知道命令被改道了，也不用重来一次。
 *
 * 为什么不是 tools/post-execute：
 *   那时命令已经跑完（或已经等了 8 秒超时），改道没有意义。
 *
 * 返回值为什么是 `kind: 'promoted'`（而不是 isError:true）：
 *   早先版本返回 isError:true —— 好处是能绕过 output schema 校验，但代价是
 *   GUI 把那一次调用渲染成**红色失败**（见 dsh-tool-bash 的 presentBashResult：
 *   `if (isBackground || isPromoted || result.isError)` 一律走 generic 卡片）。
 *   改成合法的 promoted value 之后：
 *     - schema 通过：promoted 是 bash 声明的 oneOf 里的一支
 *     - presentBashResult 仍然走 generic 卡片（不是终端卡），但**不是错误态**，不标红
 *     - 语义也最贴切：promoted 的原意就是「这条命令没在原地等，已转到后台」，
 *       我们做的正是把它转到 spine
 */

/** 由 spine.run 返回的实体，转成模型可读的一行。 */
function describe(entity, request) {
  // limb 不在 entity 上（那是 spine.run 的入参，不是返回值），从 request 取
  const parts = [`已改投 spine：${request.limb} 起了 ${entity.id}`]
  if (entity.mode) parts.push(`mode=${entity.mode}`)
  if (entity.watching) parts.push('撒手中，完成时会通知')
  if (request.name) parts.push(`任务名=${request.name}`)
  if (request.cwd) parts.push(`cwd=${request.cwd}`)
  return parts.join('｜')
}

/**
 * 构造转交成功的结果。
 *
 * value 必须是 bash 声明的 promoted 形状：
 *   {kind:'promoted', cwd, jobId, timeoutMs, output}   —— 五个字段都 required
 * timeoutMs 用 0：意思是「没有等待预算」，因为我们压根没等。
 *
 * @param {object} hit         classifyBash 的命中对象
 * @param {string} command
 * @param {object} entity      spine.run 的返回
 * @param {object} request     实际派出去的参数
 * @param {string} cwd         解析后的工作目录（promoted.cwd 必填）
 */
export function reroutedResult(hit, command, entity, request, cwd) {
  const first = String(command ?? '').trim().split('\n')[0].slice(0, 120)
  // 注意：模型看到的正文不是这里的 text，而是 bash 的 render() 生成的 ——
  // createSuccessResult() 总是用 tool.output.render(args, value) 覆盖 content。
  // 而 render 对 kind:'promoted' 会调 renderPromoted(value)，在 output 后面
  // 硬拼一句 `[still running after ${timeoutMs}ms; moved to background job ${jobId}]`。
  // 那个后缀改不掉（在 dsh-tool-bash 里写死）。所以这里让 output 的结尾
  // 正好引出那句话：jobId 用 spine 的任务名，读起来就是事实。
  const text = [
    describe(entity, request),
    `命中规则：${hit.id}（${hit.why}）`,
    `命令：${first}`,
    '这条命令没有在 bash 里执行；它在手机 App 的 spine tab 里跑完，完成后会通知你。',
    '看进度用 spine_read；停掉用 spine_kill。',
  ].join('\n')

  return {
    isError: false,
    value: {
      kind: 'promoted',
      cwd: cwd || request.cwd || process.cwd(),
      jobId: String(entity.id),
      timeoutMs: 0,
      output: text,
    },
    content: [{ type: 'text', text }],
  }
}

/**
 * 构造「改道失败」的结果。
 * 这里保持 isError:true —— 这是真的失败，该红就红。
 * 也绝不静默退回 bash：那会把 8 秒超时的坑重新挖出来。
 */
export function rerouteFailedResult(hit, command, error) {
  const first = String(command ?? '').trim().split('\n')[0].slice(0, 120)
  const reason = error?.message ?? String(error)
  return {
    isError: true,
    error: {
      name: 'bash',
      code: 'SPINE_REROUTE_FAILED',
      reason,
    },
    content: [
      {
        type: 'text',
        text: [
          `长命令改投 spine 失败：${reason}`,
          `命中规则：${hit.id}（${hit.why}）`,
          `命令：${first}`,
          '这条命令**没有执行**。修好 spine（spine_doctor 自检）后重试，或显式用 spine_run 派出去。',
        ].join('\n'),
      },
    ],
  }
}

/**
 * 给任务起一个短标签。herdr 的终端名要求 [a-z][a-z0-9_-]{0,31}，
 * 让 herdr 那一层自己去洗；这里只需要「人看的懂」。
 */
export function taskLabel(command, hit) {
  const first = String(command ?? '').trim().split('\n')[0]
  const head = (first.match(/^[a-zA-Z0-9_.\-/]+/) ?? ['task'])[0].split('/').pop() || 'task'
  const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '')
  return `${head}-${stamp}`
}

/**
 * 从 bash 参数里还原出要派出去的请求。
 * @param {any} args 已解析的 bash 参数
 */
export function toSpineRequest(args, hit) {
  const cmd = args?.command
  const cwd = typeof args?.workdir === 'string' ? args.workdir : undefined
  return {
    limb: 'herdr',
    cmd,
    cwd,
    name: taskLabel(cmd, hit),
    report: true,
  }
}
