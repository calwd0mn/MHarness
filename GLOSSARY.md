# MHarness 领域术语

会话目录与执行记录共用的术语。

## 会话目录

**会话目录**：
当前后端实例向窗口提供的已提交会话摘要集合。空会话仅在确定性持久化提交后注册并广播，不再存在未提交临时项或创建失败撤回路径。

**会话目录基线**：
窗口建立或恢复会话列表时采用的完整目录快照。它由 `SessionPersistence.list()` 提供的已提交会话清单与独立 `SessionProjectionStore` 中的可用目录检查点组合而成，并合并当前在线会话状态。

**会话目录元数据（`SessionListMetadata`）**：
从一个会话的事件前缀派生的目录信息，记录该前缀是否没有 Turn（`blank`），以及最近的真实用户消息时间（`lastPromptAt`）。

**会话目录元数据检查点**：
保存在独立 `SessionProjectionStore` 中、绑定到指定已提交事件前缀（`eventCount` 与 `inheritedEventCount`）的会话目录元数据快照。投影写入失败仅记录服务端告警，不阻断或回滚权威事件提交；缺失、落后或无效检查点安全降级为 `blank: false` 与 `updatedAt: createdAt`。执行持久化检查点是另一项约定，确认指定事件前缀已提交。

**共享恢复提示**：
同一浏览器和站点上供页面启动或刷新时使用的最近一次已保存会话选择，也可以表示已清空选择。打开中的窗口各自持有当前选择。

## 会话持久化与恢复

**物理已提交前缀**：
已经在持久化存储中完成事务提交的真实会话事件序列（按 `seq` 从 `0` 连续递增）。`handle.read()`、`GET /api/sessions/:sessionId` 及流式诊断导出 `GET /api/sessions/:sessionId/export` 严格反映物理已提交前缀，不包含内存合成的恢复事件。

**提交先于发布（Commit-Before-Publish）**：
已绑定写句柄的在线 `Session` 通过会话级异步串行 `commit()` / `commitBatch()` 写入结构化事件的机制：先在串行边界内完成构建与校验并经底层存储事务原子落盘确认，再安装进内存日志、`surface` 与非阻塞目录投影并同步发布 `session/event`。落盘失败时内存零污染且不发布通知，使在线内存日志、实时 `follow` 原始 `event` 流与物理已提交前缀共享同一权威事实来源。

**终态提交失败自动驱逐**：
当活动 Turn 或独立维护压缩在收尾阶段提交终态事件（`step/end`、`turn/end`、`compaction/end`）本身发生持久化失败时，系统不向内存伪造未落盘终态，也不在未闭合子范围之上误写外层 `turn/end`，而是自动从 `AgentManager` 卸载故障运行对象、释放写句柄并主动结束既有 `follow` 连接，触发客户端重连命中确定性中断配平视图并在存储恢复后按需加载自愈。

**确定性中断配平视图**：
当尚未加载 `ReActAgent` 的会话存在崩溃遗留未闭合范围时，由确定性纯函数在不修改存储的前提下基于物理已提交前缀推导出的闭合事件视图。冷 `follow` 订阅通过按 `(sessionId, revision)` 键控的有界只读缓存提供该视图，其合成的收尾事件与按需加载落盘的写恢复结果逐字节一致。

**写连接退役**：
SQLite 写事务抛出异常后，若显式 `ROLLBACK` 失败或仍无法通过连接状态确认已退出事务，存储层立即关闭并永久废弃该写连接使其退出写路径的机制。退役后的写连接永久 fail-closed 拒绝一切后续写入，避免回滚状态未确认的批次被重复提交，同时独立只读连接仍可读取已提交前缀。

## 前端交互与工作区

**纯惰性会话创建**：
前端点击「新建会话」仅将本窗口切回未选中欢迎态并清除共享恢复提示（不提前调用 `POST /api/sessions`），直至用户提交首条普通消息时才串行创建会话并发送消息；侧栏严格隐藏所有 `blank: true` 空会话，且不跨窗口主动捡取目录中的空条目。

**审批停靠面板（Approval Dock）**：
前端将当前会话全部活跃待审批从消息流工具披露行抽离至输入框正上方的独立停靠区，按 `1 / N` 瀑布流逐张展示待审批详情与单次允许/拒绝操作，同时保持下方输入框与取消按钮始终可达。

