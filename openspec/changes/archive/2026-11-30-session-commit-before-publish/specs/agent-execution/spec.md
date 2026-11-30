# Agent Execution Delta

## ADDED Requirements

### Requirement: 在线会话提交先于发布
已绑定写句柄的 `Session` SHALL 通过会话级异步串行 `commit()` 与 `commitBatch()` 写入事件，禁止绕过存储直接同步追加。每次提交 SHALL 先在串行边界内校验并构建不可变批次，再经写句柄原子落盘；落盘确认后 SHALL 安装进内存日志、更新 surface 与目录投影，并按 `seq` 同步发布 `session/event` 通知。落盘失败 SHALL 直接向调用方抛错，内存日志、序号、surface 与通知保持不变。未绑定写句柄的纯内存会话 SHALL 允许本地追加用于只读配平、分支准备与隔离测试。

#### Scenario: 原子批次落盘成功后安装并发布
- **WHEN** 已绑定写句柄的在线会话调用 `commitBatch()` 提交一批有效连续事件且底层事务提交成功
- **THEN** 批次在数据库中原子落盘后才安装进内存日志、更新 surface 并按 `seq` 同步通知监听器，调用方收到已提交的不可变事件批次

#### Scenario: 底层事务失败回滚后内存零污染
- **WHEN** 已绑定写句柄的在线会话调用 `commit()` 或 `commitBatch()`，底层存储抛出瞬时错误并确认事务回滚
- **THEN** 调用拒绝并抛出存储错误，内存日志、`seq`、surface 与目录投影均保持原状，不发布任何 `session/event` 通知；后续提交可从原 `seq` 正常继续

#### Scenario: 已绑定写句柄后禁止同步追加
- **WHEN** 调用方对已绑定写句柄的在线会话调用同步 `append()` 或 `appendBatch()`
- **THEN** 立即抛出错误拒绝，不修改内存日志或触发持久化

#### Scenario: 句柄与后端存储屏障等待在途提交
- **WHEN** 调用已绑定写句柄的 `flush()` 或后端统一 `persistence.flush()`，且当前存在在途提交
- **THEN** 先等待当前在途提交完成再执行底层存储屏障；后端统一 `flush()` 遇到单个会话失败时继续处理其余会话并以 `AggregateError` 汇总

### Requirement: 终态提交失败的自动驱逐
当活动 Turn 或独立压缩在 `finally` 收尾阶段提交终态事件（`turn/end` 或 `compaction/end`）本身发生持久化失败时，系统 SHALL 不向内存伪造未落盘终态，活动 Turn 发出 `agent/error`（独立维护压缩释放维护占用）后自动停止并从 `AgentManager` 驱逐该运行对象、释放写句柄，使后续请求或冷观察通过确定性中断恢复收口未闭合范围。

#### Scenario: Turn 终态写入失败后自动卸载并自愈
- **WHEN** 某 Turn 准备提交 `turn/end` 时底层存储故障导致提交失败
- **THEN** 内存不追加未落盘 `turn/end`，系统发出 `agent/error` 并自动从 `AgentManager` 卸载该运行对象及释放写句柄；存储恢复后下次请求按需加载并执行确定性中断恢复，将遗留 Turn 结算为 `interrupted`

#### Scenario: 独立压缩终态写入失败后自动卸载
- **WHEN** 独立维护压缩在收尾提交 `compaction/end` 时底层存储故障导致提交失败
- **THEN** 内存不追加未落盘 `compaction/end`，运行对象释放维护占用并从 `AgentManager` 卸载及释放写句柄，后续加载走确定性中断恢复收口未闭合压缩

## MODIFIED Requirements

### Requirement: 通知与持久化分离
已绑定写句柄的在线会话 SHALL 在事件经持久化提交确认并安装进内存后，向已注册监听器发布同步通知，不依赖监听器返回值决定业务流程。监听器 SHALL 可解除，单个监听器失败 SHALL 被报告且不撤销已提交事件或阻断其他监听器。未绑定写句柄的纯内存会话仅在本地接受事件后发布通知。

#### Scenario: 一个监听器抛出错误
- **WHEN** 已提交事件的一个监听器抛出错误
- **THEN** 其余本次已选定监听器仍收到通知，错误可被观察，已提交日志与内存状态不回滚

#### Scenario: 解除监听
- **WHEN** 模块解除注册后系统提交后续事件
- **THEN** 已解除的监听器不再接收后续通知

