# Execution Streaming Delta

## MODIFIED Requirements

### Requirement: Turn 的流式展示
系统 SHALL 通过 SSE 展示与 `turn` 关联的文本增量、工具状态、审批请求和 Turn 终态。未结算的文本（`assistant-stream`）SHALL 作为纯内存暂态展示。原始 `event` 帧 SHALL 仅交付已完成持久化提交并安装进在线 Session 的事件，与 HTTP 持久历史保持同一事实来源，无需额外传递逐条持久化游标。

#### Scenario: 追加完整回答后显示正式消息
- **WHEN** 完整回答的 `assistant/message` 完成落盘提交并发布到 `follow`
- **THEN** 前端根据原始事件和 `end: committed` 替换暂态草稿，HTTP 持久历史此时已包含同一条正式消息

#### Scenario: 工具批次结束后无模型续答
- **WHEN** Turn 因工具批次的 concludeTurn 意向而完成
- **THEN** 前端展示已有的 assistant 消息、工具结果和 Turn 终态，无需等待额外的 assistant 消息

#### Scenario: 输出达到上限
- **WHEN** Turn 以输出截断结算
- **THEN** 前端从原始结算事件展示可用的部分文字及「输出截断」标记，重连或刷新均可从同一已提交历史恢复

### Requirement: 订阅与 Turn 生命周期独立
系统 SHALL 由持有数据库实例锁的在线后端通过会话级 SSE 订阅提供实时 follow。成功的订阅先发送全量 snapshot，再按序交付已提交原始 `event`、通用 `agent/error` 及封装于 `assistant-stream` 的 start、chunk、end。订阅同步故障通过终止 `error` 报告。建立或关闭订阅 SHALL 不启动或取消 Turn，也不在后台隐式预热激活 `ReActAgent`。当尚未加载运行对象的会话存在崩溃遗留未闭合范围时，在线后端冷 follow SHALL 通过按 `(sessionId, revision)` 键控的有界只读缓存返回附带确定性中断收尾事件的闭合 snapshot（不写入数据库），并在该会话随后被 `AgentManager` 加载激活时补放超过 `snapshot.cursor` 的构造期后缀事件、幂等跳过不高于 `cursor` 的事件。当在线 `ReActAgent` 因终态提交失败被自动驱逐卸载时，服务端 SHALL 主动结束挂接在其上的既有 follow 连接，使客户端重连后命中冷只读配平视图。独立只读进程 SHALL 仅查询已提交历史或只读配平视图。

#### Scenario: 浏览器断开
- **WHEN** Turn 仍在进行时，会话的 SSE 连接关闭
- **THEN** 后端继续处理该 Turn，用户可重新读取历史和 Turn 状态并订阅后续事件

#### Scenario: 活动草稿仅由在线后端提供
- **WHEN** 在线后端仍在生成，客户端重新连接该后端，同时有独立只读进程查询同一会话
- **THEN** 重连快照包含当前活动草稿，只读查询仅返回已提交前缀，不提供实时订阅或草稿基线

#### Scenario: 只订阅尚未加载运行对象的会话
- **WHEN** 用户仅查看持久历史并建立订阅，没有提交新消息
- **THEN** 系统不为订阅创建或后台预热 `ReActAgent`，不请求模型，也不获取会话写句柄；初始快照经只读缓存返回（若持久前缀未闭合则附确定性内存中断收尾事件）

#### Scenario: 冷订阅未闭合崩溃会话后提交新消息激活
- **WHEN** 某会话在等待审批或生成中崩溃重启，用户先建立冷 follow 订阅（收到含确定性中断收尾事件 `seq=k` 的闭合 snapshot），随后发送新消息触发 `AgentManager.load()` 落盘该修复事件并启动新 Turn（`seq=k+1`）
- **THEN** 首帧即消除失活审批或运行状态，加载交接时幂等跳过已交付的 `seq<=k`（若并发订阅持有更早 `cursor` 则按序补发差额修复事件），紧接着连续推送 `seq=k+1` 的新 Turn 事件，不发生缺号断流或客户端快照漂移重刷

#### Scenario: 终态提交失败驱逐 Agent 后客户端自动重连收敛
- **WHEN** 在线会话在写入 `turn/end` 或 `compaction/end` 时因存储故障失败，后端发出 `agent/error` 并自动驱逐该 `ReActAgent`
- **THEN** 后端主动结束该会话现有的 follow 连接，客户端按既有有界退避重新订阅；重连命中冷只读配平缓存并收到闭合的 `interrupted` 终态快照，界面不永久滞留在运行态

#### Scenario: 断线期间已经完成
- **WHEN** 用户重新打开会话，断线时的活动 Turn 已结束
- **THEN** 前端从 follow 快照重建 Turn 的结果与终态，不依赖曾经收到 SSE 完成事件

#### Scenario: 独立压缩期间观察会话
- **WHEN** Agent 处于 `maintenance` 并等待摘要结果
- **THEN** 历史查询与 follow 可继续读取一致的已提交会话事实，观察操作不会改变维护任务的执行占用

