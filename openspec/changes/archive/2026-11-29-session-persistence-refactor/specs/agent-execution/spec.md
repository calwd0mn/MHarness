# Spec Delta

## ADDED Requirements

### Requirement: 持久化与目录投影契约测试套件
Session 核心包 SHALL 保持零数据库驱动依赖，独立定义异步 `SessionPersistence` 与通用 `SessionProjectionStore` 契约，并导出后端无关的契约测试套件，供内存实现、SQLite 子包及后续关系型数据库实现共用验收。SQLite 实现 SHALL 位于独立子包，启用 WAL 模式，并在检测到不兼容的旧版库结构时立即报错拒绝启动，不执行隐式多版本迁移。

#### Scenario: 核心包不依赖具体数据库驱动
- **WHEN** 消费方仅依赖 Session 核心包的契约、服务端领域模型或契约测试套件进行构建与类型检查
- **THEN** 依赖链不包含 `node:sqlite` 或第三方数据库驱动，任意符合契约的后端均可注入运行同一套契约测试

#### Scenario: 打开旧版不兼容 SQLite 数据库文件
- **WHEN** SQLite 持久化子包打开一个已有表结构或 `user_version` 与当前 WAL Schema 不兼容的数据库文件
- **THEN** 初始化立即抛出明确的不兼容错误并拒绝启动，不静默篡改或半迁移原有数据

### Requirement: 按需加载时的确定性中断恢复
服务启动 SHALL 不全量扫描或写打开历史会话。系统 SHALL 在按会话取得写入权加载运行对象时，检测持久前缀中未闭合的自有压缩、自有命令、工具调用、Step 与 Turn，并在开放新任务准入前通过一次写句柄 `append()` 原子补齐中断收尾事件。离线恢复函数 SHALL 完全确定性：收尾事件的 `time` 复用持久前缀最后一条事件的 `time`，合成错误工具结果的 `message.id` 按 `interrupted-tool-result-${callId}-${seq}` 派生，不使用当前时钟或随机 UUID。

#### Scenario: 服务启动不扫描历史会话日志
- **WHEN** 数据库中已保存大量历史会话（含未闭合崩溃会话），后端实例启动并进入就绪状态
- **THEN** 启动过程不为恢复而遍历打开各会话写句柄或读取事件正文，未闭合会话在被按需加载取得写入权时才落盘修复

#### Scenario: 恢复未闭合压缩
- **WHEN** 系统取得会话写入所有权并读取已提交日志后，发现自有 `compaction/start` 没有对应终态
- **THEN** 按原 `compactionId` 写入 `compaction/end`，记录 `interrupted / process_interrupted`，再依次关闭实际打开的 Step 和 Turn。没有活动 Step 时不补造 Step。确认修复提交后重建 surface 和运行状态，再开放新任务

#### Scenario: pre-step 中断且下一 Step 尚未打开
- **WHEN** 已提交 Turn 和用户消息，或前一 Step 已关闭，pre-step 摘要开始后进程退出而下一 `step/start` 尚未追加
- **THEN** 先结算未闭合摘要，再只关闭实际打开的 Turn；不补造下一 Step。已有修剪及前一次成功摘要保持原样，恢复不请求模型

#### Scenario: 重启读到完整的成功压缩
- **WHEN** 成功批次在进程退出前已提交，或对已修复会话再次执行恢复
- **THEN** 采用原终态及其持久日志，避免再次追加结束事件或调用摘要模型

#### Scenario: 恢复遇到关联摘要批次不完整或有冲突
- **WHEN** 自有压缩在已提交前缀中出现关联摘要、checkpoint 或成功 end，三者无法形成完整的成功批次
- **THEN** 报告前缀完整性故障并拒绝加载该会话。既有不关联命令的孤立旧终态仍可回放，不能作为命令成功证据

#### Scenario: 已提交压缩但命令终态缺失
- **WHEN** 本会话自有手动命令的压缩成功批次已提交，但 `command/done` 尚未提交
- **THEN** 恢复采用已提交的成功压缩事实结算对应命令并引用摘要；不再次压缩或覆盖已有终态，修复提交失败时不发布恢复成功的运行对象

