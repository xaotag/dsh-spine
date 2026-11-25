# dsh-spine

把 herdr 当成「肌肉」接进 DeepSeek Harness：派任务、撒手、完成时被叫醒，
并且让任务在手机 Herdr App 里看得见、可以随时接管。

设计隐喻：**脊柱**。反射（bash）是短促的即时反应，肌肉（herdr）是要持续用力、
能看到、能换手的执行体。中间的神经负责一件事：**醒面完成时叫我。**

---

## 工具

| 工具 | 用途 |
|---|---|
| `spine_run` | 起一个执行体。长任务自动撒手，完成时回调 |
| `spine_send` | 给实体发文本（带回车） |
| `spine_read` | 读屏幕（`lines` 控制行数） |
| `spine_wait` | 等它结束（默认撒手） |
| `spine_list` | 本体感：有哪些肢体、各是什么状态 |
| `spine_kill` | 终止实体 |
| `spine_doctor` | 自检：core 可达、事件订阅、布局可写、登记终端存活 |

> **在这个仓库里改代码，先读 [AGENT.md](./AGENT.md)** —— 那份是实现视角：
> 挂了哪几个扩展点、每条的红线、踩过的坑、为什么某些看起来更简单的做法不成立。

---

## 判据：什么时候用肌肉

**唯一的判据是「我此刻要不要等结果」。**

| 情形 | 选择 |
|---|---|
| 现在就要这个输出才能决定下一步 | `bash`（同步返回） |
| 打算转身做别的 | `spine_run`（撒手，完成时叫醒） |
| 需要真 PTY / 交互（vim、交互式安装器、要敲密码）| `spine_run` |
| 可能要从手机上看进度或接管 | `spine_run` |
| 要跑得比这个会话久（DSH 重启后还得活着）| `spine_run` |
| **拿不准** | `spine_run` —— 选错代价不对称 |

**为什么拿不准就走肌肉**：跑去 bash 选错会丢任务（DSH 一重启进程就没了）；
跑去 herdr 选错只是多开一个终端。

---

## 三层：可见 · 记忆 · 学习

### 1. 可见（让 App 看得见）

任务要出现在手机 App 里，必须**登记进 `herdr-app` 布局文档**。
只起终端是不够的 —— 这是最容易漏的一步，细节见
`~/.dsh/skills/herdr-socket/SKILL.md` 的「App 可见性的完整条件」。

**布局策略**（据 App 的真实几何：space 竖向列表能放很多，tab 横向胶囊容易挤满）：

```
space  「spine 11-24 08:31」        ← 一轮对话一个，竖向列表里多一行
  tab   「verify」                  ← 一组相关任务一个
    block  terminal t3w             ← 窗格，竖向堆叠
    block  terminal t3x
  tab   「inspect」                 ← 不相关的任务另开
    block  terminal t40
```

**归组规则**（`lib/grouping.js`）：

1. 同 `cwd` + 同命令族 → 并
2. 同 `cwd` + 同意图 → 并（`verify` = test/build，`ship` = git/docker，`inspect` = net）
3. 否则 → 新开 tab
4. 单 tab 最多 4 个窗格

所以 `pnpm test` 和 `pnpm build` 会进同一个 tab（都是 `verify`），
而 `curl` 会独立门户。

### 2. 记忆（台账）

任务结束时记两处：

**只保留内存台账**（最近 20 条），给本体感摘要和 `spine_list` 用，不进任何长期库。

**曾经推过 OpenViking，已停**（2026-11-24）。原因是推的内容和长期记忆的语义不匹配：

| 问题 | 具体 |
|---|---|
| 素材是噪声 | 推「任务跑完 exit=0」，OpenViking 抽成用户偏好文件，内容形如 `Task '热重载测试' result: Success with command 'sleep 120'` |
| 每轮被注入 | 既浪费 token 又误导判断 |
| 抽不出经验 | 官方定义 trajectory 是「读某条 Experience 之后的执行过程」，而 Experience 要由**真实工作**积累；一堆 `sleep` 没有目标、没有失败、没有诊断，自然抽不出东西 |