#### Scenario: 手动压缩期间断开连接
- **WHEN** /compact 已进入维护执行，浏览器切换会话、关闭 SSE 或丢失 HTTP 响应
- **THEN** 后端维护任务继续，断线不等价于取消；重连通过压缩原始事件恢复状态，不自动重发命令

### Requirement: 通过响应或会话原始事件确认受理
前端首次发送 SHALL 生成 `requestId`，同一次提交重发 SHALL 复用，修改内容或主动再发 SHALL 使用新编号。前端 SHALL 以 `{ accepted: true }` 或当前订阅中同编号的本会话自有已提交用户追加事件确认受理。fork 继承消息保留原编号，只有 `event.seq >= inheritedEventCount` 的真实用户追加事件可用于子会话受理确认。正式消息 SHALL 替换其发送占位。

#### Scenario: 响应丢失后重发原编号
- **WHEN** 后端已完成 `[turn/start, user/message]` 原子提交，浏览器未收到响应并重发原编号
- **THEN** 响应或对应的自有用户消息可确认受理，页面只显示一条正式消息，Turn 只启动一次

#### Scenario: 自有消息先于响应
- **WHEN** 同编号的自有已提交用户消息先到达，之后才收到受理响应
- **THEN** 页面用正式消息替换占位，迟到的响应不再添加消息或撤销受理

#### Scenario: 继承消息与子会话提交复用同一 requestId
- **WHEN** 子会话的继承前缀中含某个 requestId，并以该编号提交子会话自己的消息
- **THEN** 客户端按本子会话的 inheritedEventCount 排除继承事件的受理确认，子会话自有的同编号消息仍可确认提交

#### Scenario: Agent 非空闲时收到新编号
- **WHEN** 提交新编号收到 `agent_busy`
- **THEN** 页面提示等待或在可取消时取消当前 Turn，不把新提交显示为已受理

### Requirement: 原始事件传输与日志游标
HTTP 历史、SSE 快照和增量 SHALL 使用同一 `{ type: "event", event }` 封装。`event` SHALL 保留日志中的 `type`、`seq`、`time`、`data` 及实际存在的 `surfaceOp`、`sourceEventSeqs`。`time` 为 Unix 毫秒。HTTP 与在线 follow SHALL 共享同一已提交事件前缀；未加载时冷 follow 以已提交前缀加确定性只读中断配平视图初始化。首版历史与快照 SHALL 从 0 返回完整前缀，`cursor` 为末条原始事件的序号，空为 `-1`。

#### Scenario: 收到首条事件
- **WHEN** 客户端从空快照的 `cursor=-1` 收到 `event.seq=0`
- **THEN** 接受该事件并推进游标到 0。后续按同一规则接受 `cursor + 1`，已接收序号去重

#### Scenario: 原始请求和 fork 事件
- **WHEN** 历史包含 `request/header` 或 `session/end-seed`，并通过 HTTP 或 follow 读取同一前缀
- **THEN** 这些事件保留原字段及日志序号，后续事件在两处使用同一编号。父子会话按各自继承边界识别自有消息

#### Scenario: 压缩后重新打开会话
- **WHEN** 用户读取已提交摘要替换的会话或连接 follow
- **THEN** 同步窗口包含压缩和替换事件，聊天继续显示原始问答，模型历史可按 surface 派生摘要

#### Scenario: 摘要成功批次已接受但尚未持久化
- **WHEN** 摘要、替换 checkpoint 和成功 `compaction/end` 正在等待 `commitBatch()` 的底层事务提交
- **THEN** 落盘确认前不提前交付 follow 或修改内存；事务提交确认后 follow 按 `seq` 交付整批事件且 HTTP 持久历史同步包含同一批次

#### Scenario: 工具结果修剪后读取历史
- **WHEN** 历史包含已提交的 `compaction/prune` 和工具结果替换，随后摘要失败或页面重连
- **THEN** HTTP/follow 原样交付修剪记录、来源和替换，聊天仍显示原始工具交互，不将替换当作第二次执行或丢弃已确认的修剪结果

#### Scenario: pre-step 尚未打开 Step
- **WHEN** 快照包含活动 Turn 及用户消息，pre-step 正在执行，但本 Step 的 `step/start` 尚未提交
- **THEN** 客户端接受该状态并保持忙碌，不要求补造 Step 或 Assistant 草稿，也不将 pre-step 当作缺失的持久事件

### Requirement: Attempt 实时终结的追加结果
结算事件经 `Session.commit()` 完成持久化提交并安装到内存后，系统 SHALL 发送 `end`，其 `outcome` 为 `{ kind: "committed", eventType, seq }`。`eventType` 为 `assistant/message` 或 `assistant/attempt`，`seq` 是提交返回的内部事件位置，0 为有效引用。实时流结束且结算事件未能落盘提交时，系统 SHALL 发送 `{ kind: "abandoned" }` 作为 `end.outcome`，该分支没有事件引用或具体失败原因。两种分支只结算当前实时流，Turn 终态由自己的日志事件表达。

#### Scenario: 内存追加返回事件位置
- **WHEN** `Session.commit()` 完成结算事件落盘并返回事件位置
- **THEN** 系统先发布该原始事件，随后发送引用该事件的 `end: committed`，后续不再发送该 Attempt 的 chunk

