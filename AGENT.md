# AGENT.md — dsh-spine 架构与能力

给在这个仓库里干活的 agent 看的。**改代码之前先读这一页**，它记录了哪些是刻意的
设计、哪些是踩过的坑、哪些约束不能碰。

用户视角的用法在 `README.md`，这里是实现视角。

---

## 一句话

把 herdr 这类外部执行器变成 DSH 的**肢体**：短命令走 bash（反射），长任务走
herdr（肌肉），跑完自动叫醒。

隐喻贯穿全仓库：

| 说法 | 含义 | 实现 |
|---|---|---|
| 揉面 | 需要我在场判断的同步操作 | `decideMode()` → `sync` |
| 醒面 | 只需时间流逝的异步任务 | `decideMode()` → `detach` + 监视器 |
| 撒手 | 派出去就不等 | `_watch()` |
| 叫醒 | 完成后通知我 | `spine.notify` |
| 本体感 | 我有哪些肢体、各什么状态 | `systemPrompt.section` |

**撒手不等于不管** —— 撒手必须配叫醒，否则「面发过头」。

---

## 文件职责

```
lib/
  index.js       插件入口：apply()、7 个工具、pre-execute 反射、execute 掐断
  spine.js       Spine 类：肢体注册、run/send/read/kill、监视器、通知
  protocol.js    STATUS 常量、LimbError
  guard.js       反射：只认 sleep / timeout 两个字面量
  residue.js     掐断后的磁盘残留检测与释放建议
  layout.js      AppLayout：写 herdr-app 文档，space/tab 分配
  grouping.js    任务分组：同一族命令合进一个 tab
  doctor.js      自检：probe / events / layout / registry / internal
  limbs/
    herdr.js     HerdrLimb：herdr-core JSON-RPC 客户端
    events.js    EventBus + waitForEvent：事件订阅（替代轮询）
```

---

## 扩展点（hook）——这是最关键的一节

插件只挂了 **3 个 DSH 扩展点**，一个都没碰 DSH 自己的文件。

### 1. `tools/pre-execute` — 反射

```js
ctx.on('tools/pre-execute', (exec, next) => { ... })
```

- **模式**：waterfall
- **时机**：工具真正执行**之前**
- **能力**：返回 `{kind:'deny', reason}` 直接拒绝；`return next()` 放行
- **判据**：只能看命令形态（`exec.arguments.command`），看不到耗时

**硬约束，别破坏：**

1. **全同步，不 await**。每次工具调用都经过这里，加任何 IO 都是给所有操作加延迟。
2. **放行必须 `return next()`**。waterfall 里不返回会掐断整条链，其他插件的判断全会失效。

**当前判据只有两条**（`lib/guard.js`）：

```js
sleep N      → 明摆着在等。等 1 秒也是白占一次往返
timeout N x  → 显式写 timeout = 「我预期它久」。那正是该交给 spine 的时机
```

**为什么只剩两条**：早先挂了十几条（pnpm install / cargo build / make /
docker build / git clone / tail -f / watch / vim…），想靠命令名猜耗时。
实践下来两条都不成立 —— `pnpm install` 有缓存 2 秒就完，猜错的代价是模型
被迫多绕一轮。真正的判据是**实际耗时**，那是第二道的事。

**已知副作用**：纯字面量匹配，不理解上下文。commit message 里出现 `sleep` /
`timeout` 字样会把那条 `git commit` 拒掉（用 `git commit -F <文件>` 绕过）。

### 2. `tools/execute` — 8 秒掐断

```js
ctx.on('tools/execute', async (exec, next) => { ... })
```

- **模式**：waterfall，环绕 dispatch
- **能力**：不调 `next()` 就**根本不执行工具**；可以替换 `exec.signal`
- **用途**：只用于这一个场景 —— 给 bash 挂超时定时器

**实现方式**：替换 `exec.signal` 为自己的 `AbortController`，挂 `killAfterMs`
定时器去 abort。`dispatch` 会把它和调用方 signal **融合**
（`fuseToolSignals(callerSignal, wrapperSignal)`），所以不会丢失上游取消。

