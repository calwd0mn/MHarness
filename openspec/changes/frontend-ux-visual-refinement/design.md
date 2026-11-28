# Design

## Context

参见 `proposal.md - Why`。当前 `apps/web` 已具备可靠的单会话 `FollowController`（代次隔离、串行帧校验、草稿与正式结算原子交接）、服务端会话目录 `DirectoryController` 以及按 `(sessionId, approvalId, operationId)` 隔离的 `useApprovals` 请求锁，但交互与渲染层存在四类结构性瓶颈：

1. **输入与导航动线割裂**：`<textarea>` 无回车提交与自动增高且保留原生拖拽手柄；「取消任务」与「关闭会话」常驻顶栏；点击「新建会话」无条件提前写库导致孤儿空会话堆积，标题使用随重排跳号的 `会话 N`；侧栏收起仅隐藏列表而未释放 `256px` 列宽。
2. **工具与审批信息过载且层级倒置**：`<Approval>` 嵌套在默认闭合的 `<ToolCard>`（`<details>`）内部，待审批时按钮不可见；展开后直接打印原始协议 JSON 信封；Reasoning 与 `/compact` 命令卡为无样式原生标签。
3. **流式渲染主线程热点与布局抖动**：每个 `assistant-stream` `chunk` 均同步触发全树重渲染、全量 `chunks` 拼接与整篇 `react-markdown` 重解析（$O(N^2)$），且 `MessageStream` 在每次消息更新时销毁重建 `MutationObserver` 与逐子节点 `ResizeObserver`，引发严重强制同步布局与惯性滚动冲突。
4. **跨阶段演进约束**：后续将独立引入后端权威消息队列 `Inbox` 与 AI 会话标题。本变更必须在零后端协议侵入的前提下落地全部前端体验升级，并为 `Inbox` 预先就位受控 `<QueueDock />` 组件。

## Goals / Non-Goals

**Goals:**

- 重构工作区骨架、侧栏真折叠与目录投影，落地空会话侧栏隐藏与纯惰性会话创建、本地渐进会话标题缓存及自然中文化状态反馈。
- 重构 Composer 为自动增高输入区 + IME 安全的 `Enter` 提交 + 右下角无死锁「发送 / 停止」合一圆形纯图标按钮，并提供独立受控的 `<QueueDock />` 组件。
- 将活跃待审批提升为输入框正上方的 `1 / N` 瀑布流停靠面板，并将工具调用、推理块、命令卡统一为 24px 紧凑披露行与 `IN / OUT` 双栏分层卡片。
- 通过首片直通 + 同帧 `rAF` 尾刷帧合并、草稿增量累积、流式块级 Markdown 前缀冻结与单一 `ResizeObserver` 滚动账本消除流式卡顿与滚动抢夺。

**Non-Goals:**

- 修改任何后端 HTTP 路由、SSE 帧格式、SQLite 表结构或会话目录服务端投影逻辑。
- 在前端实现临时的内存假队列自动续发状态机，或在本变更内实现后端权威 `Inbox`（步间 `steer` / 轮间 `queue`）。
- 服务端跨设备同步会话自定义重命名或 AI 自动摘要标题生成。

## Decisions

### 1. 工作区布局、空会话侧栏隐藏与纯惰性会话创建（方案 B）

**选择**：
- 顶栏移除「关闭会话」与「取消任务」按钮；收窄顶栏高度，将真实协议的 `turn/end` `reason.kind`（`completed / aborted / blocked / max-tokens / interrupted / error`）全部映射为自然中文文案。未选中欢迎态或静默空会话下弱化顶栏，但只要存在 `compaction.label`、`compaction.activityLabel`、`selectionClearPending` 或同步状态异常（`syncing / failed`），仍保持状态反馈区可见。侧栏折叠通过切换根网格列定义真正释放主阅读区宽度，并在收起态保留展开入口。
- `useConversation` 保留完整 `directory.entries` 副本用于选择核对与恢复，但侧栏可见列表严格过滤为 `entries.filter((entry) => !entry.blank)`，且前端绝不主动从 `directory.entries` 捡取任何 `blank: true` 会话（仅当启动时共享恢复提示恰好指向仍存在的空会话时按原 ID 恢复选中）。
- **「新建会话」纯前端切态**：
  - 从任意已选非空会话点击「新建会话」时，**不发起 `POST /api/sessions`**，仅调用 `setSelected(null)` 切回未选中欢迎草稿态（将共享提示写为 `{}` 并关闭当前 `/follow` 订阅），同时聚焦输入框；
  - 若当前已处于 `selected === null` 欢迎态，或当前选中的就是刚完成惰性创建但尚未产生首个 Turn 的自有空会话，点击「新建会话」保持当前状态并聚焦输入框。