实测：29 个归档、146 条记忆，trajectory / experience / skill **全是 0**。

**将来要接记忆，正确的原料是「出过岔子的过程」**：
目标 → 尝试 → 失败签名 → 根因 → 修法 → 验证。
顺风顺水的任务没有可泛化的东西 —— 疼才有信息。

---

## 醒面规则：通知怎么送到我面前

在 herdr 起了任务 → **立刻撒手做别的**，不要盯着等。

判据是「中间需不需要我的手」，不是耗时：

| 情况 | 投递方式 | 效果 |
|---|---|---|
| 成功/正常完成 | **`inject`** | 静默注入下一步，**不开新轮次、不唤醒** |
| 失败/超时 | `steer` | 插到最近一步边界，**唤醒**我停手看现场 |

### 为什么成功用 `inject` 而不是 `followup`

DSH 的 inbox 有三个投递语义（源码 `dsh-agent-loop` 的 `Inbox`）：

```js
send(message, target, wakeup)                        // 底层
followup(m) { this.send(m, 'next-turn', true) }      // 开新轮次 + 唤醒
steer(m)    { this.send(m, 'next-step', true) }      // 下一步 + 唤醒
inject(m)   { this.send(m, 'next-step', false) }     // 下一步、不唤醒
```

`followup` 的语义是「**这个成为下一轮唯一的普通消息**」—— 任务跑完就硬造一条新消息、
开一个新轮次，又吵又贵。

`inject` 才符合「醒面」：面醒好了就摆在那儿，等下一次有动作时自然被看到，
不需要专门为它开一轮对话。消费顺序也支持这点 —— `claim()` 先取 `next-step` 再取 `next-turn`，
所以注入的内容一定并进下一次请求。

`agent.inject()` 不唤醒，注入的 context 会在空闲的 inbox 里一直等，
直到 followup 或 steer 把它带走。

---

## 模块

```
lib/
  index.js       插件入口：工具注册、本体感摘要、通知投递
  spine.js       脊柱核心：肢体注册表、模式判定、监视器、台账
  protocol.js    Limb 基类、LimbError、状态归一化
  layout.js      herdr-app 布局登记（space/tab/多窗格）
  grouping.js    任务相关性判定（决定哪些任务并进同一个 tab）
  doctor.js      自检：沉默失败点一次查完（只读）
  limbs/
    herdr.js     herdr-core 肢体：terminal.* + OSC 7501 上报
    events.js    事件订阅：events.subscribe 长连接，零轮询
```

---

## 完成判定：事件驱动，不轮询、不读屏

herdr-core 是 **Unix domain socket**（`unix:///run/user/<uid>/herdr-core/default.sock`），
JSON-RPC 2.0，一行一个 JSON 帧。除了请求/响应，服务端会主动推 `method: "event"` 通知帧：

```
{"jsonrpc":"2.0","method":"event","params":{
  "type":"status","terminal":"t4q","seq":1480,
  "data":{"reported":true,"status":{"state":"working"}}}}
```

订阅一次（长连接）就能拿到全部信号：

| 事件类型 | 内容 | 用途 |
|---|---|---|
| `created` | 终端建立 | — |
| `foreground` | 前台进程变化 | 观察在跑什么 |
| `status` | `{reported, status: {state}}` | **完成判定的首选**（OSC 7501 上报） |
| `turn` | `{state, turn}` | 回合结束 |
| `finished` | `{exit_code, reason, signal}` | 进程真退出（非 shell 托管时） |
| `removed` | — | 终端被删 |

**实现**：`lib/limbs/events.js` 的 `waitForEvent()` 开一次性连接，命中即关。
`HerdrLimb.watchTerminal()` 三个信号源竞速 —— status=done/error、finished、removed，谁先到算谁。

**为什么不用轮询 + 读屏**（之前的做法）：

| 项 | 轮询读屏 | 事件驱动 |
|---|---|---|
| 请求量 | 每秒 2 个（list + read 80 行）| **0** |
| 完成延迟 | 最多 4 秒（轮询粒度）| **~8ms** |
| 退出码 | 屏幕正则猜 | **事件直接给** |
| 屏幕噪音 | 要打 `[spine] 完成 exit=0` 标记 | **不需要** |