### Requirement: 会话存储访问
系统 SHALL 提供会话创建、打开及元数据查询。`SessionHandle.read()` SHALL 读取同一次截点的已提交事件数组，且读取 SHALL 不触发额外提交。在线会话的内存前缀与已提交前缀保持一致；HTTP 持久历史、未加载会话的 fork 和恢复核对 SHALL 使用 `handle.read()`，实时 follow 和已加载会话的 fork SHALL 使用在线内存 Session。只读句柄不得修改日志。关闭 SHALL 幂等，写句柄关闭时 SHALL 拒绝新提交并等待在途提交完成，失败时也 SHALL 释放写入所有权并报告错误。

#### Scenario: 创建空会话后确认持久化
- **WHEN** 新建空会话完成持久化确认
- **THEN** 其他进程能查询并打开该空会话，其历史为空

#### Scenario: 区分已接受和已提交的前缀
- **WHEN** 在线会话已完成 `seq` 为 0 至 9 的提交，随后 `seq=10` 与 `seq=11` 的批次在落盘前发生失败回滚
- **THEN** `handle.read()` 与在线 Session 快照均只返回已提交的 `0..9`，不暴露未提交尾部；成功提交新批次后两者同步返回 `0..11`

#### Scenario: 批次写入失败
- **WHEN** 连续批次在提交前发生错误
- **THEN** 数据库与内存均不暴露半个批次，不推进游标，后续重试不产生序号缺口或重复事件

#### Scenario: 只读访问与关闭
- **WHEN** 调用方尝试通过只读句柄追加事件，或通过已关闭句柄执行操作
- **THEN** 只读句柄的写操作和已关闭句柄的读写操作被拒绝。重复 `close()` 幂等，写句柄关闭前等待在途提交结束并释放所有权

### Requirement: SQLite 写事务异常的回滚确认与写连接退役
SQLite 写路径发生事务异常时 SHALL 先依据连接事务状态（`isTransaction`）确认原事务已完整回滚：异常后事务仍活动时执行显式 `ROLLBACK` 并验证退出事务；异常后连接已不在事务中则按 SQLite 自动回滚确认，不重复执行 `ROLLBACK`。确认回滚后失败批次不进入内存且不滞留写队列，写连接保持可用，允许后续提交从原序号继续。若显式 `ROLLBACK` 失败或仍无法确认事务结束，存储层 SHALL 立即关闭并永久退役该写连接退出写路径，禁止后续写入。

#### Scenario: COMMIT 异常后事务仍活动
- **WHEN** 写事务在语句执行或 `COMMIT` 时抛出异常，且连接仍处于活动事务状态（`isTransaction === true`）
- **THEN** 存储层立即执行显式 `ROLLBACK`；确认事务结束后（`isTransaction === false`）保留写连接可用，失败批次不进入内存，允许后续请求从原序号继续提交

#### Scenario: 异常发生时 SQLite 已自动回滚
- **WHEN** 写事务在语句执行或 `COMMIT` 时因 `SQLITE_FULL`、`SQLITE_IOERR` 等错误抛出异常，且 SQLite 已自动回滚使连接不在事务中（`isTransaction === false`）
- **THEN** 存储层识别事务已自动回滚，不再重复执行 `ROLLBACK`，写连接保持可用，失败批次不进入内存，允许后续请求从原序号继续提交

#### Scenario: 显式回滚无法确认时写连接退出写路径
- **WHEN** 写事务异常后连接仍处于活动事务状态，且显式 `ROLLBACK` 抛出异常或执行后仍无法确认事务结束（`isTransaction` 仍为 `true`）
- **THEN** 存储层立即关闭并永久退役该写连接使其退出写路径，后续任何写入尝试均以写连接已退役错误直接拒绝；独立只读连接仍可读取已提交前缀

### Requirement: 稳定前缀分支
fork SHALL 接收 `{ sessionId, atSeq? }`。父会话已加载时用在线内存快照（即已提交前缀），否则读存储已提交前缀。锚点在 Turn 内选其 `turn/end`，轮间归到上一轮。缺省或超过已观察末尾时选最近闭合 Turn。候选尾部延伸至下一 `turn/start` 前。遇到未闭合 Turn、Step 或独立压缩 SHALL 回退到最近稳定前缀。缺少 `command/done` 不影响截点。无稳定闭合 Turn 或锚点位于未闭合 Turn 时 SHALL 返回 `session/fork-unavailable`。