#### Scenario: 已提交压缩失败或取消但命令终态缺失
- **WHEN** 按需加载恢复确认本会话自有命令的 `compaction/end` 已持久化为 `failed` 或 `cancelled`，但该命令尚无 `command/done`
- **THEN** 保留原压缩终态，按已知失败或取消补写一次 `command/done(kind: "error")`，结果文本表达对应结局，且不带成功事件引用。不重复执行压缩

#### Scenario: 命令尚无已提交结局
- **WHEN** 本会话自有的 `command/run` 已提交但没有 `command/done`，且没有已提交的关联压缩结局
- **THEN** 不推断命令成功或重新执行；按进程中断事实补写错误终态，重复恢复不重复结算

#### Scenario: 子会话恢复遇到继承的命令运行记录
- **WHEN** 恢复在继承前缀（`run.seq < inheritedEventCount`）看到缺少 `command/done` 的命令
- **THEN** 原样保留继承记录。子会话不补写父命令终态、不重新执行命令，也不将其视为自身的活动任务

#### Scenario: 重启时存在遗留工具调用
- **WHEN** 按需加载发现未结算的 Turn 及已发出但未确认结果的工具
- **THEN** Turn 标记为中断，为缺少结果的已声明调用补齐确定性工具失败记录，不重新执行

#### Scenario: 工具请求已保存但尚未开始
- **WHEN** 取得写入权后，发现未闭合 Turn 中的 assistant 工具调用无结果且没有进入调度的调用记录
- **THEN** 按原调用标识保存 `isError: true` 的工具结果，`message.id` 为 `interrupted-tool-result-${callId}-${seq}`，`time` 等于前缀末尾事件时间，`error.code` 为 `TOOL_NOT_STARTED`，模型内容说明进程中断且工具尚未派发，关闭遗留 Step 和 Turn，不执行工具

#### Scenario: 调度调用已保存但工具正文可能尚未执行
- **WHEN** 发现进入调度的调用记录而无结果，即使可能仍在等待审批，无法确认最终结局
- **THEN** 保存 `isError: true` 的确定性工具结果，`error.code` 为 `TOOL_OUTCOME_UNKNOWN`。模型内容说明进程中断及结果未确认，已有调度记录不足以断定是否执行。若尚未生成操作则省略 `operationId`

#### Scenario: 重启时只保存了 Turn 或 Step 的开始
- **WHEN** 已提交前缀止于 `turn/start` 或 `step/start`，用户消息尚未落盘
- **THEN** 只关闭已经打开的范围，若 Step 已打开则先关闭 Step。Turn 结算为中断，不补写用户消息或登记其请求编号

#### Scenario: 恢复未决审批
- **WHEN** 持久日志有未闭合 Turn 及没有对应决定的 `approval/asked`
- **THEN** 恢复补齐对应工具结果并关闭实际打开的执行范围，保留 `approval/asked`。对应工具结果或 Turn 终态关闭待审批状态，迟到答复返回 `409 { code: "approval_not_active" }`

#### Scenario: 重复恢复与已有结果
- **WHEN** 再次加载已修复会话，或遗留 Turn 的部分工具已有结果
- **THEN** 已有结果保持原样，不重复追加修复；修复批次持久化失败时不发布恢复成功的会话

### Requirement: 会话逻辑日志 JSONL 无损导入导出
Session 核心包 SHALL 提供与存储后端无关的 JSONL 逻辑日志导出与导入能力。第 1 行 SHALL 为 `{ type: "session/header", version: 1, header, inheritedEventCount }`，后续每行按 `seq` 从 0 连续递增输出一条原始 `SessionEvent` JSON，并以换行符结尾。导入 SHALL 执行完整的会话头、继承边界、序号连续性及 surface 重放校验，保证与导出结果无损往返。

#### Scenario: 包含分支继承与压缩修剪的会话无损往返
- **WHEN** 将一个包含分支继承前缀、工具结果修剪与摘要替换的已提交会话导出为 JSONL，再导入到新的持久化后端实例
- **THEN** 导入后的会话头、`inheritedEventCount`、全部事件载荷及派生的模型 `surface` 与原会话完全一致