- **欢迎态首条消息触发惰性创建**：
  - 未选中欢迎态（`selected === null`）输入框保持可编辑，草稿独立存储在欢迎槽位（与已有会话草稿互不覆盖），页面冷启动仍保持零自动写请求；
  - 欢迎态输入 `/compact` 时不创建空会话，直接给出当前无可压缩会话的状态提示；
  - 欢迎态提交非空普通消息时，通过 `creating` 互斥锁防止并发连点，先发起 `POST /api/sessions`：
    1. 若创建请求失败：保留欢迎槽位原草稿并提示 `"创建会话失败，请重试。"`；
    2. 若等待创建响应期间用户已主动切换至其他历史会话（`selectionRevision.current !== revision`）：不抢回选择、不向新建会话静默发送 `/messages`，保留欢迎槽位原草稿；
    3. 若创建成功且仍在本次欢迎态意图下：同步更新 `selectedRef` / `submissionsRef`、调用 `confirmCreation(sessionId, revision)` 登记 `protectedIds` 并选中该 `sessionId`、将该消息挂入 `submissions[sessionId]` 并清空欢迎槽位草稿，随即紧接发起 `POST /api/sessions/:sessionId/messages`。若随后的 `/messages` 网络未知或失败，当前窗口已绑定在该 `sessionId` 下并展示重试占位，用户重试直接走该 `sessionId` 的 `/messages`（复用同一 `requestId`），不会重复创建第二个会话。

**备选与取舍**：
- *备选 1*：预创建空会话并从全局 `directory.entries` 复用 `blank: true` 条目。放弃原因：全局目录跨窗口共享，多窗口同时新建会复用同一 `sessionId` 导致消息串台与 `409` 冲突，且未发消息关页仍残留孤儿空记录。
- *备选 2*：仅复用本标签页自建的空会话。放弃原因：仍会在点击「新建会话」时提前写库产生孤儿记录；纯惰性创建实现更简且彻底实现零孤儿记录与天然多窗口隔离。

### 2. 会话标题本地渐进缓存与目录行呈现

**选择**：
- 新增纯 TypeScript（零 JSX/CSS 依赖，兼容 `node --test`）的会话标题缓存与相对时间模块，使用 `localStorage` 键 `mharness.sessions.titles` 保存 `Record<string, { title: string; source: "inherited-message" | "first-message" | "summary"; updatedAt: number }>`，所有存储读写包裹异常保护。
- 提取规则与优先级（`inherited-message < first-message < summary`）：当本窗口发送首条消息或从同步记录观察到自有真实用户消息（`seq >= inheritedEventCount`）时，压缩空白并按 Unicode 码点截取前 24 个字符以 `source: "first-message"` 写入缓存（可覆盖较低优先级的 `"inherited-message"`，不覆盖未来 `"summary"`）；分支子会话尚无自有用户消息时，仅以较低优先级提取继承前缀首条用户消息展示，确保子会话发出首条自有消息后标题能正常更新。
- 无缓存的冷历史非空会话稳定回退为 `会话 · ${sessionId.slice(0, 6)}`。侧栏行同时渲染基于 `updatedAt` 的紧凑相对时间与 `running === true` 时的动态状态点 `StateDot`。

**备选与取舍**：
- *备选*：扩展 `@mharness/session-sqlite` 的 `SessionListMetadata` 持久化 `title`。放弃原因：避免跨包改动持久化存储表结构，纯前端渐进缓存已覆盖所有新建与已浏览会话并预留演进字段。

### 3. Composer 自动增高、IME 键盘守卫与无死锁合一图标按钮