`cut` SHALL 为排他的结束位置和 `inheritedEventCount`。子会话 SHALL 保留原事件的序号及标识，header 保存 `parentSession` 和 `isSeeded: true`。本次 fork 的 `session/end-seed { inherited: true }` SHALL 位于 `seq=cut`。嵌套分支按当前会话的继承数划界。

#### Scenario: 父会话的结算尚未落盘
- **WHEN** 父在线日志的 `seq=7` 的 `turn/end` 尚未完成落盘提交（处于在途或失败回滚），此时发起 fork
- **THEN** 父在线日志仅包含已提交前缀 `0..6`，不将未落盘的 `seq=7` 纳入分支截点；待 `seq=7` 提交落盘后再发起 fork，子会话独立继承 `0..7`、结束标记 `seq=8` 和谱系

#### Scenario: 独立压缩后分支
- **WHEN** 稳定候选前缀包含独立压缩已提交的 `compaction/end`，且该压缩没有命令关联或关联命令尚无 `command/done`
- **THEN** 子会话保留压缩终态。成功时一并继承摘要、checkpoint 和替换后的模型视图。重开后结果一致，子会话不补写父命令的终态

#### Scenario: 锚点落在未结束的 Turn 内
- **WHEN** `atSeq` 指向正在执行且没有 `turn/end` 的 Turn
- **THEN** 返回 `session/fork-unavailable`，没有可见的半成品子会话

#### Scenario: 两轮之间的锚点与未结束的压缩
- **WHEN** Turn 1 在 `seq=5` 结束，两轮间的独立压缩从 `seq=6` 开始，`atSeq=7` 指向压缩期间的事件
- **THEN** 若压缩在 `seq=9` 完成，则复制 `0..9`，后续 Turn 是否完成不影响锚点归属。若压缩尚未结束，则复制 `0..5`

#### Scenario: 两轮之间的命令只有运行记录
- **WHEN** Turn 结束后的候选前缀包含 C1 的 `command/run`，没有对应终态或未闭合压缩，且包含 C2 的完整命令记录
- **THEN** 子会话继承 C1 的 run 和 C2 的完整记录，保留原事件序号和标识

#### Scenario: busy 命令的运行记录和终态跨 Turn
- **WHEN** 候选前缀包含 T1 内的 busy 命令 `command/run`，其 `command/done` 位于候选边界之后
- **THEN** 子会话继承完整的 T1 和该 `command/run`，不延伸到下一 Turn。父会话之后写入的终态不改变这份子会话历史

### Requirement: 会话创建与单个活动 Turn
系统 SHALL 在创建会话时仅保存会话元数据，不调用模型。同一会话最多有一个活动 Turn，等待审批的 Turn 也计入。

受理 prompt SHALL 通过单次原子批次提交 `turn/start` 和 `user/message`，首个 `step/start` SHALL 由驱动在 pre-step 完成后提交。`turn/start.data` 为 `{ turn }`，Step 边界为 `{ turn, step }`。真实用户消息 SHALL 在 `data` 保存同一 `turn`、`requestId`、稳定 UUID、`role: "user"`、`source.kind: "user"` 及校验后的文本块，事件外层使用 `surfaceOp: "append"`。`turn/end.data` SHALL 为 `{ turn, reason }`，以 `reason.kind` 表达结算。

#### Scenario: 创建空会话
- **WHEN** 用户创建会话
- **THEN** 返回会话标识，历史为空，未发起模型请求

#### Scenario: 并发提交消息
- **WHEN** 同一会话已有活动 Turn（含首个原子提交在途期间）时使用尚未接受的 `requestId` 提交消息
- **THEN** 系统拒绝新提交，不将其保存为已接受的用户消息，也不启动第二个 Turn

#### Scenario: 等待审批或取消尚未结算
- **WHEN** 会话正在等待审批或当前 Turn 的取消尚未完成结算，用户使用尚未接受的 `requestId` 提交新消息
- **THEN** 返回 `409 { code: "agent_busy" }`，不接受新消息或占用该编号

