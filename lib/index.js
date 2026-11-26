/**
 * dsh-spine —— 脊柱插件入口。
 *
 * 生物映射：
 *   脊柱     = 本文件（中枢，肢体注册表 + 模式分流 + 神经通道）
 *   肢体     = lib/limbs/*.js（可插拔，脊柱不因新肢体改动）
 *   运动神经 = spine_run / spine_send / spine_keys / spine_kill
 *   感觉神经 = spine_read / spine_list
 *   反射     = spine_wait（默认撒手，完成时唤醒）
 *   本体感   = systemPrompt.section 常驻摘要
 *
 * 缝合原则（用户的设计要求）：
 *   - 揉面（需我在场判断）→ sync，阻塞返回
 *   - 醒面（只需时间流逝）→ detach，立刻撒手，完成时 followup 唤醒
 *   - 撒手不等于不管：到点必须通知，否则"面发过头"
 */

import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { defineTool } from '@deepseek-ai/dsh-tools'

import { Spine, decideMode } from './spine.js'
import { HerdrLimb } from './limbs/herdr.js'
import { AppLayout } from './layout.js'
import { Doctor, renderReport } from './doctor.js'
import { classifyBash, denyReason } from './guard.js'
import { snapshotTop, diffSnapshot, renderResidueHint } from './residue.js'
import { STATUS } from './protocol.js'

export const name = 'dsh-spine'
// 声明依赖的服务（纯数组，与官方插件一致）：
//   tools        → 注册 7 个工具
//   systemPrompt → 注入本体感摘要
//   agents       → 投递醒面完成通知
//
// 注意：这里**不要**改成 { required, optional } 对象形式。
// 实测（2026-11-25）那样改完整个插件直接激活失败，连 Host 上的
// 注册都一起没了 —— spine 的工具和本体感全部消失。数组形式是唯一
// 验证过能工作的写法。
export const inject = ['tools', 'systemPrompt', 'agents']

const CENSUS_LIMIT = 8

const STATUS_ICON = {
  [STATUS.WORKING]: '🏃',
  [STATUS.IDLE]: '💤',
  [STATUS.DONE]: '✅',
  [STATUS.UNKNOWN]: '❓',
}

/**
 * 任务台账摘要：最近几条醒面任务的结果。
 * 目的不是审计，是让我看到"上次这类任务在 herdr 里跑成了什么样"，
 * 从而不再每轮从零判断该扔哪里。
 */
function formatHistory(history, limit = 6) {
  return history.slice(-limit).map((h) => {
    const icon = h.status === 'done' && (h.exitCode === 0 || h.exitCode === null) ? '✅'
      : h.status === 'timeout' ? '⏱' : '❌'
    const dur = h.elapsedMs == null ? '' : h.elapsedMs > 60000
      ? ` ${Math.round(h.elapsedMs / 60000)}m`
      : ` ${Math.round(h.elapsedMs / 1000)}s`
    const exit = h.exitCode == null ? '' : ` exit=${h.exitCode}`
    const what = h.cmd ? ` — ${h.cmd.slice(0, 60)}` : ''
    return `- ${icon} ${h.name}${dur}${exit}${what}`
  })
}

/** 把 census 结果压成摘要行。本体感用它渲染"我有哪些肢体"。 */
function formatCensus(rows) {
  const lines = []
  for (const row of rows) {
    if (!row.available) {
      lines.push(`- ${row.limb} ⛔ unavailable${row.detail ? ` (${row.detail})` : ''}`)
      continue
    }
    const shown = row.entities.slice(0, CENSUS_LIMIT)
    const more = row.entities.length - shown.length
    const items = shown
      .map((e) => `${STATUS_ICON[e.status] ?? '❓'} ${e.id}${e.title ? `(${e.title})` : ''}`)
      .join(' · ')
    lines.push(`- ${row.limb}: ${row.entities.length} 个${items ? ` — ${items}` : ''}${more > 0 ? ` …还有 ${more} 个` : ''}`)
  }
  return lines.join('\n')
}

