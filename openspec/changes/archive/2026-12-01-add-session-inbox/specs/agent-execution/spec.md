# Agent Execution Delta

## MODIFIED Requirements

### Requirement: 会话创建与单个活动 Turn
系统 SHALL 在创建会话时仅保存会话元数据，不调用模型。同一会话最多有一个活动 Turn，等待审批的 Turn 也计入。

领取首批输入 SHALL 原子保存 `turn/start`、出队及 `user/message`，首个 `step/start` SHALL 在 pre-step 完成后追加。`turn/start.data` 为 `{ turn }`，Step 边界为 `{ turn, step }`。真实用户消息 SHALL 在 `data` 保存同一 `turn`、原 `requestId`、稳定 UUID、`role: "user"`、`source.kind: "user"` 及校验后的文本块，事件外层使用 `surfaceOp: "append"`。`turn/end.data` SHALL 为 `{ turn, reason }`。

#### Scenario: 创建空会话
- **WHEN** 用户创建会话
- **THEN** 返回会话标识，历史为空，未发起模型请求

#### Scenario: 并发提交消息
- **WHEN** 同一会话已有活动 Turn 时收到新编号的有效普通消息
- **THEN** 消息进入 `next-turn`，当前活动继续，加入队列本身不创建第二个活动 Turn

#### Scenario: 等待审批或取消尚未结算
- **WHEN** 等待审批或正在结算取消时收到新编号的有效普通消息
- **THEN** 接收入队。等待审批时不改变审批或当前 Step；取消收尾期间登记新唤醒，结算后才可启动新 Turn

### Requirement: 会话级运行对象与按需加载
同一会话在后端加载期间 SHALL 只有一个运行对象，跨多个 Turn 复用。创建空会话、读取历史和建立订阅 SHALL 不创建该对象或触发模型请求。首次提交或显式手动压缩命令 SHALL 在取得写入权及完成必要修复后按需加载；并发加载 SHALL 不产生重复对象。Turn 结束后按 Inbox 派发规则进入下一 Turn 或回到空闲。显式关闭 SHALL 停止输入、等待活动退出并释放存储资源。

#### Scenario: 连续两个 Turn
- **WHEN** 一个 Turn 已结算，且队首满足自动派发条件或用户提交新消息唤醒队列
- **THEN** 复用已加载运行对象开启新 Turn，不因上一 Turn 结束而释放会话写入所有权

#### Scenario: 只观察历史
- **WHEN** 用户创建空会话、读取历史或订阅 SSE
- **THEN** 不创建 Agent、不调用模型，订阅断开不销毁已有运行对象

#### Scenario: 显式关闭运行对象
- **WHEN** 管理者关闭已加载会话运行对象
- **THEN** 新任务不再被接受，活动取消并等待退出，待写记录被处理，写入权和内存注册被释放，持久历史保留

### Requirement: 独立压缩的执行占用
Agent 运行状态 SHALL 为 `idle`、`running` 或 `maintenance`。独立压缩 SHALL 在串行区内从 `idle` 获取执行权后进入 `maintenance`，与 Turn 互斥。新的普通输入提交入队后可在当前 Agent 内登记唤醒。生成摘要期间释放 Session 串行区，Agent 继续保持占用。结构化事件沿用提交先于发布与终态提交失败自动驱逐规则。

#### Scenario: 独立压缩与新 Turn 竞争
- **WHEN** 独立压缩先取得执行权，随后收到新编号的普通消息或另一项独立压缩
- **THEN** 普通消息进入 `next-turn` 并登记唤醒，不在维护期间启动 Turn；后到的独立压缩沿用忙碌结算。HTTP 历史读取已提交前缀，follow 可读 live Session

#### Scenario: 独立压缩期间重发已受理消息
- **WHEN** 独立压缩正在执行，客户端重发已受理的 `requestId`
- **THEN** 返回 `{ accepted: true }`，不重新调度或登记新唤醒

#### Scenario: 维护释放时交接唤醒
- **WHEN** 独立压缩成功、失败或响应会话取消，且终态提交成功
- **THEN** 只有运行对象仍有效、本次维护已登记唤醒且队列非空时才派发