### Requirement: 独立压缩的执行占用
Agent 运行状态 SHALL 为 `idle`、`running` 或 `maintenance`。`running` 表示活动 Turn 占用，包含 Turn 内压缩、审批等待及取消收尾。独立压缩 SHALL 在串行区内确认会话可接收任务，并在异步工作开始前从 `idle` 切换到 `maintenance`。新 Turn 与独立压缩 SHALL 共用准入检查，不再维护独立于运行占用的永久存储封锁标志；持久化失败由每次原子提交直接 fail-closed 拦截。生成摘要期间释放 Session 提交串行区，Agent 继续保持占用。

#### Scenario: 独立压缩与新 Turn 竞争
- **WHEN** 独立压缩先取得空闲会话的执行权，随后收到使用新 `requestId` 的消息或另一项独立压缩
- **THEN** 后到的任务不进入执行。新编号消息返回 `409 { code: "agent_busy" }`，不接受或排队。HTTP 历史与 follow 读取一致的已提交前缀

#### Scenario: 独立压缩期间重发已受理消息
- **WHEN** 独立压缩正在执行，客户端重发已受理的 `requestId`
- **THEN** 返回 `{ accepted: true }`，不重新调度

### Requirement: Step 配置快照与非持久化 pre-step
系统 SHALL 在每个 Step 开始前固定本步实际路由、system、tools 和生效生成参数，等待可取消的 pre-step 运行 hook 完成后才提交 `step/start`。pre-step SHALL 不作为持久化事件，不以同步事件通知代替等待。本 Step 的业务请求及同 Step 超限重试 SHALL 使用同一配置快照，消息 SHALL 从更新后的 surface 重新派生；中途配置变化 SHALL 在下一 Step 生效。

#### Scenario: 首次受理后等待 pre-step
- **WHEN** 新用户消息已原子提交而 pre-step 仍在等待摘要
- **THEN** 已提交日志与在线 Session 均已包含 `turn/start` 和用户消息，受理可返回，首个 `step/start` 尚未提交，也没有 pre-step 持久事件；新编号仍被拒绝

#### Scenario: Step 打开前取消或失败
- **WHEN** 当前 Turn 在 pre-step 期间取消，或后续无法打开本 Step
- **THEN** 系统只结算实际打开的执行范围，不补造本 Step 的开始或结束，业务模型不在取消后启动

#### Scenario: 压缩期间切换模型
- **WHEN** Step 在路由 A 固定配置后开始压缩，期间配置切换到路由 B
- **THEN** 当前预算、摘要路由及本 Step 的业务请求仍使用 A；压缩后的消息重新派生，B 从下一 Step 生效

### Requirement: 共享命令生命周期事件
执行器识别命令后 SHALL 生成 `commandId`，记录 log-only `command/run` 和 `command/done`，沿用 `type`、Session 分配的 `seq` 和 Unix 毫秒 `time`。`run.data` 含 `commandId`、无斜杠的 `name`、可选 `args` 和 `source: { kind: "user" }`。`args` 保留分隔空白，`recordInput: false` 时 SHALL 省略。

`done.data` SHALL 包含相同 `commandId`、`kind: "success" | "error"`、可选 `text` 和仅成功可选的 `sourceEventSeq`。该引用属于同一命令且满足 `run.seq < sourceEventSeq < done.seq`，压缩成功时指向 `compaction/summary`。不同命令允许交错。同一 Session 日志（含继承前缀）的 ID SHALL 只有一个 `run`、至多一个 `done`。识别前的拒绝不生成记录。

#### Scenario: 无范围命令成功结算
- **WHEN** 识别 `/compact` 且确认没有安全可压缩范围
- **THEN** 提交同一命令的 `run` 和 `done`，后者为 `success` 和 `No compactable history yet.`；不记录摘要引用，也不调用摘要模型

#### Scenario: 重复命令 ID 或无效摘要引用
- **WHEN** 追加、批量提交或重放包含重复 `command/run`，或成功 done 引用发生在对应 run 之前、位于 done 及之后或属于其他命令的摘要
- **THEN** 拒绝该不合法记录或批次，不合并两次命令，不让无效关联进入会话卡片

#### Scenario: 忙碌命令在共享日志结算
- **WHEN** 命令执行器识别 `/compact` 后发现会话有活动任务，且存储可写入
- **THEN** 将同一命令的 `run` 和带 busy 文本的 `done(error)` 作为一个连续批次经 `commitBatch()` 原子落盘确认，向发起请求返回 `409` 及 `{ commandId, result: { kind: "error", text } }`。原活动继续，后到压缩不排队、不执行