**会话待发队列（Session Inbox）**：
以本会话自有 `agent/inbox/spliced` 事件持久化在会话日志中的待执行输入队列，分为待开启下一 Turn 的 `next-turn` 与待当前 Turn 下一 Step 消费的 `next-step`（步间引导）。普通消息仅在原子领取并写入 `user/message` 后进入模型上下文，fork 子会话不继承父队列或回执。

**停驻队列与显式唤醒**：
当活动 Turn 因手动停止、异常/阻断、首次领取回滚、终态提交失败驱逐或写连接退役卸载而结束时，尚未领取的 Inbox 条目保持原位停驻且不因重连、冷恢复或原编号重试自动派发；直到后续新的普通消息成功提交入队时才显式登记唤醒，唤醒后按 FIFO 先领取旧队首。

**队列操作幂等编号（`operationId`）**：
前端在发起单条待发项的 `edit`、`remove` 或 `steer` 前生成的会话内唯一操作标识，用于服务端查重与跨重连重试确认；网络结果未知时复用原 `operationId` 重试，发起不同文本的新编辑时轮换新编号。与普通输入去重使用的 `requestId` 相互独立。

## 模型执行与流式观察

**模型请求尝试（Attempt）**：
一次业务模型请求的执行与结算范围。输入上下文超限后的重试留在同一个 Step 内，每次请求各自结算。

**无损在线紧凑流（`AssistantStreamRecord`）**：
持久化 `assistant/message` / `assistant/attempt` 诊断流与在线重连快照 `activeAttempt.stream` 共用的在线增量压缩记录（`text-chunks`、`reasoning-chunks`、`tool-call-chunks` 与单条 `chunk`，记录绝对毫秒 `time0` 与相邻差值 `dt[]`），经 `@mharness/session/contracts` 的 `expandAssistantStream` 前后端同源无损展开。持久化诊断流可包含因协议错误而未实时发布的非法分片，在线重连基线仅包含经 `StreamProtocolValidator` 校验通过并已透传的全量 `StreamChunk`。

**实时流草稿块生命周期（`Draft.blocks`）**：
前端 `FollowController` 在独立于物理已提交 `records` 的内存暂态 `Draft` 中，按内容块 `index` 维护的不可变块状态（含起止毫秒 `startedAt`/`endedAt`、闭合态 `closed`、正文/推理/工具参数累积、首字时间 `firstTokenAt` 与最新 `usage`），与持久化日志严格分离并共用同一 `StreamChunk` 契约。

## 模型接入与路由

**目录别名（`catalogProvider`）**：
多提供方模型路由配置中用于指定所复用 `pi-ai` 内置目录 Provider 的可选标识（缺省等于路由键名）。它使自定义路由名既能避开 `mock`、`deepseek` 等不可覆盖内置路由冲突或区分多条代理端点，又能直接继承对应内置目录的模型元数据与协议实现。

**跨阶段模型快照冻结**：
`LlmRuntime.prepare()` 调用动态 Adapter 的 `resolveModel(model)` 时一次性捕获不可变模型配置快照，并通过显式委派绑定将其贯通至本次 `PreparedModel.generate()` 与同路由派生 `prepareForSameRoute()`（含 `validateParams`、`includesAssistantReasoning` 与 `generate`），确保运行期间配置变更不影响在途步骤与同路由摘要请求。

## 会话附件与多模态

**双轨附件内容块（`ImageBlock` / `FileBlock`）**：
会话事件日志与协议层显式区分图片引用块与通用文件引用块的数据模型。事件、Inbox 与诊断导出仅保存不透明内容寻址标识 `attachmentId`（`sha256:<hex>`）与轻量元数据，绝不内联原始二进制、base64、宿主机路径或易过期 URL。

**附件暂存凭证（`receiptId`）**：
两阶段流式上传落盘后在服务端内存签发的短期、单次消费且支持跨会话互斥锁定的不透明凭证，可绑定目标 `sessionId` 或在欢迎态签发为 `sessionId: null` 并在首条消息惰性建会话时完成归属绑定。消息提交时在 `requestId` 查重之后锁定、落盘确认后再退休，既防止客户端伪造任意 `attachmentId`，又兼容 ADR 0003 纯惰性会话创建与丢响应幂等重试。

**无条件文件句柄投影（File Handle Projection）**：
请求组装层在调用任何 LLM Adapter 之前无条件将每个 `FileBlock` 投影为确定性 handle 文本（包含 `attachmentId`、文件名、字节数与只读读取指引）的机制。`FileBlock` 永不进入任何 Provider Adapter，由模型经受控只读工具（`read_attachment`）或未来代码沙箱只读挂载按需读取。