### Requirement: Step 配置快照与非持久化 pre-step
系统 SHALL 在每个 Step 开始前固定本步实际路由、system、tools 和生效生成参数，等待可取消的 pre-step 运行 hook 完成后才追加 `step/start`。pre-step SHALL 不作为持久化事件，不以同步事件通知代替等待。本 Step 的业务请求及同 Step 超限重试 SHALL 使用同一配置快照，消息 SHALL 从更新后的 surface 重新派生；中途配置变化 SHALL 在下一 Step 生效。

#### Scenario: 首次受理后等待 pre-step
- **WHEN** 首批消息已被 Turn 领取而 pre-step 仍在等待摘要
- **THEN** 已提交日志包含 `turn/start` 和本批正式用户消息，首个 `step/start` 尚未追加，也没有 pre-step 持久事件；新编号可继续入队

#### Scenario: Step 打开前取消或失败
- **WHEN** 当前 Turn 在 pre-step 期间取消，或后续无法打开本 Step
- **THEN** 系统只结算实际打开的执行范围，不补造本 Step 的开始或结束，业务模型不在取消后启动

#### Scenario: 压缩期间切换模型
- **WHEN** Step 在路由 A 固定配置后开始压缩，期间配置切换到路由 B
- **THEN** 当前预算、摘要路由及本 Step 的业务请求仍使用 A；压缩后的消息重新派生，B 从下一 Step 生效

### Requirement: live Session 受理 prompt
Session 命令入口 SHALL 明确各命令是否需要激活 Agent。`prompt` SHALL 在完成必要的恢复校验并取得写入权后，将有效的普通文本输入提交到 Inbox 的 `next-turn`。对应入队事件落盘后 SHALL 返回 `202 { accepted: true }`。成功响应确认入队。首次业务模型请求 SHALL 等待领取批次成功提交。

#### Scenario: 内存已受理但尚未调用模型
- **WHEN** 入队已落盘而消息仍在等待或首个业务请求尚未开始
- **THEN** 接口可以确认受理，HTTP 断开不取消输入或活动 Turn

#### Scenario: 入队提交失败
- **WHEN** 新编号的入队提交失败并确认回滚
- **THEN** 返回受理错误，队列、日志和回执无变化，未发布对应 Inbox 事件且不登记唤醒

#### Scenario: 受理前加载或取得写入权失败
- **WHEN** 新请求尚未被受理，Agent 加载、恢复校验或写入权取得失败
- **THEN** 返回受理错误，不登记请求编号，不产生用户消息或新 Turn

### Requirement: 重发已受理的 prompt
系统 SHALL 在同一 Session 的串行区先按 `requestId` 查重。命中已提交入队回执时 SHALL 返回 `202 { accepted: true }`，保留首次受理内容和身份。旧版本的已提交自有用户追加记录也可作为原有凭据。重启从已提交自有前缀恢复凭据，fork 继承消息不占用子会话编号。

#### Scenario: 并发重发同编号
- **WHEN** 同一会话并发收到相同编号的请求，后续请求的内容可相同或不同
- **THEN** 只有一次入队和调度，重复请求取得首次结果

#### Scenario: 重试时 Agent 正忙
- **WHEN** 活动或维护期间重发原编号，原队列项可能已被编辑、删除、转移或领取
- **THEN** 返回首次受理结果，不恢复或再次移动原项；新编号按正常入队规则处理

#### Scenario: 重启后重发
- **WHEN** 进程重启，客户端重发原编号
- **THEN** 若可从提交日志恢复凭据，则确认原受理且不唤醒队列；否则按新编号的受理规则处理

### Requirement: Turn 驱动按原因结算
Turn 驱动 SHALL 根据模型尝试与 Step 批次结果决策，按 `reason.kind` 保存终态。正常回答和工具主动结束为 `completed`，输出上限为 `max-tokens`，用户取消为带原因的 `aborted`，策略阻止为 `blocked`，失败为带结构化错误的 `error`，崩溃修复为 `interrupted`。正常结束意向遇到已接纳引导时 SHALL 允许同 Turn 在预算内继续。

#### Scenario: 模型正常回答且没有工具调用
- **WHEN** Attempt 正常结束且未请求工具
- **THEN** 保存 assistant 消息，无待用引导时以正常完成结算，有待用引导且可以继续时在同一 Turn 开启下一 Step