#### Scenario: 导入损坏或序号不连续的 JSONL
- **WHEN** 导入的 JSONL 缺少首行头信息、版本不支持、JSON 畸形、事件 `seq` 跳号或违反 surface 替换规则
- **THEN** 导入报错拒绝，目标持久化后端不留下半提交的可见会话

### Requirement: 会话逻辑日志流式诊断导出接口
服务端 SHALL 提供只读的 `GET /api/sessions/:sessionId/export` 接口，按规范 JSONL 格式分批流式输出指定会话当前的物理已提交前缀，并在批次间让出事件循环。响应头 SHALL 包含 `Content-Type: application/x-ndjson; charset=utf-8`、`Content-Disposition: attachment; filename="session-<sessionId>.jsonl"` 与 `Cache-Control: no-store`。导出 SHALL 不修改数据库、不加载 Agent，也不抹除事件字段。

#### Scenario: 流式下载已存在会话的诊断日志
- **WHEN** 客户端请求有效会话的 `GET /api/sessions/:sessionId/export`
- **THEN** 返回 `200` 及上述响应头，响应体首行为 `session/header`，随后按序包含该会话当前已提交的全部原始事件，可直接用于 JSONL 导入重放

#### Scenario: 导出参数非法或会话不存在
- **WHEN** 请求路径中的 `sessionId` 格式非法，或指定会话尚未提交至存储
- **THEN** 参数非法返回 `400`，会话不存在返回 `404`，均不返回部分 JSONL 内容

### Requirement: 摘要结算与单轨检查点确认
`compaction/end` SHALL 保存 `compactionId`、与开始一致的 `turn`、`status`（`succeeded`、`failed`、`cancelled` 或 `interrupted`）及非成功时的 `reason`，同一会话每个 `compactionId` 至多接受一条终态。已接受的压缩开始、成功替换批次及失败/取消终态均 SHALL 走统一单轨写入缓冲及 `session.flush()` 检查点；写入失败时批次原序留在缓冲队首并使当次检查点报错以阻止下游模型调用和 HTTP 成功响应，仅在确认原事务已完整回滚后后续 `flush()` 才按原序号重试，回滚无法确认则写连接退役拒绝重放。

#### Scenario: 开始记录的检查点失败
- **WHEN** `compaction/start` 已在内存接受，但 `session.flush()` 回滚报错
- **THEN** 系统为该已打开的压缩追加失败收尾 `compaction/end` 入队保持内存闭合，并向上抛出检查点错误，摘要 Adapter 调用次数为 0；若进程在落盘前退出，重启后从真实已提交前缀恢复时无孤立未闭合压缩

#### Scenario: 摘要失败或成功批次接受前取消
- **WHEN** 生成或校验失败，或取消在成功批次接受前生效
- **THEN** 以原 ID 和 turn 追加对应失败或取消终态并等待检查点。此次摘要无替换，先前已提交的修剪或摘要保留。独立维护完成结算后释放占用，Turn 内由驱动继续或结算

#### Scenario: 已接受的成功批次事务回滚
- **WHEN** 成功压缩批次已在内存接受，但底层 SQLite 事务失败且已确认完整回滚导致 `session.flush()` 报错
- **THEN** 数据库不出现部分成功效果，同进程保留已接受的完整批次和 surface 且批次留在写缓冲队首。持久化确认前，不调用依赖替换的模型、不返回 HTTP 压缩成功、不补写第二个压缩终态；底层故障恢复后后续 `flush()` 按原 `seq` 完整提交该批

### Requirement: SQLite 写事务异常的回滚确认与写连接退役
SQLite 写路径按原序号重试失败批次前 SHALL 先依据连接事务状态（`isTransaction`）确认原事务已完整回滚：异常后事务仍活动时执行显式 `ROLLBACK` 并验证退出事务；异常后连接已不在事务中则按 SQLite 自动回滚确认，不重复执行 `ROLLBACK`。若显式 `ROLLBACK` 失败或仍无法确认事务结束，存储层 SHALL 立即关闭并永久退役该写连接退出写路径，禁止将回滚未确认的批次当作普通失败重放。