**为什么不用配置（全部试过，别再试）：**

| 路线 | 结果 |
|---|---|
| `bash-sandbox.timeoutMs = 8000` | ✅ 生效，但只决定「等多久」 |
| `tool-bash.promoteOnTimeout = false` | ❌ 在 `apply()` 时求值进闭包，运行时改不了 |
| 用 patch 改嵌套的 tool-bash | ❌ 顶层是 `disabled:true`；真正跑的是 agent 容器 `config.plugins` 里的条目，而 patch 的 `buildMap` 只递归 `group`（`config` 是数组那种），打不到 |

后果：8 秒到了先注册成 job（`onExpiry:"none"`，**根本不会 kill**），再等，
超时后 promote 成后台 job —— 命令长了腿溜走。

**返回值契约**：返回 `isError: true` 的失败结果。原因见下方「走过的弯路」。

### 3. `systemPrompt.section` — 本体感

```js
ctx.systemPrompt.section({ name: 'spine:limbs', order: ..., text: () => censusCache })
```

- 每次对话自动带上「我有哪些肢体、各什么状态」
- `text` 是函数，同步读缓存 —— 即使缓存空也不抛错，避免拖垮整次提示组装
- 缓存由 15 秒定时器刷新（`unref`，不阻止进程退出）

**不要用 `system-prompt/assemble`** —— 那是错的方式。

---

## 工具（7 个）

| 工具 | 作用 | 安全性 |
|---|---|---|
| `spine_list` | 列出肢体与实体状态 | 只读 |
| `spine_run` | 起执行体，长任务自动撒手 | 起终端 + 登记布局 |
| `spine_send` | 发文本（带回车） | 同步 |
| `spine_read` | 读输出（屏幕 + 历史） | 只读，`isConcurrencySafe` |
| `spine_wait` | 等结束，默认撒手 | 天然 detach |
| `spine_kill` | 终止实体 | 同步 |
| `spine_doctor` | 自检 5 项 | 只读 |

统一用 `guard()` 包装，把 `LimbError` 转成工具可读的错误，不炸会话。

---

## herdr 集成要点

### 两个 socket，别连错

| socket | 是什么 |
|---|---|
| `/run/user/1000/herdr-core/default.sock` | **herdr-core**，JSON-RPC 2.0，手机 App 和 hc 都用它 |
| `~/.config/herdr/herdr.sock` | 只是 TUI，App 看不见 |

### 终端命名

- 约束：`[a-z][a-z0-9_-]{0,31}`，首字符必须字母，不能有点
- 活终端不能重名（`a live terminal is already named "x"`）
- `_uniqueName()` 查**真实列表**（不是内存集合），加 `-2` 这类后缀
- **不复用同名终端** —— 那是上一次的任务，屏幕和状态混在一起没意义

### shell 托管（关键技巧）

```js
argv: ['bash', '-l']              // 先起一个登录 shell
terminal.send({ text: `bash ${script}` })  // 再发命令
```

**不能**用 `argv: ['bash', script]` —— 命令结束终端就 `finished`，App 里变成空面板。
shell 托管后命令跑完终端仍是 `live`，App 持续渲染。

### OSC 7501 状态上报

脚本里发 `OSC('working')` / `OSC('done')` / `OSC('error')`，手机 App 显示进度。

外加一行可见文本 `[spine] 完成 exit=N` —— 必须是可见的，
被清屏覆盖掉的话状态就读不到了。

### 完成检测：事件优先，轮询兜底

- 主路：`events.subscribe` 长连接，事件类型 `created / title / foreground /
  status / turn / finished / removed`
- 实测延迟 ~8ms（3 秒任务 3008ms 收到），比 4 秒轮询粒度好得多
- 兜底：`DEFAULT_POLL_MS = 4000` 轮询，事件断了也不会漏

---

## App 布局（`lib/layout.js`）