#### Scenario: 工具批次结算后无需模型续答
- **WHEN** 工具批次已完成，至少一个成功结果请求结束 Turn，且没有待用引导或其他中止条件
- **THEN** 写入 `reason.kind: "completed"`，不再创建用于总结的 Step

#### Scenario: 模型达到输出上限
- **WHEN** 当前 Attempt 因输出上限结束
- **THEN** 保存带 `output_limit` 的截断记录，本次截断 Attempt 输出的工具调用均不派发；Turn 达到结束边界后以 `max-tokens` 结算，并允许后续队列派发

### Requirement: 取消与故障结算
`POST /api/sessions/:sessionId/cancel` SHALL 仅查找已挂载 Agent，并取消处理请求时的当前活动，保留 Inbox 中尚未领取的消息。已挂载返回 `202 { accept: true }`，未挂载返回 `404 { code: "session/not-found" }`。

#### Scenario: 生成期间取消
- **WHEN** 用户在模型生成期间取消 Turn
- **THEN** 中止模型请求、停止后续工具调度并保存取消记录。有可展示的非空部分文字时刷新后标记为「已取消，回答未完成」。无可展示文字时只保存终态，未完成工具参数不执行

#### Scenario: Provider 失败
- **WHEN** 当前模型请求失败
- **THEN** 保存失败结算并结束本轮，失败流不作为正式回答或模型历史，剩余队列保持暂存

#### Scenario: 停止会话当前任务
- **WHEN** 已挂载 Agent 正在生成、处理工具或执行独立手动压缩时收到取消请求
- **THEN** 信号只作用于当前任务，接口立即确认，最终结算由历史和 SSE 提供；维护阶段保留已登记唤醒，退出后按维护交接规则处理

#### Scenario: 取消空闲会话
- **WHEN** 已挂载 Agent 当前空闲
- **THEN** 返回 `202 { accept: true }`，保留队列并保持空闲

#### Scenario: 会话没有已挂载 Agent
- **WHEN** 取消请求对应的会话没有已挂载 Agent
- **THEN** 返回 `404 { code: "session/not-found" }`，不为该请求创建 Agent

## ADDED Requirements

### Requirement: 会话 Inbox 顺序与恢复
系统 SHALL 从本会话自有的已提交 `agent/inbox/spliced` 事件恢复有序的 `next-turn` 与 `next-step`。已提交的入队项在没有已提交移除或领取时仍待处理。派发 SHALL 先按顺序领取全部待用引导，新 Turn 的首批额外领取普通队首。只有新普通入队、仍有效的 Agent 上已登记的唤醒，或 `completed`、`max-tokens` 终态交接才可继续派发。显式关闭或故障卸载 SHALL 丢弃该运行对象上的唤醒。

#### Scenario: 冷恢复有待处理消息
- **WHEN** 会话重启并按需加载，且此前入队已提交
- **THEN** 原待处理列表和顺序恢复，加载本身不启动模型。随后成功提交新消息将其排入队尾并唤醒，旧消息先执行

#### Scenario: fork 继承队列事件
- **WHEN** 子会话继承的历史包含父会话 Inbox 事件
- **THEN** 继承前缀不创建子会话的待执行队列项或队列操作回执

#### Scenario: 正常结束或输出上限
- **WHEN** Turn 以 `completed` 或 `max-tokens` 结算，队列还有待处理项
- **THEN** 在原 Turn 结算后按既定顺序开启下一 Turn

#### Scenario: 异常、阻断或手动停止
- **WHEN** Turn 以 `error`、`blocked` 或 `aborted` 结算，且没有额外登记的唤醒
- **THEN** 驱动退出并保留未领取的消息。之后的新普通发送可唤醒；原受理编号重试不会单独唤醒

#### Scenario: 终态提交失败后恢复停驻队列
- **WHEN** 活动 Turn 或独立压缩终态提交失败导致 Agent 卸载，且 Inbox 仍有已提交未领取项
- **THEN** 未领取项原样停驻，本次运行对象上的唤醒失效。读历史、冷 `follow` 重连、编辑、移除及原编号重试都不触发模型。新的普通消息成功入队后按原有顺序派发