实测：3 秒任务，通知在 3008ms 到达。

**一个坑**：`entity.id` 是名字（`id-test`），`entity.address` 才是终端地址（`t4t`）。
事件通道必须用 **address**，用 id 永远匹配不上。

## 拦截：一个反射 + 一个计时器

```
命令 → [反射: pre-execute 看字面量] → deny，模型改投 spine_run
              ↓ 不是 sleep / timeout，放行
       [计时器: tools/execute]  → 8 秒到，掐断，模型改投 spine_run
              ↓ 8 秒内跑完
           正常返回
```

### 反射：只拦两个（`tools/pre-execute`）

**只有 `sleep` 和 `timeout`。** 不看秒数，出现就拦。

| 看到 | 为什么拦 |
|---|---|
| `sleep` 任意秒数 | 明摆着在等。等 1 秒也是白占一次工具往返，而且必然先耗满 8 秒再被掐断、再改道，纯属绕圈 |
| `timeout N ...` | 显式写 timeout 的字面意思就是「我预期它久」。既然预期会久，一开始就该交给 spine |

**为什么不拦别的**：早先这里挂了十几条 —— `pnpm install`、`cargo build`、
`make`、`docker build`、`git clone`、`tail -f`、`watch`、`vim` …… 试图靠
命令长什么样预测它会不会久。实践下来既不可靠又招人烦：

- **不可靠**：`pnpm install` 有缓存时 2 秒就完，`make` 增量编译也是。
  按名字猜耗时，猜错的代价是模型被迫多绕一轮。
- **没必要**：8 秒掐断看的是**实际耗时**，不是名字 —— 那才是真正的判据。

所以现在的分工：反射管「明摆着在等」的两种写法，其余全部交给计时器。

> 观点修正：早先 `timeout N` 是放在**豁免**里的（当成「用户已经自己限时了」）。
> 方向反了 —— 显式写 timeout 恰恰说明预期会久。已翻过来。

### 计时器：8 秒硬掐断（`tools/execute`）

除了上面两种写法，**其他命令一律先跑**，跑超过 8 秒才掐断。

这样 `pnpm install` 有缓存就正常返回（2 秒），真的装了很久才被掐 ——
判据是实际耗时，不需要事先猜。

**配置路线全部堵死**，逐条记下来免得再试：

- `bash-sandbox.timeoutMs = 8000` 确实生效 —— 但它只决定「等多久」
- 决定「等到了怎么办」的是 `tool-bash` 的 `promoteOnTimeout`，而它：
  1. 在 `apply()` 时求值进闭包，运行时改不了
  2. 只能走配置，但顶层 `tool-bash` 是 `disabled: true`；真正跑的是
     agent 容器 `config.plugins` 里每个 agent 各一份的嵌套条目，而 patch
     的 `buildMap` 只递归 `group`（`config` 是数组那种），打不到 `plugins` 里的
- 结果：到点先注册成 job（`onExpiry:"none"`，**根本不会 kill**），再等，
  等待超了就 promote 成后台 job —— 长了腿溜走，还占着资源

所以改用 `tools/execute` 替换 `exec.signal`（文档明说 wrapper 可以改
signal，`dispatch` 会把它和调用方 signal 融合），挂 `killAfterMs` 定时器
`abort`，bash 收到取消自己收尾，进程被杀，**不留后台 job**。

```yaml
config:
  guard:
    killAfterMs: 8000   # 默认 8000；设 0 关闭计时器
```

### 掐断之后：残留释放

掐断解决「进程还在跑」，**没解决「磁盘上留下了什么」**。这是两个问题。

实测（2026-11-25）：掐断一个 `git clone` 后目标目录留下了空壳，
重跑同一条命令会被

```
fatal: destination path 'x' already exists and is not an empty directory.
```

直接挡死 —— 命令没跑完，重跑又进不去，人就卡在那里了。构建更隐蔽：
半装的 `node_modules`、写了一半的 `target/`，下次基于半损状态继续，
报错信息完全不相关。

