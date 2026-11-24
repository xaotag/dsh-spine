# 变更记录

只记**为什么改**。怎么改看代码，踩过什么坑看 README。

---

## 2026-11-24

### 停推台账到 OpenViking，删 `learn.js` 与 `ledger.js`

**背景**：原设计想把任务流水灌进 OpenViking，攒够量后由它泛化成 skill。
实测这条路走不通，原因在两头：

1. **素材是噪声**：推的是「任务跑完 exit=0」状态行。OpenViking 抽成了
   用户偏好文件（`preferences/.../task_status.md`），内容形如
   `Task '热重载测试' result: Success with command 'sleep 120'` —— 每轮被注入，
   既浪费 token 又误导判断。
2. **机制不匹配**：官方对 trajectory 的定义是「读了某条 Experience 之后的执行过程」，
   而 Experience 本身要由**真实工作**积累。一堆 `sleep` 测试没有目标、
   没有失败、没有诊断修复，抽不出任何可复用过程。
   实测 29 个归档、146 条记忆，trajectory / experience / skill **全是 0**。

`learn.js` 同时删掉：它按命令首词聚合（`cd /tmp/x && for...` 跑 600 秒被记成 `cd`），
统计的是耗时不是因果，样本再多也只会得到一张更长的「命令→耗时」表。

**保留**：`spine.history` 内存台账（最近 20 条），只给本体感摘要和 `spine_list` 用，
不进任何长期库。

### 完成通知改用 `inject`，不再 `followup`

`followup` 的语义是「成为下一轮唯一的普通消息并唤醒驱动器」——
任务跑完就硬造一条新消息、开一个新轮次。

`inject` 是 `send(m, 'next-step', false)`：静默插到下一步、**不唤醒**，
符合「醒面好了就摆在那儿，等我下次有动作时自然看到」。

消费顺序支持这点：`claim()` 先取 `next-step` 再取 `next-turn`。

失败仍然用 `steer`（插到下一步边界 + 唤醒），因为那种情况要我立刻停手。

### 新增 `spine_doctor` 自检

这套系统有几处**沉默失败点**，坏了表现都像「没反应」：
socket 不通、事件订阅失效（任务照跑但永不回调）、`spaces[0]` 不是 home
（安全闸拒绝写入）、登记的终端已 finished（App 里是空壳）。

只读检查五项：`probe` / `events` / `layout` / `registry` / `internal`。

它立刻抓到过真问题：`架构验收` tab 里 2 个引用指向已结束的终端。

### 终端改为托管长驻 shell

原来把命令当终端主进程（`argv: ['bash', script]`），命令一退终端就 `finished`，
App 的 `herdr-app` 布局里那块就空了。

改成终端托管 `bash -l`，命令通过 `terminal.send` 投进去。命令跑完后 shell 还在，
`state` 保持 `live`，App 持续渲染，屏幕留着，还能直接接管打字。

### 完成判定改为事件驱动

原来每秒轮询 `terminal.list` + 读 80 行屏幕。问题：请求量大、屏幕输出会被截断、
靠正则猜退出码、延迟最多 4 秒。

改用 `events.subscribe`（Unix socket 上的长连接，JSON-RPC 2.0 一行一帧）。
`HerdrLimb.watchTerminal()` 让三个信号源竞速：`status=done/error`、`finished`、`removed`。

实测 3 秒任务，通知在 3008ms 到达 —— 延迟 8ms。

**踩坑**：`entity.id` 是名字（`id-test`），`entity.address` 才是终端地址（`t4t`）。
事件通道必须用 address，用 id 永远匹配不上。

### 布局按 App 的真实几何重做

实机截图确认：**space 是竖向列表（能放很多），tab 是横向胶囊（一屏约 3 个）**。
所以分配原则是「多的维度给 space，少的给 tab」，反了会把横向胶囊挤爆。

- space：一轮对话一个，名 `spine 11-24 08:31`
- tab：一组相关任务一个，由 `grouping.js` 判定（同 cwd + 同命令族/意图）
- tab 内：多个 terminal 竖向堆叠（`type: column`）

**不能碰 `spaces[0]`**：`hc-layout` 每 5 分钟跑一次，硬编码操作 `spaces[0]`
并用 `new_tabs` 整体替换它的 tabs。所以自建 space 一律追加到末尾，
写入前校验 `spaces[0].name === 'home'`，不是就放弃写入。

### 终端命名按官方约束修正

官方：`[a-z][a-z0-9_-]{0,31}`，且活终端间唯一。中文会被直接拒，
同名活终端也会被拒（`a live terminal is already named "pnpm-test"`）。

`safeName()` 做 ASCII 化（中文塌空时加时间戳保唯一，避开形似 `t7` 的 id 形状），
`_uniqueName()` 查真实终端列表去重（不用内存 Set，DSH 重启后也对）。

### 轮次判定：时间窗近似，非精确 turn

`ctx.on('session/event')` 订阅 `turn/start` 实测收不到（无报错、回调不来），
所以用「距上次派任务超过 15 分钟算新一轮」近似。要精确得注入
`sessionProjections` 走 `turnBoundaryOf()`，链路较长，暂不处理。