#### Scenario: 结算事件落盘失败时发送 abandoned 结束帧
- **WHEN** 已开始实时流的 Attempt 在提交结算事件时底层存储失败并回滚
- **THEN** 不发布原始结算事件，系统发送 `end: abandoned`，前端清除未落盘草稿

### Requirement: Assistant 实时流与原始事件交接
已开始实时流的结算事件落盘并安装进 Session 后，follow SHALL 交付其原始事件及 `end: committed`。客户端 SHALL 用 `attemptId` 定位草稿，按 `end.outcome` 引用的事件类型和 `seq` 与原始事件匹配，并核对 Turn 和 Step。两帧任一先到均可暂存，齐备后只替换一次草稿并保留 UI 节点身份。快照已有结算时直接从事件恢复，实时基线覆盖截点前的 `end`。

#### Scenario: 内存追加后先结束实时流
- **WHEN** 含正文和工具调用的 Assistant 消息完成落盘提交，follow 交付原始事件与 `end: committed`
- **THEN** 前端在两帧齐备后只替换一次草稿并保留节点身份，工具派发仍遵循各自提交与取消检查

#### Scenario: 原始结算事件先到
- **WHEN** 与活动草稿同范围的 Assistant 结算事件先到
- **THEN** 事件按其 `seq` 推进游标，页面等待同序号、同类型的 `end` 交接。下一次 `start` 或所属 `turn/end` 到达仍缺一帧时，客户端按协议缺口处理

#### Scenario: 未追加结算事件
- **WHEN** 已开始实时发布的 Attempt 未能将结算事件落盘提交
- **THEN** 服务端发送无引用的 `end: abandoned`，客户端清除暂态草稿

#### Scenario: 开始发布前结算或同进程重连
- **WHEN** Attempt 在 `start` 前结算，或同进程重连的快照已覆盖该次结算
- **THEN** 客户端直接使用原始事件构建视图

### Requirement: 执行检查点失败的通知
持久化提交失败 SHALL 阻止依赖该事件的后续执行，失败事件不进入内存或发布到 `follow`。提交失败导致 Turn 停止时，后端 SHALL 发出 `{ type: "agent/error", turn, message }`，其中 `message` 是安全文案，再尝试提交失败 `turn/end`；若 `turn/end` 也提交失败则自动卸载运行对象并结束既有订阅连接。即时通知 SHALL 不推进日志游标或 Assistant revision。

#### Scenario: 完整回答已展示后执行检查点失败
- **WHEN** 前端已收到已落盘的结算事件，随后工具派发或下一步准备阶段的事件提交失败回滚
- **THEN** 后续工具正文或模型请求不启动。前端显示 `agent/error` 的即时反馈；若失败 `turn/end` 成功落盘则展示失败终态并保持订阅，若 `turn/end` 也提交失败则断开重连至冷配平 `interrupted` 视图

#### Scenario: 摘要批次已接受后检查点失败
- **WHEN** 摘要成功批次的 `commitBatch()` 事务回滚报错
- **THEN** 内存与持久历史均不包含该次摘要替换，不调用依赖替换的模型，不返回 HTTP 压缩成功，后续仍可按失败/取消终态结算或触发自动卸载

### Requirement: 目录空会话状态由 Turn 派生
在线会话投影在没有已提交 `turn/start` 时 SHALL 为 `blank: true`，一旦观察到已提交的 `turn/start` 便保持 `blank: false`。首条 `turn/start` 落盘提交并进入在线 Session 日志获得 `seq` 时，目录 SHALL 在 `blank` 实际由 true 变为 false 时广播 `api-session/updated`，携带会话 ID、`blank: false` 和该条日志的 `seq`。冷目录 SHALL 使用会话目录元数据检查点及其默认规则。客户端 SHALL 保留完整目录副本用于选择核对，侧栏仅显示目录标为 `blank: false` 的非空会话，不主动捡取目录中的空会话；从已选非空会话点击新建会话时仅将本窗口切回未选中欢迎态并聚焦输入框，不提前请求创建后端空会话。

#### Scenario: 两个窗口看到同一个新会话
- **WHEN** 窗口 B 因首条消息惰性创建（或恢复提示打开）处于一个尚未产生 `turn/start` 的空会话，窗口 A 正在查看其他非空会话，随后用户在已选非空会话点击新建会话
- **THEN** 两个窗口的目录副本均包含该空条目，但 A 与 B 的侧栏均隐藏所有空会话；从非空会话点击新建会话仅将本窗口切回未选中欢迎态（共享提示写为 `{}`）而不发起 `POST /api/sessions`。若 A 刷新时共享提示指向其他会话或为空，A 仍隐藏该空会话

#### Scenario: 首次 Turn 让其他窗口显示会话
- **WHEN** 窗口 B 发出首条消息，首条 `turn/start` 原子提交落盘并进入在线 Session 日志
- **THEN** 收到带来源 `seq` 的 `blank: false` 后两窗口侧栏立即显示该会话，B 高亮选中它，A 当前选中项保持不变