#### Scenario: 异常结算事件追加失败
- **WHEN** 已识别命令的处理器抛错或取消，且提交错误 `command/done` 失败
- **THEN** 保留并向上传递原错误，不将提交错误替换为原错误，不声称错误终态已经持久化；不保证该异常调用留下已落盘 `done`

#### Scenario: 原活动接纳或排空事件批次时收到 busy 命令
- **WHEN** 原活动正在提交事件批次，另一个已识别命令发现 busy
- **THEN** 协调拒绝记录在活动退出交接后经同一会话串行提交队列原子落盘，不重新判断并执行后到压缩，不破坏原活动及其原子批次；落盘失败时不伪称记录已持久化

#### Scenario: 活动任务在 busy 记录写入期间准备继续追加
- **WHEN** busy 记录正在经会话串行队列提交，后续活动准备提交下一条事件或完整批次
- **THEN** 两方按同会话异步串行提交队列顺序协调，不发生序号或写入竞争；正常提交时两条 busy 记录连续可见，落盘失败则不进入内存且直接向对应调用方报错

### Requirement: 压缩摘要与替换的原子提交
成功批次 SHALL 按 `compaction/summary`、替换 `user/message`、成功的 `compaction/end` 顺序整体校验，并通过 `commitBatch()` 在一次底层存储事务中原子提交。摘要事件 SHALL 保存 `compactionId`、`summary`、`shadowedRange: { start, end }`、按 surface 排列的 `shadowedSeqs`、摘要模型 `route` 及可用的 `usage`。摘要事件只记录事实。

只有替换消息改变 surface。整批落盘确认后 SHALL 立即安装进内存日志、更新内存 surface、推进一次替换代数并按 `seq` 发布事件；落盘失败时内存 surface 与日志均不变化。

#### Scenario: 成功批次先在内存接受
- **WHEN** 摘要生成成功且整批校验通过，正在等待 `commitBatch()` 的底层事务提交
- **THEN** 事务提交完成前不提前修改内存 surface 或向 follow 发布事件；若事务失败回滚则数据库与内存均保持原状

#### Scenario: 成功批次落盘
- **WHEN** `commitBatch()` 完成底层事务提交确认
- **THEN** 持久历史与在线 Session 同时包含摘要、替换和成功终态，替换后的 surface 立即生效并按 `seq` 交付 follow，各路径只提交一次。重放只从替换消息派生摘要节点，原始事件保留

### Requirement: 摘要结算与单轨检查点确认
`compaction/end` SHALL 保存 `compactionId`、与开始一致的 `turn`、`status`（`succeeded`、`failed`、`cancelled` 或 `interrupted`）及非成功时的 `reason`，同一会话每个 `compactionId` 至多接受一条终态。压缩开始、成功替换批次及失败/取消终态均 SHALL 经会话单轨异步串行提交先落盘再发布；提交失败直接向调用方抛错以阻止下游模型调用和 HTTP 成功响应，内存不残留未落盘记录。

#### Scenario: 开始记录的检查点失败
- **WHEN** 提交 `compaction/start` 时底层事务回滚报错
- **THEN** `compaction/start` 未进入内存或数据库，直接向上抛出存储错误，摘要 Adapter 调用次数为 0，不产生孤立未闭合压缩

#### Scenario: 摘要失败或成功批次接受前取消
- **WHEN** 生成或校验失败，或取消在成功批次提交前生效
- **THEN** 以原 ID 和 turn 提交对应失败或取消终态。此次摘要无替换，先前已提交的修剪或摘要保留。独立维护完成结算后释放占用，Turn 内由驱动继续或结算

#### Scenario: 已接受的成功批次事务回滚
- **WHEN** 提交成功压缩批次时底层 SQLite 事务失败并确认完整回滚
- **THEN** 数据库与内存均不出现部分或完整成功效果，不更新 surface 或发布事件，不调用依赖替换的模型，不返回 HTTP 压缩成功；若后续失败/取消终态提交也失败，则按终态提交失败规则自动卸载运行对象

### Requirement: live Session 受理 prompt
Session 命令入口 SHALL 明确各命令是否需要激活 Agent。`prompt` SHALL 在完成必要的恢复校验并取得写入权后，受理空闲 Agent 的输入，通过单次原子批次提交 `turn/start` 和 `user/message`。该原子批次落盘确认且执行循环接管后，接口 SHALL 返回 `202 { accepted: true }`，不等待 pre-step 或 Step 开始。提交失败时 SHALL 返回错误，不进入内存、不启动 Turn、不占用该请求编号。