**做法是检测 + 告知，不是自动删。** 粗暴删除比残留更危险：

- clone 的目标可能用户本来就有东西
- 用户可能 `cd` 去了别处、或写的是 `~/data`
- 删掉 `.cargo` / `target/` 要重新下几百 MB，比残留更慢

所以：启动前给工作目录拍一层浅快照，掐断后再拍一次，比对出新增/变化的
条目；命中 `.git` / `node_modules` / `target` / `dist` / `.venv` 这类
「半成品标记」的重点标出来，并给出**可直接执行的清理命令**。

```
这条命令跑了 8000ms 还没结束，已掐断（进程本身已终止，不留后台 job）。

⚠ 工作目录里留下了可能是半成品的条目：target
  它们会让**重跑同一条命令**失败（例如 git 报 "already exists and is not an empty directory"，
  或构建基于半损状态继续）。重跑前先清掉：
    rm -rf /tmp/proj/target

长任务改用 spine_run 派出去 —— 会撒手，完成时通知，手机上也能看进度，
而且不会半途掐断，也就没有这些残留。
```

干净目录里跑超时命令，则只报一句「工作目录没有留下新增文件」——不误报。

> 进程层面本来就有兜底：bash 执行器是 `managed-range SIGTERM→SIGKILL`
> 升级，`graceMs` 默认 3 秒。实测无限循环被掐断后 `ps` 查不到任何残留。
> 这一节补的是**磁盘**那一半。

### 实测

```bash
$ sleep 5; echo hi
Error: 等待本身不需要占着对话窗口 —— 用 spine_run 起一个后台终端等，等完它会叫你。
命中规则：sleep（显式等待：属于睡面，不该占着对话）
用法：spine_run({ cmd: "...", cwd: "...", name: "..." })

$ timeout 3 ls
Error: 你在用 timeout 包裹命令，说明预期它耗时长；那就直接交给 spine。
命中规则：timeout-wrapper（用 timeout 包裹说明预期耗时长）

$ python3 -c "import time; time.sleep(20)"
Error: 这条命令跑了 8000ms 还没结束，已掐断（不留后台 job）。
改用 spine_run 派出去 —— 会撒手，完成时通知，手机上也能看进度。

$ pnpm install        ✅ 放行（2 秒就完就正常返回，久了才被掐）
$ cargo build         ✅ 放行（同上）
$ tail -f log         ✅ 放行（8 秒后被掐，和别的命令一样）
$ git status          ✅ 放行
$ echo hi             ✅ 放行
```

### 反射的硬约束

1. **全同步，不 await** —— 每次工具调用都经过这里，加 IO 就是给所有操作加延迟
2. **放行必须 `return next()`** —— waterfall 里不返回会掐断整条链，其他插件的判断全失效

### 边界

- `nohup sleep 30 &`（用户自己脱离/后台化了）→ 放行
- 模型显式传 `run_in_background: true` → 放行（两道防线都让路，
  它没有「前台等待」这回事）

### 已知副作用

反射是**纯字面量**匹配，不理解上下文。所以：

- commit message / 文档里出现 `sleep`、`timeout` 字样，会让那条 `git commit` 被拒
  —— 改用 `git commit -F <文件>`
- heredoc 内容里出现这些词，同样会被拒

这是刻意的取舍：反射要快、要可预测，宁可误拒（换个写法就行）。

### 关掉拦截（bash 本身永远可用）

**注意这里关的是「拦截」，不是 bash。** bash 是最快的反射 ——
几毫秒返回的东西走 herdr 反而是浪费，所以 bash 工具没有任何理由关掉。

只在你嫌拦截烦时，把规则关掉：

```yaml
config:
  guard:
    enabled: false
```

关掉后反射和计时器一起失效：bash 恢复原样，长命令照跑，超时转后台。

## 自检：`spine_doctor`

这套系统有几处**沉默失败点** —— 坏了以后表现都很像"没反应"：