#### Scenario: COMMIT 异常后事务仍活动
- **WHEN** 写事务在语句执行或 `COMMIT` 时抛出异常，且连接仍处于活动事务状态（`isTransaction === true`）
- **THEN** 存储层立即执行显式 `ROLLBACK`；确认事务结束后（`isTransaction === false`）保留写连接可用，失败批次保序留在队首，允许后续显式排空按原序号重试

#### Scenario: 异常发生时 SQLite 已自动回滚
- **WHEN** 写事务在语句执行或 `COMMIT` 时因 `SQLITE_FULL`、`SQLITE_IOERR` 等错误抛出异常，且 SQLite 已自动回滚使连接不在事务中（`isTransaction === false`）
- **THEN** 存储层识别事务已自动回滚，不再重复执行 `ROLLBACK`，写连接保持可用，失败批次保序留在队首，允许后续显式排空按原序号重试

#### Scenario: 显式回滚无法确认时写连接退出写路径
- **WHEN** 写事务异常后连接仍处于活动事务状态，且显式 `ROLLBACK` 抛出异常或执行后仍无法确认事务结束（`isTransaction` 仍为 `true`）
- **THEN** 存储层立即关闭并永久退役该写连接使其退出写路径，后续任何写入或队首排空尝试均以写连接已退役错误直接拒绝，绝不把回滚未确认的批次当作已回滚失败重放；独立只读连接仍可读取已提交前缀

## MODIFIED Requirements

### Requirement: Session 事件与传输封装的定义归属
Session 核心 SHALL 独立定义事件的数据契约。持久化与通用目录投影接口 SHALL 由会话能力定义且保持零数据库驱动依赖，SQLite 等数据库专有结构 SHALL 留在独立存储子包。会话 API SHALL 复用浏览器可加载的事件数据定义，并维护历史和实时的传输封装。HTTP 历史与诊断导出以已提交日志为源，实时 follow 以 live Session 为源，尚未加载时以已提交日志加确定性中断配平视图初始化。

#### Scenario: 日志包含请求事件
- **WHEN** Session 保存 `request/header` 并向浏览器返回该日志前缀
- **THEN** 封装内保留该原始事件及序号，浏览器消费共享的纯数据 Schema，展示仍由视图自行派生

#### Scenario: 内部实现使用运行资源
- **WHEN** Agent 或独立存储子包增加取消控制器、数据库连接或实现专有状态
- **THEN** 相关结构由实现所属模块维护，不加入浏览器契约或核心契约包依赖，也不要求前端消费者引用这些运行资源

### Requirement: 写句柄的首次提交
`persistence.create(header, options?)` SHALL 校验 ID、取得写入所有权并延迟暂存 header 与继承数量，在首次提交前不向数据库写入可见记录。首次 `handle.append(events)` 或空会话 `handle.flush()` SHALL 在单个确定性事务内原子提交 header、继承数量和初始事件批次（空会话为 0 条），失败时完整回滚。后续 `append` SHALL 在单事务内原子追加连续批次。成功返回即确认整批已持久化。`open(id, access)` SHALL 显式区分 `read`、`write`，查不到已提交会话时返回 `undefined`，已有写入者时写打开 SHALL 报可区分的所有权冲突。`stat`、`list` SHALL 返回已提交的 header、继承数量、事件数 `eventCount`（含继承事件及标记）以及随每次已提交写入单调更新的确定性字符串 `revision`；`SessionPersistence` SHALL 不内嵌目录元数据检查点字段。

#### Scenario: 空会话的显式创建
- **WHEN** 调用方显式 flush 尚无事件的空会话写 handle
- **THEN** 空 header 提交后才可由查询看到并携带初始 `revision`，HTTP 创建可返回 201