手机 App **只渲染 `herdr-app` 文档**。光起终端不够，没登记 App 里就没它的位置。

### 结构

```
herdr-app.spaces[] → tabs[] → root{type:'row'|'column', children[{type:'block', content:{terminal}}]}
```

### 分配原则

用户定的：**一轮对话一个 space，轮内每个任务一个 tab**。

- space 是竖向列表（能放很多），tab 是横向胶囊（一屏约 3 个）
- 所以「多的维度给 space，少的给 tab」

### 近似「一轮」的办法

`ctx.on('session/event')` 的 `turn/start` 在 tools-only 插件里**不会触发**，
所以用时间窗口近似：距上次派任务超过 `ROUND_GAP_MS = 15 分钟` 就新开一个 space。

### 上限

`MAX_SPACES = 12`、`MAX_TABS = 8`、`MAX_PANES = 4`（单 tab 最多窗格）。

### 安全闸

```js
if (first && first.name !== 'home') throw new Error('refusing to write...')
```

`hc-layout` 守护着 `spaces[0]` 必须是 `home`。不检查就写会把用户的工作台搞掉。

### 并发写

读-改-写 + 版本冲突重试（`_update(mutate, {attempts:4})`）。
`doc.set` 的 `version` 是**必填**，不传等于拿 0 去比对，永远冲突。

---

## 通知投递（`spine.notify`）

DSH 的 inbox 有三个语义，**选错会很吵**：

| 方法 | 底层 | 效果 |
|---|---|---|
| `followup` | `send(m,'next-turn',true)` | 开新轮次 + 唤醒 |
| `steer` | `send(m,'next-step',true)` | 插到下一步 + 唤醒 |
| `inject` | `send(m,'next-step',false)` | 插到下一步，**不唤醒** |

当前策略：

- **失败/超时** → `steer`（急事，立刻让我停手看现场）
- **正常完成** → `inject`（面醒好了摆那儿，下次动作时自然看到）

用 `followup` 是错的 —— 等于任务跑完就硬造一条消息开新轮次，又吵又贵。

兼容两版 API：先试 `agent.followup()`，再试 `agent.inbox.followup()`。

---

## 残留释放（`lib/residue.js`）

8 秒掐断解决「进程还在跑」，**没解决「磁盘上留下了什么」**。这是两件事。

### 真实后果

掐断一个 `git clone` 后目标目录留下空壳，重跑同一条命令被
`fatal: destination path 'x' already exists and is not an empty directory.` 挡死。
命令没跑完、重跑又进不去，人就卡在那儿。

### 做法：检测 + 告知，**不自动删**

粗暴删除比残留更危险：

- clone 的目标可能用户本来就有东西
- 用户可能 `cd` 去了别处，或写的是 `~/data`
- 删掉 `.cargo` / `target/` 要重新下几百 MB，比残留更慢

具体：启动前拍一层浅快照（`readdir` 一层），掐断后再拍，比对新增/变化；
命中半成品标记（`.git` / `node_modules` / `target` / `dist` / `.venv` …）
的重点标出，给出可直接执行的 `rm -rf` 路径。

只拍一层是因为：深遍历一个刚 clone 一半的大仓库可能比命令本身还慢。

**已知局限**：命令内部用 `cd` 换目录时，快照拍的是调用点（`exec.arguments.workdir`
或进程 cwd），不是命令实际跑到的目录。不解析 `cd` —— 那是猜（可能是变量、`~`、
管道里）。要精确目录就用 `workdir` 参数。

---

## 走过的弯路（别重走）

### 1. 不要返回 `isError: false` 的伪造 value

早先试过在 `tools/execute` 里直接改投 spine 并返回伪造的成功结果。

**契约**（`dsh-tools/lib/types/pipeline.js` 的 `normalizeDispatchResult`）：

- `isError:false` → 走 `createSuccessResult()` → 被 bash 声明的 `oneOf` schema 卡死
- `isError:true` → 只要求 `{error, content}`，**跳过** schema 校验