| 坏在哪 | 表现 |
|---|---|
| socket 不通 | 所有调用超时 |
| `events.subscribe` 不工作 | **任务照跑，但完成通知永远不来** |
| `spaces[0]` 不是 home | 安全闸拒绝写入，布局登记全失效 |
| 登记的终端已 finished | App 里是空壳 |

都不抛异常，只会安静地不工作。所以有了 `spine_doctor`：**只读，一次查完。**

```
✅ probe      herdr-core 可达（0.1.21，3ms）
✅ events     订阅正常（seq=1641，快照 40 个终端）
✅ layout     可写（spaces[0]=home，共 1 个 space）
✅ registry   没有 spine 布局引用（尚无任务）
✅ internal   监视中 0 个，台账 0 条
```

它真的抓到过东西：第一次跑就报出 `架构验收` tab 里 2 个引用指向已结束终端（`t4w`/`t4z`），
正是 App 里看得到的"空壳"。

**出问题时的第一动作**：跑 `spine_doctor`，不要一路试错。

## 为什么 OpenViking 抽不出 experiences / skill（查文档 + 实测结论）

**结论：卡在 `stage`，不在开关。**

### 九个内置记忆类型，分两个阶段

| 类型 | stage | 模板 enabled | 这个部署里能否产出 |
|---|---|---|---|
| profile | user（默认） | true | ✅ |
| preferences | user | true | ✅ |
| entities | user | true | ✅ |
| events | user | true | ✅ |
| **experiences** | **agent** | true | ❌ 被裁掉 |
| **trajectories** | **agent** | true | ❌ 被裁掉 |
| cases | 默认 | true | ❌ 被裁掉 |
| tools | 默认 | true | ❌ |
| **skills** | — | **false** | ❌ 模板默认关 |

依据：`system_assets/memory/memory_templates/builtin/*.yaml` 里的 `stage:` 字段。
四个基础类型**没有** `stage` 字段（默认 `user`），`experiences.yaml` 和
`trajectories.yaml` 明写 `stage: agent`。

### 白名单只收 stage=user 的类型

会话 API 文档原文：

> 可选的顶层 `memory_types` 将抽取限制为指定的 **enabled** memory schema。
> 包含 `experiences` 时会自动激活 `cases` 和 `trajectories`；
> 不包含 `experiences` 时，显式传入的 `cases` 和 `trajectories` 会被忽略。

实测：建会话时传

```json
["profile","preferences","entities","events","experiences"]
```

API 回显服务端**自动补全**成 7 个（证明这段逻辑生效了）：

```json
["cases","entities","events","experiences","preferences","profile","trajectories"]
```

但**提交后**归档里实际生效的是：

```json
["entities","events","preferences","profile"]
```

→ `stage=agent` 的三个类型在落盘前被裁掉。

### 试过但没用

| 尝试 | 结果 |
|---|---|
| `memory.session_skill_extraction_enabled = true` | 无效：`skills.yaml` 本身 `enabled: false` |
| `vlm.max_tokens = 32768` | **有效**，但只解决「抽取被截断」；记忆从 139 → 146，仍无 experiences |
| `agent_evolution.enabled = true`（写在 `ov.conf`）| **无效**：那是全局段，这个开关是**账号级**运行时配置 |
| `PUT /api/v1/admin/agent-evolution {"enabled":true}` | **有效**：白名单 4 → 7（+cases/experiences/trajectories），热生效不用重启 |
| 会话 `memory_policy.memory_types` 含 experiences | 无效：stage=agent 被裁 |

### 要真跑通得改什么

`stage: agent` 的类型属于 Agent 进化路径，默认不参与普通 session commit。
按文档「部署模板可以扩展或覆盖 Registry」，需要：

1. `memory.custom_templates_dir` 指向自定义模板目录（同名 `memory_type` 覆盖已加载模板）
2. 在自定义模板里把 experiences / trajectories 的 `stage` 改成 `user`

**更正**：上面这段推断错了一半。`stage` 不是拦路的地方 ——
真正的原因是账号级 `agent_evolution` 开关默认关着，关着时
`compressor_v3` 会主动 `difference_update(AGENT_EVOLUTION_MEMORY_TYPES)`
把 cases/experiences/trajectories 剔掉。