#### Scenario: 首次提交在写入 header 后回滚
- **WHEN** 首次 append 在事务内写入 header 后、提交全部初始事件前失败并回滚
- **THEN** stat、list 和 open 均看不到会话。持有写入权的句柄可重试原批次。放弃并关闭句柄时释放写入权，数据库中仍无该会话

#### Scenario: 新批次提交推进快照 revision
- **WHEN** 已提交会话先通过 `stat` 观察到 `revision` R1，随后写句柄成功追加新事件批次并再次 `stat`
- **THEN** 返回更新后的 `eventCount` 及不同于 R1 的确定性 `revision` R2；未发生新提交时重复 `stat` 返回相同的 R1

### Requirement: 显式持久化检查点
检查点成功 SHALL 保证调用开始时已接受的事件已落盘且持久前缀覆盖目标位置。创建成功响应、模型请求、工具正文执行及手动压缩完成响应 SHALL 等待各自所需的持久化检查点。写入失败时原批次 SHALL 保序保留在缓冲队首并暂停自动定时排空，检查点直接向调用方抛出错误以 fail-closed 阻止下游操作，不维护未知事务结局在线对账状态。仅当底层存储确认原失败事务已完整回滚时，后续显式检查点、新请求或句柄关闭才 SHALL 从队首按原序号顺序重试待写批次；若回滚无法确认导致写连接退役，后续检查点直接报错拒绝重放。

#### Scenario: 模型请求前检查点失败
- **WHEN** 模型请求使用的消息前缀及生效配置未通过持久化检查点
- **THEN** Adapter 的模型生成调用次数为 0

#### Scenario: 已接受尾部尚未落盘
- **WHEN** 事件已被内存接受但尚未完成检查点
- **THEN** 实时 follow 可以展示该尾部，HTTP 持久历史、诊断导出和重启恢复只读取已确认前缀。依赖该尾部的模型请求或工具正文仍须通过各自的检查点

#### Scenario: 并发排空与关闭
- **WHEN** 后台排空、显式检查点和关闭发生重叠
- **THEN** 同会话写入保持顺序，不重复提交或丢弃批次，关闭处理剩余记录并释放所有权；失败可被调用方观察

#### Scenario: 持久化连接缺失或事件未入队
- **WHEN** 内存接受了事件，但写句柄未绑定或持久前缀未覆盖检查点要求的位置
- **THEN** 检查点失败，不能因缓冲为空而返回持久化成功

#### Scenario: 瞬时存储故障恢复后按序自愈
- **WHEN** 某批次因底层锁忙或磁盘瞬时错误回滚并使当次检查点失败，随后底层故障解除并再次触发 `session.flush()` 或后续写入排空
- **THEN** 保留在队首的原批次及排在其后的收尾事件按原 `seq` 顺序完整落盘，无缺号或重复记录

### Requirement: 会话写入缓冲与排空
Session 核心层 SHALL 在写句柄绑定（`handle.bind(session, options?)`）内部内聚 200ms 固定窗口写缓冲，不要求调用方或具体数据库驱动暴露外置写入器类型。`Session.append()` 同步接受和发布单条事件，`Session.appendBatch()` SHALL 在发布第一条通知前把完整批次（含成对的工具结果修剪或压缩替换批次）交给已绑定的句柄缓冲。首个待写事件启动固定窗口，后续事件不重置期限。在途写入期间新接受的事件进入后续批次。定时排空、显式 `session.flush()` 和写句柄关闭 SHALL 保持批量追加的边界，原子提交该批。`session.flush()` 排空会话缓冲并调用底层 `handle.flush()`，确认持久位置覆盖目标。句柄级 `flush()` 是存储屏障，也用于显式提交空 header。构造种子事件 SHALL 不发布追加通知。

后端统一 `flush()` SHALL 捕获调用时的活跃已绑定写句柄，逐个排空缓冲并执行持久性屏障。某个会话失败后 SHALL 继续处理其余会话，最后以一个 `AggregateError` 汇总各 `sessionId` 和错误。