export function apply(ctx, config = {}) {
  const spine = new Spine({ logger: console })

  // ── 挂肢体 ────────────────────────────────────────────────────────────────
  const socketPath = config?.herdr?.socketPath
  spine.attach(new HerdrLimb({ socketPath }))

  // ── 布局：让 App 看得见 ───────────────────────────────────────────────────
  //
  // 手机 App 只渲染 herdr-app 文档里的 space → tab → terminal 结构。
  // 光起终端不够：没登记进去，App 里就没有它的位置。
  //
  // 分法（用户要求）：一轮对话一个 space，轮内每个任务一个 tab。
  // 这样几天下来是很多个 space，而不是几百个 tab 挤在一个空间里。
  const layout = new AppLayout({ socketPath, logger: console })

  /**
   * 把刚起的实体登记进 App 布局。
   * App 只渲染 herdr-app 文档里的 space/tab 结构，没登记手机上就没它的位置。
   * @returns {Promise<boolean>} 是否登记成功
   */
  async function pinTask(entity, { name, cwd, cmd } = {}) {
    try {
      await layout.addTask(entity.address ?? entity.id, name || entity.id, { cwd, cmd })
      return true
    } catch (err) {
      console.warn('[spine] layout register failed:', err?.message ?? err)
      return false
    }
  }

  // ── 神经通道：醒面完成时投递 ──────────────────────────────────────────────
  //
  // 按严重性分两路（详见下面 deliver 那一段）：
  //   成功/正常完成 → inject（静默摆在那儿，不开新轮次、不唤醒）
  //   失败/超时     → steer（插到下一步边界 + 唤醒，让我停手看现场）
  // 拿不到 agent 时降级为日志。这正是"面醒好了叫我"的那根神经。
  spine.notify = (payload) => {
    const { limb, id, status, exitCode, elapsedMs, agent: boundAgent } = payload
    const secs = Math.round((elapsedMs ?? 0) / 1000)

    // 台账停推 OpenViking（2026-11-24 用户决定）。
    //
    // 原因：推的是「任务跑完 exit=0」这类状态行，对长期记忆是纯噪声。
    // 实测 OpenViking 把它抽成了「用户偏好」文件，例如
    //   preferences/.../task_status.md
    //     - Task '热重载测试' result: Success with command `sleep 120`...
    // 这种东西会被每轮注入，既浪费 token 又误导判断。
    //
    // 本地台账（spine.history）继续保留 —— 它只活在内存里，用来给
    // 本体感摘要和 spine_list 用，不进任何长期库。
    const verdict =
      status === 'done'
        ? `完成${exitCode !== null && exitCode !== undefined ? `（exit=${exitCode}）` : ''}`
        : status === 'timeout'
          ? '超时'
          : `异常：${payload.reason ?? status}`
    // 严重性决定投递方式（这是"面醒好了"与"面发酸了"的区别）：
    //   成功/正常完成 → followup：等我这轮结束再告诉我，不打扰
    //   失败/超时     → steer：插到最近一步边界，立刻让我停手看看
    const failed = status !== 'done' || (exitCode !== null && exitCode !== undefined && exitCode !== 0)
    const text = failed
      ? `【脊柱急报】${limb} 的 ${id} ${verdict}，用了 ${secs}s。可能已经废了，先别继续，用 spine_read 看现场。`
      : `【脊柱反射】${limb} 的 ${id} ${verdict}，用了 ${secs}s。需要时用 spine_read 看输出。`

    try {
      // 优先级：工具调用时绑定的 agent > 当前上下文 agent。
      // 定时器回调里通常没有"当前上下文"，所以绑定才是主路径。
      let agent = boundAgent ?? null
      if (!agent) {
        try {
          const agents = ctx.agents ?? null
          agent = agents?.currentInitiator?.() ?? null
        } catch {
          agent = null
        }
      }
      // 消息必须是带 id + source 的 UserMessage（createUserMessage 就是这个形状）。
      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'spine' },
      }
      // 兼容两版 API：DSH ≥0.2.2 把 followup/steer 放在 Agent 本体上，
      // 旧版放在 agent.inbox 上。两处都试，先本体后 inbox。
      const deliver = (method) => {
        if (typeof agent?.[method] === 'function') {
          agent[method](message)
          return true
        }
        if (typeof agent?.inbox?.[method] === 'function') {
          agent.inbox[method](message)
          return true
        }
        return false
      }
      if (failed && deliver('steer')) {
        // 急事：插到下一步边界，立刻让我停手看现场
        return
      }
      // 常事：**静默注入**，不开新轮次、不唤醒驱动器。
      //
      // DSH 的 inbox 有三个投递语义（源码 dsh-agent-loop 的 Inbox）：
      //   followup(m) → send(m, 'next-turn', true)   开新轮次 + 唤醒
      //   steer(m)    → send(m, 'next-step', true)   插到下一步 + 唤醒
      //   inject(m)   → send(m, 'next-step', false)  插到下一步、**不唤醒**
      //
      // 之前用 followup，等于任务跑完就硬生生造一条新消息、开一个新轮次，
      // 又吵又贵。inject 更贴"醒面"本意：面醒好了就摆在那儿，
      // 等下一次有动作时自然被我看到，不用专门为它开一轮对话。
      //
      // 消费顺序也支持这点：claim() 先取 next-step，再取 next-turn，
      // 所以注入的内容一定会并进下一次请求。
      if (deliver('inject')) {
        return
      }
      // 极旧版本没有 inject 时退回 followup
      if (deliver('followup')) {
        return
      }
    } catch (err) {
      console.warn('[spine] notify failed:', err?.message ?? err)
    }
    console.info('[spine] (no active session) ' + text)
  }

  // ── 本体感：常驻摘要 ──────────────────────────────────────────────────────
  //
  // 每次对话自动带上"我有哪些肢体、各是什么状态"，不用我主动 list。
  // 用 getter 形式的 text，让它在需要时才计算，不阻塞启动。
  // 本体感必须是同步文本：PromptSection.text 只接受 string 或同步函数。
  // 而 census() 要查肢体（异步），所以这里用"缓存快照 + 后台刷新"：
  //   刷新循环异步更新缓存，组装提示时同步读缓存，永不阻塞、永不抛错。
  let censusCache = '## 我的肢体\n- （本体感首次采样中…）'

  const refreshCensus = async () => {
    try {
      const rows = await spine.census()
      const head = [
        '## 我的肢体',
        '你有两套执行系统。**默认走肌肉（herdr）**，只有下面明确的情形才用反射（bash）。',
        '',
        '### 唯一的判据：我此刻要不要等结果',
        '问自己一句话就够了 —— **「我现在就需要这个输出才能决定下一步吗？」**',
        '',
        '- **要** → `bash`（同步返回，我立刻拿到）',
        '- **不要，我打算转身做别的** → `spine_run`（撒手，完成时叫醒我）',
        '',
        '这个判据不需要预估任务多久、也不需要猜谁会在手机上看。',
        '',
        '### 一律走肌肉（不用问，直接 herdr）',
        '- 需要真 PTY / 交互（vim、top、交互式安装器、要人敲密码）',
        '- 你可能会想从手机 Herdr App 上看进度或接管',
        '- 要跑得比这个会话久：DSH 重启后还得活着',
        '- 多个 agent 并行，且要分别看各自的屏',
        '- **拿不准** —— 选错代价不对称：跑去 bash 会丢任务，跑去 herdr 只是多开一个终端',
        '',
        '### 一律走反射（bash）',
        '- 读文件、查状态、git status 这类几秒结束的',
        '- 我需要它的输出才能继续（同步语义）',
        '',
        '### 醒面规则',
        '在 herdr 起了任务 → 立刻撒手做别的，不要盯着等，完成会自动叫你。',
        '揉面（需要马上看输出才能决定下一步）→ 那本来就不该扔 herdr，直接用 bash。',
        '通知：成功等你这一轮结束再说；失败/非零退出会插到下一步立刻打断你。收到【脊柱急报】先看现场。',
        '',
        '### 当前肌肉状态',
        formatCensus(rows).replace(/^- /gm, '- '),
        ...(spine.history.length ? ['', '### 任务台账（最近结束的）', ...formatHistory(spine.history)] : []),

      ].join('\n')
      const watching = spine.watchers.size
      censusCache = watching > 0 ? `${head}\n- 醒面中：${watching} 个任务在等` : head
    } catch (err) {
      censusCache = `## 我的肢体\n- （本体感暂不可用：${err?.message ?? err}）`
    }
  }

  let promptSvc = null
  try { promptSvc = ctx.systemPrompt ?? null } catch { promptSvc = null }
  if (promptSvc?.section) {
    promptSvc.section({
      name: 'spine:limbs',
      order: Number.MAX_SAFE_INTEGER - 10,
      // 同步读取缓存；即使缓存为空也不抛错，避免拖垮整次提示组装。
      text: () => censusCache,
    })
  }

  // 后台刷新本体感：启动即采一次，之后每 15 秒一次。unref 不阻止进程退出。
  const censusTimer = setInterval(() => { void refreshCensus() }, 15000)
  censusTimer.unref?.()
  void refreshCensus()

  // ── 工具注册 ──────────────────────────────────────────────────────────────

  /** 统一包装：把 LimbError 转成工具可读的错误，不炸会话。 */
  const guard = (fn) => async (args, exec) => {
    try {
      return await fn(args, exec)
    } catch (err) {
      if (err?.name === 'LimbError') {
        throw new Error(`${err.limb ? `[${err.limb}] ` : ''}${err.message}`)
      }
      throw err
    }
  }

  ctx.tools.register(
    defineTool({
      name: 'spine_list',
      description:
        '列出所有肢体（herdr 等）及其实体与状态。本体感查询，不改变任何东西。',
      parameters: {
        limb: { type: 'string', description: '只看某根肢体，省略则全部。' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limbs: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  limb: { type: 'string', required: true },
                  available: { type: 'boolean', required: true },
                  detail: { type: 'string' },
                  entities: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        id: { type: 'string', required: true },
                        status: { type: 'string', required: true },
                        title: { type: 'string' },
                        cwd: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
            watching: { type: 'integer', required: true },
          },
        },
        render: (_a, v) => [{ type: 'text', text: formatCensus(v.limbs) + `\n（醒面中 ${v.watching} 个）` }],
      },
      isConcurrencySafe: () => true,
      execute: guard(async ({ limb }) => {
        const rows = limb ? [await spine.census()].flat().filter((r) => r.limb === limb) : await spine.census()
        // 只放有值的字段：DSH 会校验"输出能否 JSON 无损往返"，
        // 显式写入 undefined 会让该键在 round-trip 后消失，直接判为非法输出。
        return {
          limbs: rows.map((r) => {
            const row = { limb: r.limb, available: r.available }
            if (typeof r.detail === 'string' && r.detail) row.detail = r.detail
            row.entities = r.entities.map((e) => {
              const ent = { id: e.id, status: e.status }
              if (e.title) ent.title = e.title
              if (e.cwd) ent.cwd = e.cwd
              return ent
            })
            return row
          }),
          watching: spine.watchers.size,
        }
      }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'spine_run',
      description:
        '在肢体上起一个执行体（进程/终端）。长任务会自动撒手、完成时通知你；短命令直接返回结果。不需要你指定模式。'
        + '命令会自动向 herdr App 自报 working/done 状态（OSC 7501），手机上看得见进度。',
      parameters: {
        limb: { type: 'string', required: true, description: '肢体名，如 herdr。' },
        cmd: { type: 'string', description: 'shell 命令（用 bash -lc 执行）。' },
        name: { type: 'string', description: '实体名，便于后续引用。' },
        cwd: { type: 'string', description: '工作目录。' },
        report: {
          type: 'boolean',
          description: '默认 true：向 herdr App 自报 working/done 状态；命令自己会上报（如 agent）时设 false。',
        },
        pin: {
          type: 'boolean',
          description: '默认 true：长任务（detach）会挂进 App 的 spine tab，手机上能翻到屏幕；设 false 不挂。',
        },
        cleanup: {
          type: 'boolean',
          description: '默认 false：任务结束后保留终端，你还能在手机上翻回屏幕看结果，由 7 天闲置清理（hc-gc）统一收尾。设 true 则结束即删。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limb: { type: 'string', required: true },
            id: { type: 'string', required: true },
            status: { type: 'string', required: true },
            mode: { type: 'string', required: true },
            watching: { type: 'boolean' },
            pid: { type: 'integer' },
            pinned: { type: 'boolean' },
          },
        },
        render: (_a, v) => [
          {
            type: 'text',
            text: `${v.limb} 起了 ${v.id}（mode=${v.mode}${v.watching ? '，撒手中' : ''}${v.pid ? `，pid=${v.pid}` : ''}）`
              + `${v.pinned ? '｜已挂进手机 App 的 spine tab' : ''}`,
          },
        ],
      },
      execute: guard(async ({ limb, cmd, name, cwd, report, pin, cleanup }, exec) => {
        // 在工具调用时抓住 agent，否则定时器回调里拿不到会话上下文
        // exec.agent 可能为空；工具执行期间 currentInitiator() 才是可靠的
        let bound = exec?.agent ?? null
        if (!bound) {
          try { bound = ctx.agents?.currentInitiator?.() ?? null } catch { bound = null }
        }
        const r = await spine.run({ limb, cmd, name, cwd, report, cleanup: cleanup === true, agent: bound })
        // 登记进 App 布局：App 只渲染 herdr-app 文档里的 space/tab 结构，
        // 不登记的话进程活着、状态也有，但手机上没它的位置。
        // 一轮对话一个 space，轮内每个任务一个 tab。
        let pinned = false
        if (pin !== false) {
          pinned = await pinTask(r, { name: name || r.id, cwd, cmd })
        }
        // undefined 会让 JSON 丢键、触发"not lossless JSON"校验失败；
        // null 又不符合 schema 声明的 boolean/integer 类型。所以没值就不带这个键。
        return {
          limb,
          id: r.id,
          status: r.status,
          mode: r.mode,
          pinned,
          ...(typeof r.watching === 'boolean' ? { watching: r.watching } : {}),
          ...(Number.isInteger(r.pid) ? { pid: r.pid } : {}),
        }
      }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'spine_send',
      description: '给实体发文本（通常带回车）。揉面操作，同步返回。',
      parameters: {
        limb: { type: 'string', required: true },
        id: { type: 'string', required: true },
        text: { type: 'string', required: true },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            sent: { type: 'boolean', required: true },
          },
        },
        render: () => [{ type: 'text', text: '已发送' }],
      },
      execute: guard(async ({ limb, id, text }) => {
        await spine.send({ limb, id, text })
        return { id, sent: true }
      }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'spine_read',
      description: '读实体输出（屏幕 + 历史行）。揉面操作，同步返回。',
      parameters: {
        limb: { type: 'string', required: true },
        id: { type: 'string', required: true },
        lines: { type: 'integer', description: '要多少行历史，默认 120。' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            text: { type: 'string', required: true },
          },
        },
        render: (_a, v) => [{ type: 'text', text: v.text || '(无输出)' }],
      },
      isConcurrencySafe: () => true,
      execute: guard(async ({ limb, id, lines }) => {
        const r = await spine.read({ limb, id, lines })
        return { id, text: r.text }
      }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'spine_wait',
      description:
        '等一个执行体结束。默认撒手返回，结束时会唤醒你；不需要盯着等。',
      parameters: {
        limb: { type: 'string', required: true },
        id: { type: 'string', required: true },
        timeoutMs: { type: 'integer', description: '超时毫秒，默认 300000。' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            mode: { type: 'string', required: true },
            status: { type: 'string' },
            watching: { type: 'boolean' },
          },
        },
        render: (_a, v) => [
          {
            type: 'text',
            text: v.mode === 'detach' ? `已撒手等 ${v.id}，完成会叫你` : `${v.id} 结束：${v.status ?? '?'}`,
          },
        ],
      },
      execute: guard(async ({ limb, id, timeoutMs }, exec) => {
        let bound = exec?.agent ?? null
        if (!bound) {
          try { bound = ctx.agents?.currentInitiator?.() ?? null } catch { bound = null }
        }
        const r = await spine.wait({ limb, id, timeoutMs, agent: bound })
        // 和 spine_run 同样的约定：undefined 会让 JSON 丢键，触发
        // "value is not lossless JSON" 校验失败。
        //
        // 这里必须按值取舍，不能照抄四个字段：detach 分支的返回里**没有**
        // status（那条路是"已撒手"，本来就没有结果可言），照抄就会把
        // status: undefined 交给校验器，于是 spine_wait 每次调用都报错。
        return {
          id,
          mode: r.mode,
          ...(typeof r.status === 'string' ? { status: r.status } : {}),
          ...(typeof r.watching === 'boolean' ? { watching: r.watching } : {}),
        }
      }),
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'spine_kill',
      description: '终止实体。揉面操作，同步返回。',
      parameters: {
        limb: { type: 'string', required: true },
        id: { type: 'string', required: true },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            killed: { type: 'boolean', required: true },
          },
        },
        render: () => [{ type: 'text', text: '已终止' }],
      },
      execute: guard(async ({ limb, id }) => {
        await spine.kill({ limb, id })
        return { id, killed: true }
      }),
    }),
  )

  // ── 学习：查看 / 重置 ─────────────────────────────────────────────────────
  ctx.tools.register(
    defineTool({
      name: 'spine_doctor',
      description:
        '自检：一次查完所有会沉默失败的地方（core 可达、事件订阅、布局可写、登记终端是否存活）。'
        + '出问题时先跑它，比一路试错快。只读，不改任何状态。',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            failures: { type: 'integer', required: true },
            warnings: { type: 'integer', required: true },
            checks: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  check: { type: 'string', required: true },
                  level: { type: 'string', required: true },
                  detail: { type: 'string', required: true },
                },
              },
            },
            report: { type: 'string', required: true },
          },
        },
        render: (_a, v) => [{ type: 'text', text: v.report }],
      },
      isConcurrencySafe: () => true,
      execute: guard(async () => {
        const doctor = new Doctor({ socketPath })
        const checks = await doctor.runAll({ spine })
        const failures = checks.filter((c) => c.level === 'fail').length
        const warnings = checks.filter((c) => c.level === 'warn').length
        return {
          ok: failures === 0,
          failures,
          warnings,
          checks,
          report: renderReport(checks),
        }
      }),
    }),
  )

  // ── 拦截：把「会长时间阻塞的 bash」推回肌肉 ────────────────────────────────
  //
  // 挂 tools/pre-execute（waterfall）。它在工具真正执行**之前**跑，
  // 所以判据只能是命令形态 —— 看不到耗时。
  //
  // 为什么值得挂：DSH 的 bash 超时后默认**转后台**而不是杀掉
  // （promoteOnTimeout 默认 true），长命令会悄悄变成 job，
  // 既占着资源又容易被忘。事前拒绝比事后补救干净。
  //
  // 关键约束：
  //   1. 全同步，不 await —— 每次工具调用都会经过这里，加 IO 就是给所有操作加延迟
  //   2. 放行必须 return next() —— waterfall 里不返回 next 会掐断整条链，
  //      其他插件的判断全会失效
  // 注意：这里关的是**拦截**，不是 bash 工具本身。
  // bash 永远可用 —— 它是最快的反射，没有任何理由关掉。
  const guardEnabled = config?.guard?.enabled !== false
  if (guardEnabled && typeof ctx.on === 'function') {
    ctx.on('tools/pre-execute', (exec, next) => {
      try {
        if (exec?.name === 'bash') {
          const cmd = exec.arguments?.command
          const hit = classifyBash(cmd)
          if (hit.block) {
            // 模型显式要后台的，尊重它 —— 此时命令不进前台，不会被掐断
            if (exec.arguments?.run_in_background === true) return next()
            return Promise.resolve({ kind: 'deny', reason: denyReason(hit, cmd) })
          }
        }
      } catch (err) {
        // 拦截器自己出错绝不能影响工具执行 —— 放行，只记一笔
        console.warn('[spine] guard failed, allowing:', err?.message ?? err)
      }
      return next()
    })
  }

  // ── 第二道防线：8 秒掐断 ──────────────────────────────────────────────────
  //
  // 第一道是「看图识命令」，漏网之鱼（形态没被识别、实际却很久）靠这道兜。
  //
  // ## 为什么不能用配置（都试过了）
  //
  //   bash-sandbox 的 timeoutMs 能改（已设 8000），而且确实生效 —— 但它只决定
  //   「等多久」。真正决定「等到了怎么办」的是 tool-bash 的 promoteOnTimeout，
  //   而它：
  //     - 在 apply() 时求值一次存进闭包常量，运行时改不了
  //     - 只能通过配置改，但顶层 tool-bash 是 disabled:true；真正跑的是 agent
  //       容器 config.plugins 里每个 agent 各一份的嵌套条目，而 patch 的
  //       buildMap 只递归 group（config 是数组那种），打不到 plugins 里的
  //   结果是：8 秒到了先注册成 job（onExpiry:"none"，根本不会 kill），
  //   再等，等待超了就 promote 成后台 job。实测 `python3 sleep 20` 确实在
  //   8000ms 后变成 "moved to background job"，不是掐断。
  //
  // ## 所以用 signal
  //
  //   tools/execute 能把 exec.signal 换成自己的（文档明说允许），dispatch 会把
  //   它和调用方的 signal 融合。这里挂一个 killAfterMs 的定时器去 abort，
  //   bash 收到取消后自己收尾，进程被杀。到点就断，不留后台 job。
  //
  // @mode
  const killAfterMs = Number(config?.guard?.killAfterMs ?? 8000)
  if (guardEnabled && Number.isFinite(killAfterMs) && killAfterMs > 0 && typeof ctx.on === 'function') {
    ctx.on('tools/execute', async (exec, next) => {
      if (exec?.name !== 'bash') return next()
      // 模型自己要后台的（没有超时概念），不掐
      if (exec.arguments?.run_in_background === true) return next()
      // 模型显式给了更短的超时，尊重它
      const given = exec.arguments?.timeoutMs
      if (Number.isFinite(given) && given > 0 && given <= killAfterMs) return next()

      const original = exec.signal
      const ctl = new AbortController()
      let fired = false

      // 掐断前先给工作目录拍个浅快照 —— 掐断后要用它比对出残留。
      // 为什么现在就拍：命令一旦开跑就会往目录里写东西，事后拍就分不清
      // 哪些是它留下的、哪些本来就在。
      // 拍快照失败不阻断（目录不存在 / 没权限都无所谓，只是少点诊断信息）。
      const workdir = resolveWorkdirFor(exec, ctx)
      const before = await snapshotTop(workdir).catch(() => ({ ok: false, entries: new Map() }))

      const timer = setTimeout(() => {
        fired = true
        ctl.abort(new Error(`spine: bash 超过 ${killAfterMs}ms，已掐断`))
      }, killAfterMs)
      if (typeof timer?.unref === 'function') timer.unref()

      // 调用方自己取消时，也别让定时器悬着
      const onCallerAbort = () => { clearTimeout(timer); ctl.abort(original?.reason) }
      try { original?.addEventListener?.('abort', onCallerAbort, { once: true }) } catch { /* 老 signal 可能不支持 */ }

      exec.signal = ctl.signal
      try {
        const result = await next()
        // 被我们的定时器掐断时，dispatch 已经把结果归一化成 ABORTED 了，
        // 模型只会看到一句 "tool call aborted"，不知道该改投 spine_run。
        // 这里换成能指路的话。真正的进程终止仍然由上面的 abort 完成。
        if (fired) {
          return killedResult(killAfterMs, workdir, before, exec.arguments?.command)
        }
        return result
      } catch (err) {
        if (fired) {
          return killedResult(killAfterMs, workdir, before, exec.arguments?.command, err)
        }
        throw err
      } finally {
        clearTimeout(timer)
        try { original?.removeEventListener?.('abort', onCallerAbort) } catch { /* ignore */ }
        exec.signal = original
      }
    })
  }

  // ── 生命周期 ──────────────────────────────────────────────────────────────
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      clearInterval(censusTimer)
      spine.dispose()
    })
  } else {
    ctx.on?.('dispose', () => spine.dispose())
  }
}