**选择**：
- `<textarea>` 设置 `resize: none`，在受控值变化与会话切换时动态计算 `scrollHeight` 在单行基线至 `180px` 上限内自适应高度，超出后内部滚动。
- 键盘守卫：`Shift+Enter` 无条件放行原生换行；普通 `Enter` 拦截 `event.nativeEvent.isComposing`、`event.keyCode === 229`、`compositionend` 后 `10ms` 延迟保护窗口及 `event.repeat` 长按重复事件。
- 右下角采用 34×34 圆形纯图标按钮（`--mh-primary` 主色，配备明确 `aria-label`）：
  - **精确无死锁运行态判定（`isTurnRunning`）**：仅当 `selected !== null` 且满足以下任一有界条件时为 `true`：
    1. 当前会话目录项 `currentEntry?.running === true`；
    2. `state.sessionId === selected && state.status === "ready"` 且 `state.records` 中存在尚未被 `turn/end` 闭合的 `turn/start`（断线 `failed` 或跨会话切换期间不误锁死）；
    3. `useCompaction` 显式导出的布尔值 `isCompacting === true`（仅限本地 5 秒 `pending` 等待窗口内，或 `state.status === "ready"` 下存在未闭合的自有手动 `compaction/start`，排除 `"unknown"` 超时态）；
    4. `submission?.status === "accepted" && !confirmedRecord`，且不处于「`state.sessionId === selected && state.status === "ready"` 无活动 Turn 同时 `currentEntry?.running === false`」的重启孤儿态。
  - 当 `isTurnRunning === true`（且未启用队列入队开关）时，主按钮显示**圆角正方形图标**（`aria-label="取消任务"`），点击触发 `POST /cancel`；运行期间输入框保持可编辑，按 `Enter` 不触发提交。
  - 当 `isTurnRunning === false` 时，主按钮显示**右箭头图标**（`aria-label="发送"`），空白草稿、`creating` 在途或 `submission?.status === "sending"` 时禁用。
  - **`409 agent_busy` 内联取消兜底**：当跨窗口竞争或后台维护导致提交收到 `409`（`submission?.status === "busy"`）而本地 `isTurnRunning === false` 时，在忙碌状态提示旁提供内联「取消任务」按钮，确保符合主规范「提示等待或在可取消时取消当前 Turn」。
  - `Composer` 预留可选 `canQueueWhenRunning` 与 `onQueue` Props 供后续后端 `Inbox` 接入。

**备选与取舍**：
- *备选*：不加 `state.status === "ready"` 守卫直接看 `records` 未闭合 `turn/start`。放弃原因：连接重连耗尽进入 `failed` 时保留旧记录会导致输入框永久锁死在停止按钮。

### 4. 先行构建纯受控 `<QueueDock />` 组件

**选择**：
- 独立实现 `QueueDock.tsx` 及样式模块，接收纯受控 Props（`items`、`onEdit`、`onRemove`、`onSendNow`）。
- 空数组不渲染；单条直接展示单行预览与行内操作；多条默认展示带计数的可折叠头，展开后支持内联编辑（`Enter` 保存、`Escape` 取消，带 IME 保护）。通过组件单测与 `fixture.tsx`（`?scenario=queue`）独立验收。

**备选与取舍**：
- *备选*：在 `useConversation` 内手写前端内存假队列自动补发逻辑。放弃原因：与后续后端权威 `Inbox` 机制冲突，会产生废弃胶水代码。

### 5. 底部审批停靠面板（Approval Dock）与多审批瀑布流

**选择**：
- 消息流内的 `<ToolCard>` 移除内嵌 `<Approval>` 表单；新增底部 `<ApprovalDock />` 停靠在消息滚动区下方、`Composer` 正上方。
- 从 `projectTools(state.records)` 与 `useApprovals` 提取当前会话所有活跃待审批项（有 `approval/asked`、无 `decision`、无 `result`、未因 `turn/end` 失效且本地请求未达 `confirmed / closed`），每次展示队首项（总数 `N > 1` 时顶部琥珀色状态条标明 `1 / N`），答复确认或事件关闭后自动切换下一项。
- 当 HTTP 答复先于 SSE 事件确认使该项移出 `ApprovalDock` 时，消息流中的 `<ToolCard>` 行摘要完整承接全部确认分支文案（`allowed-once -> "已允许 · 等待结果"`，`rejected -> "已拒绝"`，`inactive -> "审批已失效"`，`missing -> "审批不存在"`，其余 -> `"审批已结束"`），不丢失冲突或失效说明。
- 保留下方 `Composer` 与正方形取消按钮可达，以及面板容器聚焦时的 `Enter`（单次允许）/ `Escape`（拒绝）快捷键边界。

**备选与取舍**：
- *备选*：用审批面板完全替换输入框。放弃原因：会遮挡右下角唯一的正方形取消按钮。

### 6. 统一 24px 紧凑披露行与工具 `IN / OUT` 分层卡片