#### Scenario: 写入窗口内追加及写入期间追加
- **WHEN** 后续事件在固定窗口内到达，另有事件在当前批次写入时到达
- **THEN** 前者加入当前待写批次且不延长窗口，后者留到下一批。所有事件按原序号写入。受理的 Turn 和用户消息可分属不同批次，Step 开始记录在 pre-step 后另行追加

#### Scenario: 后台写入失败后显式排空
- **WHEN** 后台写入失败后调用 flush、关闭写句柄或关闭后端
- **THEN** 保留原批次并暂停自动定时排空，显式操作立即按序重试。仍失败时向调用方报告

#### Scenario: 发布 Session 前写入种子
- **WHEN** 发布 Session 前已将种子写入 handle，并用它构造内存日志
- **THEN** 种子加载不触发追加通知，也不重复进入写入缓冲

#### Scenario: 统一 flush 遇到多个写入失败
- **WHEN** 调用后端统一 flush，其中两个活跃写句柄分别失败，另一个可正常提交
- **THEN** 可提交的会话照常提交，末尾抛出包含两个失败会话标识及原错误的 `AggregateError`

### Requirement: 会话单写入所有权
系统 SHALL 在写访问生命周期内通过实例锁与进程内活跃写者注册表为每个会话保持唯一写入所有权，不创建逐会话锁文件或后台锁清理定时器。修复历史前 SHALL 先取得该写入权。只读访问 SHALL 不争夺写入权，超长历史读取按批让出事件循环。单次数据库事务 SHALL 不被视为生命周期所有权；活跃所有者 SHALL 不因等待超时而被另一运行者夺取，进程退出后所有权随实例锁释放可由后继实例重新取得。

#### Scenario: 两个运行者竞争同一会话
- **WHEN** 同一实例内一个写句柄持有某会话写入权，另一处调用尝试写打开同一会话
- **THEN** 第二个写打开以可区分的所有权冲突被拒绝，原运行者的活动 Turn、审批和记录不变；只读打开与读取仍可并发进行

#### Scenario: 所有者崩溃
- **WHEN** 持有实例锁的后端进程崩溃退出
- **THEN** 后继实例取得实例锁后可按需重新取得该会话写入权，读取有效持久前缀并执行确定性中断修复，不遗留阻断恢复的逐会话锁文件

### Requirement: 同库单在线后端
在线后端 SHALL 在开放 HTTP/SSE 前取得按规范化 SQLite 数据库路径确定的进程间实例锁，并持有至存储关闭。业务写入、按需加载时的中断修复和实时 follow SHALL 由持锁后端负责。独立进程 SHALL 可用只读 handle 查询连续的已提交历史。

#### Scenario: 不同端口尝试在线打开同一库
- **WHEN** 在线后端正在生成，另一个后端尝试在不同端口启动并打开同一库
- **THEN** 第二个后端在开放 HTTP/SSE 前因实例锁冲突启动失败，原 Turn 继续运行。独立只读进程仍可读取连续的已提交前缀

#### Scenario: 在线后端退出后由后继实例恢复
- **WHEN** 在线后端退出，持久日志中仍有未闭合 Turn，后继实例取得实例锁并在后续请求中按需加载该会话
- **THEN** 后继实例取得该会话写入权，将遗留 Turn 确定性结算为 `interrupted`，模型调用次数不增加

### Requirement: 独立压缩的执行占用
Agent 运行状态 SHALL 为 `idle`、`running` 或 `maintenance`。`running` 表示活动 Turn 占用，包含 Turn 内压缩、审批等待及取消收尾。独立压缩 SHALL 在串行区内确认会话可接收任务，并在异步工作开始前从 `idle` 切换到 `maintenance`。新 Turn 与独立压缩 SHALL 共用准入检查，不再维护独立于运行占用的永久存储封锁标志；持久化失败由各操作内的显式检查点按序排空重试并 fail-closed 拦截。生成摘要期间释放 Session 串行区，Agent 继续保持占用。

#### Scenario: 独立压缩与新 Turn 竞争
- **WHEN** 独立压缩先取得空闲会话的执行权，随后收到使用新 `requestId` 的消息或另一项独立压缩
- **THEN** 后到的任务不进入执行。新编号消息返回 `409 { code: "agent_busy" }`，不接受或排队。HTTP 历史可读取已提交前缀，follow 可读取 live Session