账号开关打开后白名单确实变成 7 个，归档里也记下
`"agent_evolution": {"enabled": true, "skip_reason": null}`。

但 experiences 仍然没写出来。原因在官方「Agent 进化」页：

> The Agent Evolution API reports trajectories **linked to a successful read
> of a specific Experience**. A read establishes the link...
> A commit that **produces no trajectories** does not increase the count.

即：**先有 Experience → Agent 读到它 → 才产生 trajectory**。
我自己灌的排查素材里没有「读某条 Experience 然后照做」这个动作，轨迹无从建立。
白名单里的 `experiences` 是**写入目标**，不是**输入来源**。真正的自举要靠真实工作先攒出第一条。

### 记住这个教训

我一开始在 `ov.conf` 的全局开关上折腾了半天，又反复提交想「逼」出 skill ——
**都在错误的层级**。正确的排查顺序应该是：

```
先看模板有没有这个类型（enabled / stage）
  → 再看会话白名单允不允许
    → 最后才看全局开关
```

README 前面「踩过的坑」都是行为层面的，这一条是**层级层面**的：
**开关对了，层不对，照样不出结果。**

## 踩过的坑（按代价排序）

### 1. 走错服务，绕了几小时

`~/.config/herdr/herdr.sock`（TUI）看起来像「那个 herdr 的 socket」，
但**手机 App 认的是 `/run/user/<uid>/herdr-core/default.sock`**。

一度把整个肢体改成走 TUI 的 `pane.*`，还建了真的 workspace/pane ——
结果 App 更加看不到。**TUI 那条树 App 根本不读。**

### 2. 起了终端但没登记，App 里没有位置

`terminal.run` 出来的终端 `pane_id` / `workspace_id` 都是空的，
不在 `herdr-app` 文档的 space/tab 树里。App 渲染的是那棵树。

### 3. OSC 状态上报两种写法都不对

- 格式：只有 `state=working` 被解析，`working` / `state:working` 全部无效
- 执行方式：必须走脚本文件，`bash -lc "..."` 会被参数拆解、命令根本不执行

### 4. 中文任务名直接被拒

herdr 的 `name` 只收 ASCII、1-32 字符、不能形似终端 id、且活终端不能重名。
`safeName()` 做 ASCII 化（中文塌空时加时间戳保唯一），人看的标签另放 tab 名和终端标题。

### 5. 顺手清 space 时把 `home` 也删了

`hc-layout` 每 5 分钟跑一次，代码里写死操作 `spaces[0]` 并整体替换它的 tabs。
所以自建 space 一律追加到末尾，写入前校验 `spaces[0].name === 'home'`，
不是就放弃写入。

### 6. 以为插件能热重载

DSH 的热重载（`dsh-client-hmr`，轮询 500ms）只覆盖 **Web 前端**产物。
**host 插件改完必须重启 `dsh-web`** —— 实测：改完代码后同名任务仍然报重名，
说明改动没生效。

---

## 已知限制

| 限制 | 影响 | 备注 |
|---|---|---|
| space 按**时间窗**（15 分钟）分轮，不是精确 turn 号 | 一轮聊太久才派第二个任务会被分成两个 space | `ctx.on('session/event')` 订阅 `turn/start` 实测收不到（无报错）；要精确得注入 `sessionProjections` 走 `turnBoundaryOf()` |
| ~~任务跑完窗格变空~~ | 已解决 | 终端托管长驻 shell（`argv: ['bash','-l']` + `terminal.send`），命令跑完终端仍 `live`，App 持续渲染 |
| 台账进 OpenViking 可能被丢弃 | 跨会话召回不稳 | 抽取策略认为单条任务流水不算可复用知识 |
| 任务完成后从 App 的 **Inbox** 消失 | 不影响翻屏：space/tab 结构和终端都还在 | **刻意行为**：回到 shell 提示符时 core 会清除语义状态，Inbox 只显示有状态的终端。挂住前台（`read -r _`）能留住 `done`，但终端就不能当 shell 用了 —— 按官方行为走，别挂 |