/**
 * 解析一次 bash 调用真正的工作目录，用于拍残留快照。
 * 和 bash 自己的规则保持一致：有 workdir 就用（相对路径按进程 cwd 解析），
 * 否则用进程 cwd —— 拿不准就返回 undefined，快照会自然跳过。
 */
function resolveWorkdirFor(exec, ctx) {
  try {
    const w = exec?.arguments?.workdir
    if (typeof w === 'string' && w.length > 0) {
      return path.isAbsolute(w) ? w : path.resolve(process.cwd(), w)
    }
    return process.cwd()
  } catch {
    return undefined
  }
}

/**
 * 掐断后的统一返回：把路指清楚。
 *
 * 这里刻意**不做任何自动改道** —— 不改投 spine、不转后台、不重试。
 * 只做两件事：
 *   1. 明确告诉模型「此路不通」：这条路 8 秒就到头，重试没有意义
 *   2. 明确给出唯一出路：spine_run，参数都拼好
 *
 * 为什么不自动：自动改道会让模型误以为命令正常完成了，也让界面上
 * 看不到真正的 spine_run 调用。让它自己调一次，GUI 里就有清晰的
 * spine_run 卡片，人也能看见任务去哪了。
 *
 * 为什么也要报残留：8 秒掐断只解决「进程还在跑」，不解决「磁盘留下
 * 半成品」。实测 git clone 被掐断后目标目录留空壳，重跑同一条命令会被
 * "already exists and is not an empty directory" 直接挡死。
 */