#### Scenario: 独立压缩期间重发已受理消息
- **WHEN** 独立压缩正在执行，客户端重发已受理的 `requestId`
- **THEN** 返回 `{ accepted: true }`，不重新调度

### Requirement: pre-step 压力压缩
默认 `thresholdRatio` SHALL 为 0.8、`retainRatio` 为 0.16。压力达到或超过 `floor(contextWindow × 0.8)` 时，系统 SHALL 先按工具结果修剪契约修剪当前 surface 的大工具结果，再重新计量。低于阈值 SHALL 结束本次压缩；仍达到阈值 SHALL 以 `floor(contextWindow × 0.16)` 选择安全前缀并摘要。

默认 `compactionRetries: 1` SHALL 表示单次 pre-step 最多两次摘要模型调用；额外一次仅用于首次摘要成功替换后压力仍达到阈值。摘要调用或校验失败 SHALL 退出，不自动重试、拆分或修复。每个后续 Step SHALL 重新检查；80% SHALL 是收敛目标，不阻止首次有效摘要提交。系统 SHALL 不新增压缩总时长限制，请求级超时和取消仍生效。

#### Scenario: 正好达到阈值
- **WHEN** 窗口为 100000、完整压力为 80000
- **THEN** 触发修剪与重新计量，尾部保留预算为 16000，而不是当前使用量的 16%

#### Scenario: 修剪已充分降压
- **WHEN** 修剪提交后压力低于阈值
- **THEN** 保留修剪结果，不调用摘要模型，也不补造摘要事件

#### Scenario: 两次收敛机会
- **WHEN** 第一次摘要已成功替换而压力仍达到阈值
- **THEN** 可以在当前 surface 上再摘要一次；第一次调用失败则不使用该额外机会。两次成功后仍未达目标时保留已提交结果、告警并继续后续流程，不增加第三次摘要

#### Scenario: 压缩异常后请求检查点决定能否继续
- **WHEN** pre-step 压缩在生成、校验或提交阶段抛出错误
- **THEN** 持久化检查点失败按存储错误直接中止当前 Turn 且下游 Adapter 调用次数为 0；普通摘要生成或接受失败记录警告并继续后续流程，实际业务请求前仍检查取消与持久化，已成功提交的修剪和摘要保留

### Requirement: 共享命令生命周期事件
执行器识别命令后 SHALL 生成 `commandId`，记录 log-only `command/run` 和 `command/done`，沿用 `type`、Session 分配的 `seq` 和 Unix 毫秒 `time`。`run.data` 含 `commandId`、无斜杠的 `name`、可选 `args` 和 `source: { kind: "user" }`。`args` 保留分隔空白，`recordInput: false` 时 SHALL 省略。

`done.data` SHALL 包含相同 `commandId`、`kind: "success" | "error"`、可选 `text` 和仅成功可选的 `sourceEventSeq`。该引用属于同一命令且满足 `run.seq < sourceEventSeq < done.seq`，压缩成功时指向 `compaction/summary`。不同命令允许交错。同一 Session 日志（含继承前缀）的 ID SHALL 只有一个 `run`、至多一个 `done`。识别前的拒绝不生成记录。

#### Scenario: 无范围命令成功结算
- **WHEN** 识别 `/compact` 且确认没有安全可压缩范围
- **THEN** 记录同一命令的 `run` 和 `done`，后者为 `success` 和 `No compactable history yet.`；不记录摘要引用，也不调用摘要模型

#### Scenario: 重复命令 ID 或无效摘要引用
- **WHEN** 追加、批量追加或重放包含重复 `command/run`，或成功 done 引用发生在对应 run 之前、位于 done 及之后或属于其他命令的摘要
- **THEN** 拒绝该不合法记录或批次，不合并两次命令，不让无效关联进入会话卡片