**选择**：
- 抽离 `StateDot`（`ongoing / done / warning / error`）与 `DisclosureRow`（24px 单行头部，左侧图标悬停切换展开箭头，运行态带柔和扫光，支持 `prefers-reduced-motion`）。`theme.css` 同时支持系统 `prefers-color-scheme` 与显式 `:root[data-theme="light"|"dark"]` 属性，统一替代 `fixture.tsx` 内联硬编码色值表。
- **工具行（`ToolCard`）**：折叠态展示 `[状态图标] 工具名 · 状态 · 智能参数/错误首行摘要`；展开态主区域为圆角代码底色 `IN / OUT` 双栏限高（`150px`）独立滚动卡片，底部设次级折叠「协议详情」完整保留 `rawArguments`、`validatedArgs`、`version` 与 `result.meta` / 错误码。
- **推理块与共享命令卡**：统一使用 `DisclosureRow`（流式推理单行跟随最新非空思考行，结算后展示首行并可展开全文；命令卡单行展示 `/name · 状态` 并在存在摘要或多行结果时可展开）。

### 7. 全链路流式丝滑度：首片直通 `rAF` 帧合并、块级 Markdown 冻结与滚动账本

**选择**：
- **增量草稿与 Leading + `rAF` Trailing 帧合并**：
  - `FollowController` 在 `Draft` 上增量维护 `text` 与 `reasoning` 字符串（含 `snapshot` 的 `activeAttempt` 恢复初始化），并仅在收到 `tool-call-delta` 时做增量工具标识校验，消除逐分片全量遍历。
  - 在 `useConversation` 的 `onState` 桥接层采用 **Leading + `rAF` Trailing** 策略：当前无挂起帧窗口时，首个纯 `chunk` 状态立即同步调用 `setState`（零首字延迟并兼容微任务级测试断言），同时开启本帧 `requestAnimationFrame` 窗口合并同帧内后续到达的连续 `chunk` 并在帧尾刷出最新状态；一旦收到 `snapshot`、原始 `event`、流 `end`、`agent/error`、`status !== "ready"`、会话切换或组件卸载，立即 `cancelAnimationFrame` 清空暂存并同步提交。
- **安全 GFM 与流式块级前缀冻结**：
  - 安装 `remark-gfm@^4.0.1` 支持表格、任务列表与删除线，移除消息顶部可见角色标题（保留 `<article>` 可访问标签），为代码块补充语言标签与复制反馈顶栏，严格保留 `skipHtml` 与安全链接白名单。
  - 流式阶段（`streaming === true`）按顶层块边界（识别未闭合代码围栏）冻结前序已闭合块并缓存 React 元素，每帧仅重解析末尾活跃块；结算为正式消息后执行完整渲染并保持外层节点 `key` 平滑交接。
- **单一 `ResizeObserver` 滚动账本与运行尾标**：
  - 删除 `MutationObserver`，使用单一持久 `ResizeObserver` 同时观察滚动容器 `.messages` 与内层内容列 `.messagesColumn`。
  - 维护 `{ top, maxTop }` 程序滚动账本：仅当实际滚动位置偏离程序账本且距底超过 `24px` 时将 `following` 置为 `false` 并浮现圆形置底按钮；本窗口在当前会话发出新用户消息时自动置底并恢复 `following = true`。
  - 会话活动 Turn 运行期间在流尾部展示流光状态提示（如 `正在思考…`），运行满 15 秒附加格式化耗时；对历史恢复或测试中的非实时合成小整数时间戳（如 `time: 1, 2...`）回退以本窗口首次观察到该活动 Turn 的本地时间为计时起点，防止异常大跨度耗时。

## Risks / Trade-offs

- **[新增 `.test.tsx` 单测与现有测试运行脚本不匹配]** → 更新 `apps/web/package.json` 的 `test` 脚本使 Vitest 同时覆盖 `.test.jsx` 与 `.test.tsx`，并保持 `src/session/` 纯逻辑模块无 JSX/CSS 导入以兼容 `node --test`。
- **[纯图标按钮与移除顶栏控件冲击既有测试选择器]** → 先落地 Composer 合一按钮与 `aria-label` 测试查询适配，再移除顶栏控件并同步更新全部受影响测试文件与浏览器目录验收脚本，确保每个任务节点测试全绿。
- **[流式块级切分遇到跨块引用链接]** → 流式阶段暂按字面展示，结算事件触发完整解析后自动自愈。

## Migration Plan

纯前端无状态演进，随 `apps/web` 构建产物发布：
1. 既有 `mharness.sessions.current` 选择提示（含启动时已为 `{}` 的零回写行为）与旧键迁移逻辑完全兼容保留；`mharness.sessions.titles` 按浏览与发送过程渐进填充。
2. 回退时仅需还原 `apps/web` 静态资源，不影响任何服务端实例与 SQLite 数据。