### Requirement: 队列编辑、移除和步间引导
系统 SHALL 支持按会话及队列项 ID 编辑或移除未领取项。编辑保留其身份和位置。引导 SHALL 在存在可接纳的活动 Turn 且目标仍在 `next-turn` 时原子移到 `next-step` 尾部，保留身份；服务端使用接纳时的当前 Turn。引导不会中断模型、工具或审批；目标不可引导时保留条目。

#### Scenario: 等待审批时引导
- **WHEN** 工具仍待审批，服务端接纳对已排队项的引导
- **THEN** 引导等待当前 Step 结算，审批状态不变。正常 Step 若本应结束且可继续，引导使同一 Turn 开启下一 Step

#### Scenario: 引导恰逢 Turn 切换
- **WHEN** 服务端处理引导时，界面原先看到的 Turn 已结束
- **THEN** 已有新的可接纳 Turn 且项仍在 `next-turn` 时接受；正处于空闲、维护或取消收尾时拒绝转移；已领取的项返回不可用

#### Scenario: 编辑或移除待领取引导
- **WHEN** 客户端编辑或移除尚在任一队列的消息
- **THEN** 当该操作先于领取时使用新文本或移除该项；若领取已先完成，操作失败且不改变正式消息

### Requirement: 队列操作确认及幂等
每次编辑、移除或引导 SHALL 使用会话范围内的 `operationId`。服务端 SHALL 在当前资格校验之前查找原受理结果，变更落盘后才确认，重复请求返回原受理结果，不重复变更队列。无效或未受理的操作不占用成功凭据。

#### Scenario: 编辑落盘后响应丢失
- **WHEN** A 的编辑已落盘、响应丢失，B 随后完成另一编辑，A 重发原编号
- **THEN** A 收到原确认，队列仍保留 B 后续写入的内容

#### Scenario: 引导完成后重复请求
- **WHEN** 引导已落盘，消息随后已被领取，客户端重发相同 `operationId`
- **THEN** 返回原引导确认，消息只进入模型历史一次

### Requirement: 队列领取与用户历史原子交接
队列项受领取时，系统 SHALL 在同一持久化批次内提交出队和对应正式用户消息，新 Turn 的批次同时提交 `turn/start`。业务模型请求等待该批次提交。出队后的独立模型失败不自动重入队。Step 预算和任何中止条件 SHALL 继续限制是否能领取新引导。

#### Scenario: 领取批次没有落盘
- **WHEN** 进程在领取批次确认前退出，且批次没有落盘
- **THEN** 恢复时消息仍在原队列，正式历史无该领取的用户消息

#### Scenario: 领取已提交但调用失败
- **WHEN** 领取批次已落盘，随后模型请求失败或进程退出
- **THEN** 只保留一次正式用户消息，Inbox 不重新加入该项

#### Scenario: 首次领取提交失败且确认回滚
- **WHEN** 新 Turn 的首次领取批次写入失败且已确认回滚
- **THEN** 保留队列项及原有顺序，释放执行占用，发出一次启动失败通知。没有该批次的内存变更、日志、Turn 边界或模型调用。本次派发结束，等待新普通消息成功入队唤醒

#### Scenario: 新普通提交排在失败的首次领取之后
- **WHEN** 首次领取写入期间收到另一条新编号普通消息，该请求在会话串行顺序中排在领取之后，且领取失败已确认回滚
- **THEN** 失败的派发先释放占用。新请求成功入队后触发一次唤醒，旧队首先被领取。失败收尾不会吞掉新唤醒或导致重复派发

#### Scenario: 首次领取失败且写连接退役
- **WHEN** 新 Turn 的首次领取提交失败且无法确认事务已回滚，写连接退役
- **THEN** 发出一次启动失败通知并卸载 Agent，释放占用、关闭既有订阅并清理写入所有权。本次派发停止，模型调用次数为零，未写入的 Turn 边界不进入日志。独立只读连接仍可读取实际已提交日志，当前实例继续拒绝写入

#### Scenario: 更换可写实例后恢复退役连接留下的 Inbox
- **WHEN** 可写实例已恢复，并读取此前写连接退役时留下的会话日志
- **THEN** 依据实际已提交日志恢复队列及回执，冷读取、加载和原编号重试均不派发。成功提交新编号普通消息后，队列按原有顺序继续