#### Scenario: 内存已受理但尚未调用模型
- **WHEN** `turn/start` 与 `user/message` 原子提交落盘确认，执行循环已接管而首次模型请求尚未开始
- **THEN** 接口立即确认受理，连接断开不取消该 Turn；若后续 `step/start` 或 `request/header` 提交失败，Provider 调用次数为 0

#### Scenario: 受理前加载或取得写入权失败
- **WHEN** 新请求尚未落盘，Agent 加载、恢复校验、写入权取得或 `[turn/start, user/message]` 原子提交失败
- **THEN** 返回受理错误，不登记请求编号，内存和数据库均不产生用户消息或新 Turn，Provider 调用次数为 0

### Requirement: 重发已受理的 prompt
系统 SHALL 在同一 Session 的串行区内先按 `requestId` 查重（含检查正在落盘的同编号在途受理），再检查 Agent 是否空闲并受理新编号。命中已落盘记录时 SHALL 返回 `202 { accepted: true }`，保留首次受理的内容；命中同编号在途提交时 SHALL 共享该次提交结果（成功同返 `202 { accepted: true }`，失败同拒绝且不占用编号）。去重 SHALL 基于会话自身已提交的用户消息，重启时从已提交前缀重建。fork 继承消息 SHALL 不占用子会话的提交编号。

#### Scenario: 并发重发同编号
- **WHEN** 同一会话并发收到相同编号的请求，首个请求正在落盘或已完成受理，其他请求的内容可相同或不同
- **THEN** 并发请求共享首个受理结果，成功时均确认原受理，只提交一份消息和一个 Turn，只调度一次；若首个提交落盘失败，则两者均失败且该编号未被占用

#### Scenario: 重试时 Agent 正忙
- **WHEN** 客户端因响应丢失重发原编号，Agent 当前处于非 idle 状态
- **THEN** 命中原编号后返回受理成功。若提交的是新编号，则返回 `agent_busy` 且该编号仍可重试

#### Scenario: 重启后重发
- **WHEN** 进程重启，客户端重发原编号
- **THEN** 若该编号可从已提交日志恢复，则确认原受理。否则按新编号的受理规则处理

### Requirement: 持久化检查点失败的 Turn 结算
执行期间任意结构化事件提交失败并传播到 Agent 时，Agent SHALL 将其归一为安全错误，发出 `agent/error`，并在 Turn 的 `finally` 尝试提交失败的 `turn/end`。失败记录 SHALL 保存 `reason: { kind: "error", error: { code, message } }`，无稳定分类时使用 `UNKNOWN`。若提交 `turn/end` 本身也失败，系统 SHALL 按终态提交失败规则自动驱逐该运行对象。

#### Scenario: 首次模型请求前检查点失败
- **WHEN** 首次模型请求前提交 `step/start` 或 `request/header` 失败并回滚
- **THEN** Agent 阻止模型请求（Provider 调用次数为 0），发出 `agent/error` 并尝试提交失败 `turn/end`；若 `turn/end` 也提交失败则不伪造未落盘终态，自动卸载运行对象

## REMOVED Requirements

### Requirement: 显式持久化检查点
**Reason**: 在线会话写入切换为 Commit-Before-Publish 后，每次 `commit()` / `commitBatch()` 成功即确认整批已落盘，不再存在先内存接受再调用 `session.flush()` 检查点的分离路径。
**Migration**: 所有原依赖 `session.append()` + `session.flush()` 的调用方改为直接 `await session.commit()` 或 `await session.commitBatch()`。

### Requirement: 会话写入缓冲与排空
**Reason**: 移除 200ms 固定窗口写缓冲（`SessionWriter`）及队首失败滞留重放，消除结构化事件的内存与数据库双轨真相。
**Migration**: 写句柄绑定改为向 `Session` 绑定 Commit-Before-Publish 提交器与非阻塞目录投影回调；显式存储屏障使用 `SessionHandle.flush()` 或 `SessionPersistence.flush()`。

### Requirement: 工具修剪的暂存隔离
**Reason**: 工具结果修剪已全面通过单轨 `commitBatch()` 原子落盘后再安装进内存 surface，旧的暂存隔离与在线对账机制不再存在。
**Migration**: 使用 `Session.commitBatch()` 直接原子提交 `compaction/prune` 与替换 `tool/result`。