async function killedResult(killAfterMs, workdir, before, command, err) {
  // 残留详情放在最后，先给结论 —— 模型先要知道「别再试了」
  let residue = ''
  try {
    const after = await snapshotTop(workdir)
    if (after.ok && before.ok) {
      residue = renderResidueHint(diffSnapshot(before, after), workdir, killAfterMs)
    }
  } catch {
    // 残留诊断失败不影响主结果
  }

  const usage = command
    ? `\nspine_run({ cmd: ${JSON.stringify(String(command).slice(0, 500))}, cwd: ${JSON.stringify(workdir ?? '')}, name: "<短标签>" })`
    : ''

  const text = [
    `⛔ 此路不通：这条命令在 bash 里超过 ${killAfterMs}ms，已被掐断（进程已终止，没有转后台）。`,
    '重试没有意义 —— 同样的命令还是会在这里被掐断。',
    '',
    '✅ 唯一出路：用 spine_run 派出去。它会撒手，完成时通知你，手机 App 上也能看到。',
    usage,
  ].join('\n')

  const tail = residue ? `\n\n${residue}` : ''

  return {
    isError: true,
    error: {
      name: 'bash',
      code: 'SPINE_KILLED_AFTER_TIMEOUT',
      reason: err ? String(err?.message ?? err) : `killed after ${killAfterMs}ms`,
    },
    content: [{ type: 'text', text: text + tail }],
  }
}

export { decideMode }