所以只能返回 error。而且语义也诚实：这条命令确实没按 bash 的方式执行。

### 2. 不要让界面显示成 `spine_run`

`tool/call` 的 `name` 在调度器 `BatchSettlement.start()` 里用模型发出的
`block.name` 写入，**在模型发起调用那一刻就写死了**。插件能改结果，改不了
这次调用的身份。

想看到真正的 `spine_run` 调用，只有一条路：**deny 让模型自己调**。
那就是现在的设计。

### 3. 不要做静默自动改道

做过一版（`tools/execute` 里直接 `spine.run()`），技术上能用，但：

- 界面上看不到真正的 `spine_run` 调用
- 模型误以为命令正常完成了

用户明确要「不做任何自动机制，只把路指清楚」。现在的做法是掐断后返回
`⛔ 此路不通` + `✅ 唯一出路：spine_run(...)`，参数都拼好，模型零成本重发。

---

## 自检（`spine_doctor`）

5 项检查，全只读：

| check | 查什么 |
|---|---|
| `probe` | herdr-core 可达、版本、延迟 |
| `events` | 能订阅、4 秒内有回执（否则完成通知不会到达） |
| `layout` | `spaces[0]` 是 `home`、结构完好 |
| `registry` | 布局引用是否都指向活终端（空壳检测） |
| `internal` | 监视器、历史记录等内部状态 |

### 已知 bug 模式

`events` 检查曾经先成功又报失败 —— `finish` 之后 socket 关闭触发二次检查。
改 `finish()` 做成幂等。

---

## 测试方式

**改完必须重启 dsh-web**（宿主插件不支持热重载）：

```bash
systemd-run --user --collect --unit=x-$(date +%s) --on-active=3 \
  systemctl --user restart dsh-web
```

用 `systemd-run --on-active` 是因为直接 restart 会杀掉自己这条工具调用。

验证清单：

```bash
# 反射：应该当场拒绝（耗时接近 0）
sleep 5 && echo hi          # → deny，命中 sleep
timeout 3 ls                # → deny，命中 timeout-wrapper

# 掐断：8 秒到，不转后台
while true; do :; done      # → ⛔ 此路不通 + spine_run 用法，无 job

# 残留：先造 target/ 再超时
mkdir -p target && node -e 'while(1);'   # → 列出 target + rm -rf 路径

# 正常命令不受影响
git status                  # → 正常返回
```

**注意**：测试脚本里别写 `sleep`，会被自己拦掉（用 `python3 -c "import time;
time.sleep(N)"` 或 node 的 busy loop）。

---

## 不能碰的红线

1. **不改 DSH 自己的文件**。改 `node_modules` 里任何东西，升级即崩。
   全部走扩展点 + `~/.dsh/cordis.patch.yml` 配置层。
2. **`pre-execute` 保持同步**。加 IO 就是给所有工具调用加延迟。
3. **放行必须 `return next()`**。不返回会掐断 waterfall 整条链。
4. **不自动删用户文件**。残留只报告，清理命令交给模型/用户执行。
5. **不碰 `spaces[0]`**。那是 `hc-layout` 的 `home` 工作台。
6. **`main` / `pi` 这两个终端名不能回收**。`hc-layout` 会秒补，两个定时器打架。

---

## 相关的外部脚本（不在本仓库）

| 脚本 | 作用 |
|---|---|
| `~/.local/bin/hc-layout` | 布局守护：保证 `home` space 有 `main`(shell) + `pi`(agent) |
| `~/.local/bin/hc-gc` | 按时间清理（7 天没活动的终端） |
| `~/.local/bin/hc-prune` | 按内容清理：回收空闲 shell、清布局空壳，每 5 分钟 |

`hc-prune` 判断「空闲」看 `foreground.name` 是不是 shell —— `state == live`
只说明进程活着，停在提示符的 `bash` 就是个空壳，还会占着名字
（`spine_run` 从不复用终端，而活终端不能重名）。