#### Scenario: 忙碌命令在共享日志结算
- **WHEN** 命令执行器识别 `/compact` 后发现会话有活动任务，且日志检查点可写入
- **THEN** 将同一命令的 `run` 和带 busy 文本的 `done(error)` 作为一个连续批次提交并通过 `session.flush()` 确认，向发起请求返回 `409` 及 `{ commandId, result: { kind: "error", text } }`。原活动继续，后到压缩不排队、不执行

#### Scenario: 异常结算事件追加失败
- **WHEN** 已识别命令的处理器抛错或取消，且追加或持久化错误 `command/done` 失败
- **THEN** 保留并向上传递原错误，不将追加错误替换为原错误，不声称错误终态已经持久化；不保证该异常调用留下已落盘 `done`

#### Scenario: 原活动接纳或排空事件批次时收到 busy 命令
- **WHEN** 原活动正在追加或排空事件批次，另一个已识别命令发现 busy
- **THEN** 只协调拒绝记录的顺序入队与检查点确认，不重新判断并执行后到压缩，不破坏原活动及其原子批次；`flush()` 失败时不伪称记录已持久化

#### Scenario: 活动任务在 busy 记录写入期间准备继续追加
- **WHEN** busy 记录正在排空提交，原活动准备追加下一条事件或完整批次
- **THEN** 两方按同会话单轨写入队列顺序协调，原活动不因 busy 记录入队而报写入竞争。正常提交时两条 busy 记录连续可见，原活动可继续结算；持久化失败时由检查点按序报错拦截

### Requirement: 遗留 Turn 的恢复与只读视图
系统 SHALL 以持久化 `assistant/message` 为工具调用声明，按 `(turn, step, callId)` 匹配调度和结果。持写入权的恢复 SHALL 按模型声明顺序补齐确定性缺失结果，再关闭实际打开的 Step 和 Turn，作为一次写 handle 的 `append()`。只读查询（如冷 `follow` 内存观察）SHALL 用同一确定性纯函数推导逐字节一致的收尾结局而不修改存储；`handle.read()`、`GET /api/sessions/:sessionId`、JSONL 诊断导出及其游标严格反映真实物理已提交前缀。

#### Scenario: 工具结果引用了未声明的调用
- **WHEN** 已持久化的 `tool/result` 在对应 Step 中找不到匹配的 assistant 调用声明
- **THEN** 报错并停止加载或投影该会话，不补造调用、不写入修复记录

#### Scenario: 只读查看遗留 Turn 后执行写恢复
- **WHEN** 只读冷观察从已持久化前缀推导出确定性中断收尾事件，之后运行者取得会话写入权执行恢复
- **THEN** 只读观察不产生持久事件或推进数据库游标；写恢复从真实前缀计算并提交一次逐字节相同的修复事件，重复恢复不再追加

## REMOVED Requirements

### Requirement: 摘要结算与持久化核对
**Reason**: 启用 SQLite WAL 确定性两态事务并下线 `pending-reconciliation` 与 `#storageBlocked` 后，不再需要围绕“事务结局未知”维护在线前缀核对与恢复准入流程。
**Migration**: 由本规格新增的 `Requirement: 摘要结算与单轨检查点确认` 承接压缩终态约束、回滚留队与 `session.flush()` 检查点确认语义。

### Requirement: 工具修剪的暂存隔离
**Reason**: SQLite WAL 下事务收敛为确定性成功/回滚两态，不再需要为防御未知提交结局而单独维护逆向双轨 `commitStaged` / `reconcileStaged` 暂存通道。
**Migration**: 工具结果修剪统一使用 `Session.appendBatch()` 同步成对接受 `compaction/prune` 与替换 `tool/result`，再等待 `session.flush()` 检查点确认（遵循 `tool-governance` 中更新后的修剪提交规范）。

### Requirement: 启动恢复的写入边界
**Reason**: 服务启动时全量遍历并写打开所有历史会话会导致启动耗时随历史规模线性增长，现改为启动零扫描、按会话加载时惰性写恢复配合冷读确定性内存配平。
**Migration**: 由本规格新增的 `Requirement: 按需加载时的确定性中断恢复` 承接原有的全部中断收尾语义与边界校验。
