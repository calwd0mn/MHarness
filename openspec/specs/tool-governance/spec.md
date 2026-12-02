# tool-governance Specification

## Purpose

为通用 Agent 工具调用定义可信的能力声明、审批与操作标识合约，使执行前的用户确认和执行后的不确定结果具有一致语义，并通过工具端去重避免相同操作被重复应用。

## Requirements

### Requirement: 串行批次与配对结果记录
系统 SHALL 将已提交 assistant 消息中的完整调用按模型顺序调度，并为调用保存调度记录与匹配结果。调度器 SHALL 依据工具的纯同步并发安全判断动态划分独占屏障与有界并发池（上限由配置控制，默认 `6`）：被判定为并发安全且审批策略为 `allow` 的调用 MAY 在并发池内重叠派发正文，其余调用 SHALL 作为独占屏障在排空当前并发池后单独执行；策略准备与最终结果落盘 SHALL 严格保持模型声明顺序。调度记录 SHALL 只表示进入调度，可早于审批，不证明正文已经执行。取消、阻断级终止或存储提交故障时 SHALL 停止向池填充后续调用、等待已启动调用排空结算并按声明顺序落盘，随后为未启动调用补齐配对结局；成功结果的批次结束意向 SHALL 不提前跳过剩余调用。工具执行与审批 SHALL 不自行推进下一模型步。

同一 Session 内的调用键为 `(turn, step, callId)`。调度器 SHALL 从正式 Assistant 消息的同一调用块复制 `id`、`name` 和原始 `arguments` 到 `tool/call.data`，其中 `id` 保存为 `callId`。该事件 SHALL 在工具参数校验前追加。日志重放 SHALL 核对声明、名称及原始参数，拒绝冲突。每个已提交的调用 SHALL 有一个按该键配对的结算。

#### Scenario: 调用正在等待审批
- **WHEN** 调用已进入调度但审批仍未决定
- **THEN** 可以观察到调度记录，但工具效果次数为零，不将其显示或解释为正文已执行

#### Scenario: 后续调用尚未派发
- **WHEN** 前序调用因取消或副作用工具超时触发中止
- **THEN** 停止派发后续未启动调用，待已启动调用排空后为未执行调用保存配对结局，所有结果按模型声明顺序记录

#### Scenario: 并发池内乱序完成但按声明顺序落盘
- **WHEN** 同一 Step 包含多个并发安全且免审批的调用，且后声明的调用先于前声明的调用完成执行
- **THEN** 多个正文在不超过并发上限的前提下重叠执行，而 `tool/result` 事件严格按模型声明顺序提交落盘

#### Scenario: 并发池遇到独占调用时形成屏障
- **WHEN** 同一 Step 依次包含两个并发安全调用、一个独占调用与一个并发安全调用
- **THEN** 前两个调用可并发执行并全部按序落盘后，独占调用才单独执行；独占调用完成后第四个调用才启动

#### Scenario: 并发池中单个调用返回普通业务错误不强杀同池调用
- **WHEN** 并发池内有多个已启动的并发安全调用，其中某一个返回普通业务错误
- **THEN** 同池其他已在途调用继续完成结算，全部结果仍按模型声明顺序落盘

#### Scenario: 取消并发池时停止填充并排空在途调用
- **WHEN** 并发池运行期间收到取消信号，且队列中仍有未启动调用
- **THEN** 取消信号传播给所有在途调用，不再启动剩余调用，待在途调用排空并按声明序提交后，为未启动调用按序记录 `ABORTED_BEFORE_DISPATCH`

### Requirement: 工具能力声明与参数校验
工具 SHALL 声明输入 Schema、副作用类型、幂等支持、结果查询能力、审批策略、可选的超时时间以及可选的纯同步并发安全判断 `isConcurrencySafe`。未声明的副作用类型 SHALL 按未知处理；未显式声明省略超时时间的工具 SHALL 采用集中默认超时，显式省略超时时间的协作式工具 SHALL 依赖取消信号控制生命周期。未提供 `isConcurrencySafe`、判断返回非 `true`、判断抛错或入参校验失败的调用 SHALL 一律按独占执行处理。Harness SHALL 从工具注册信息取得策略，不允许模型覆盖。Harness SHALL 在审批与派发前解析并校验模型参数，不隐式转换类型。本地工具的对象默认拒绝未知字段，外部 MCP 工具按远端声明的输入 Schema 校验。

#### Scenario: 能力未知
- **WHEN** 工具未声明副作用类型且没有显式审批覆盖
- **THEN** 系统按未知类型处理并要求审批

#### Scenario: JSON 无法解析或参数无效
- **WHEN** 模型生成的 arguments 不是有效 JSON，或解析后不符合工具输入 Schema
- **THEN** 系统为原调用保存可区分解析或校验失败的配对错误，跳过该调用的操作登记、审批和执行。同批次后续调用可继续，模型可在下一 Step 修正参数

#### Scenario: 本地工具收到未知字段或错误类型
- **WHEN** 模型为严格对象传入未声明字段，或传入可转换但与声明类型不同的值
- **THEN** 系统拒绝参数，既不丢弃字段也不自动转换类型

#### Scenario: 外部 MCP 工具定义自己的输入规则
- **WHEN** Harness 接入外部 MCP 工具
- **THEN** 模型看到远端输入 Schema 中可由模型提供的字段，Harness 派发前按远端 Schema 校验完整参数，远端执行入口独立校验收到的参数

#### Scenario: 并发安全判断异常时安全降级为独占
- **WHEN** 工具的 `isConcurrencySafe` 抛出异常或返回非布尔 `true`
- **THEN** 调度器不使批次崩溃，将该调用安全降级为独占屏障执行

#### Scenario: 协作式工具省略硬截止超时
- **WHEN** 具备 `cooperative-exit` 取消保证的工具显式省略 `timeoutMs`
- **THEN** 派发器不为该调用设置默认短超时计时器，仅在收到取消信号时协作中止

### Requirement: 工具结果契约校验
系统 SHALL 在保存工具结果前校验其协议结构和已声明的输出 Schema。无输出 Schema 时仍 SHALL 校验协议结构。结果无效时 SHALL 为原调用保存契约错误，且不得将其视为工具确认未执行或有效成功。

#### Scenario: MCP 成功结果不符合声明的输出 Schema
- **WHEN** MCP 工具声明输出 Schema，但返回的结构化结果缺失或不符合该 Schema
- **THEN** 系统保存该调用的结果契约错误，不把无效数据作为成功结果交给模型

### Requirement: 成功值与展示内容的单向派生
自有结构化工具 SHALL 先返回并校验成功 value，再从已验证参数和值派生模型 content 及可选 presentationMeta，不接受相互独立的两份成功事实。外部 MCP SHALL 允许 content-only 成功，有结构化结果时在运行期保留并按已声明的输出 Schema 校验，不将文本伪装为业务值。只有成功结果 SHALL 能携带 concludeTurn。

#### Scenario: 自有工具返回无效值
- **WHEN** 成功候选 value 不符合输出 Schema
- **THEN** 不调用成功渲染、不发布成功结果，记录契约错误；不能据此认定工具没有产生效果

#### Scenario: 只有内容的 MCP 成功
- **WHEN** 外部 MCP 返回有效成功 content，未声明输出 Schema，也没有结构化结果
- **THEN** 接受 content-only 成功，不要求或伪造 value

#### Scenario: 成功渲染失败
- **WHEN** 值已校验但模型 content 或展示元数据派生失败
- **THEN** 保存 `INVALID_TOOL_OUTPUT` 工具失败。仅当相应派生成功时才可使用其输出，错误不得被解释为副作用已撤销

#### Scenario: 非成功结果携带结束意向
- **WHEN** 错误、超时、取消或未知候选结果携带 concludeTurn
- **THEN** 不据此产生成功的批次结束意向，该结局按其错误或中止规则处理

### Requirement: 工具结果与错误归一化
自有结构化工具的输出契约 SHALL 由输出 JSON Schema、模型内容转换函数 `render` 和可选的展示数据转换函数 `presentationMeta` 组成。Harness SHALL 用同一份已校验的业务值派生模型内容和展示数据。

内存工具结果 SHALL 以 `isError` 区分成功和失败。自有结构化工具成功分支 SHALL 携带已校验的 `value`。失败分支 SHALL 携带 `error.message`，可附 `error.info: { name, code }`。成功和失败均 SHALL 提供模型可见的 `content`，均可附展示用 `meta`。继承 `HarnessError` 的工具业务错误可提供稳定错误码，普通异常及策略拒绝可只提供说明文字。

#### Scenario: 输出契约失败
- **WHEN** 输出 Schema 校验、`render` 或 `presentationMeta` 失败
- **THEN** 以 `isError: true`、`INVALID_TOOL_OUTPUT` 和模型可见失败内容结算，不携带成功业务值

#### Scenario: 普通工具错误
- **WHEN** 工具抛出没有结构化分类的普通错误，或策略仅返回拒绝说明
- **THEN** 保存失败工具结果和模型可见说明，省略事件级结构化错误，不泄漏凭据或异常堆栈

### Requirement: 工具结算记录的字段
`tool/result.data` SHALL 保存 `turn`、`step`、可重放的 `message` 和已有的 `operationId`，以及可用的 `meta`、`error: { name, code }`。消息 SHALL 保存稳定 ID、工具来源与调用标识，结果块保存匹配的 `toolCallId`、`isError`、`content`。事件外层的 `sourceEventSeqs` SHALL 引用对应的 `tool/call`，尚未调度时引用 Assistant 声明，替换时引用当前工具结果。替换保留消息身份。持久投影省略原始业务 `value`、输出 Schema 及转换函数。

首版持久工具结果通过 `isError` 及可用的错误码表达结算，不要求 `outcome`、`reason` 或 `execution` 字段。重建模型历史 SHALL 使用已保存消息，展示数据 SHALL 不自动进入模型上下文。

#### Scenario: 参数校验失败时尚无操作标识
- **WHEN** 进入调度后参数校验失败，尚未生成操作
- **THEN** 按原调用保存 `isError: true` 和校验失败内容，省略 `operationId`，工具正文不执行

#### Scenario: 重放带展示数据的成功工具结果
- **WHEN** 自有文件更新工具成功结算并保存了模型内容和 diff 展示数据
- **THEN** 模型历史直接使用已保存消息，页面读取事件的 `meta`，普通持久结果中没有原始业务值，也不重新运行转换函数

### Requirement: 压力与超限恢复中的工具结果文本修剪
系统 SHALL 在自动压力达到阈值时、或 Provider 明确报告输入上下文超限后，扫描当前模型 surface 的工具结果。正常压力未达阈值时 SHALL 不因单条结果较大而主动修剪；手动 /compact SHALL 不执行该修剪。对单个结果的文本块合计超过 8192 个 Unicode 码点时，系统 SHALL 保留前 4096 和后 1024 个码点，中间使用 `[... tool result middle pruned ...]`。多文本块 SHALL 共用该预算，图片和其他非文本内容 SHALL 保留且保持原有相对顺序。最近的工具结果也 SHALL 参与扫描。

#### Scenario: 单条结果很大但总压力未达阈值
- **WHEN** 工具结果超过 8192 个码点，但正常 pre-step 压力仍低于阈值且没有 Provider 超限
- **THEN** 暂不修剪；若 Provider 随后明确报告输入超限，则不受压力阈值限制，直接尝试修剪

#### Scenario: 多块文本包含 emoji 和非文本内容
- **WHEN** 工具结果有多个文本块、emoji、图片和其他非文本内容，文本合计超过 8192 个 Unicode 码点
- **THEN** 按码点保留合计前 4096 和后 1024，中间插入修剪标记；非文本内容及相对顺序保留，不将 emoji 的 UTF-16 双单元误算成两个码点

#### Scenario: 修剪临界值及重复检查
- **WHEN** 文本合计恰为 8192 个码点，或先前修剪后的当前结果已低于该长度
- **THEN** 不再次替换，不增加修剪记录或替换代数

### Requirement: 工具结果修剪的事实保留与单轨批次提交
修剪 SHALL 只改变工具结果块中的模型可见 content，保留消息 ID、角色与工具来源、turn/step、callId、已有 operationId、isError、error 和 meta。系统 SHALL 记录 `compaction/prune` 所遮蔽的节点及修剪前估算 token 数，并紧邻追加完整替换 `tool/result`（来源引用原结果）。整组记录与替换 SHALL 通过 `Session.commitBatch()` 在单次底层事务中原子落盘后再安装进内存 surface、推进一次替换代数并按 `seq` 发布事件；原始结果保留在日志中，后续摘要失败不撤销已提交修剪。

#### Scenario: 修剪后摘要失败
- **WHEN** 修剪批次已通过 `Session.commitBatch()` 原子提交，后续历史摘要失败
- **THEN** 修剪后的模型内容继续生效，原始内容仍可从日志读取，工具执行事实及审批决定均保持不变

#### Scenario: 修剪批次检查点失败或事务回滚
- **WHEN** 修剪批次经 `Session.commitBatch()` 提交时底层存储事务失败并确认回滚
- **THEN** 数据库与内存均不暴露半个修剪批次，不更新 surface 或发布事件，当次提交直接报错并 fail-closed 阻止本轮后续摘要、业务模型与工具调用（调用次数为 0）；若回滚无法确认则写连接退役并持续拒绝后续写入

### Requirement: 审批绑定确切操作
参数通过校验后 SHALL 写入 `tool/operation`，保存调用键、`operationId`、`toolName`、`toolVersion` 与不可变的 `validatedArgs`。免审批的操作也 SHALL 写入此事件。审批 SHALL 绑定该操作的工具身份、定义版本和参数，执行时 SHALL 使用同一份绑定。

#### Scenario: 用户同意
- **WHEN** 用户批准仍有效的待审批操作
- **THEN** 系统仅执行该操作绑定的工具及参数，重复同意不重复调度

#### Scenario: 参数或工具定义变化
- **WHEN** 待执行操作的参数或工具定义与已批准内容不同
- **THEN** 原审批不适用，新操作使用新的标识并重新审批

#### Scenario: 拒绝或已取消后审批
- **WHEN** 用户拒绝审批，或在对应 Turn 已取消后提交同意
- **THEN** 工具不执行，本轮保持或进入相应终态

### Requirement: 工具执行前策略判断
参数校验并写入 `tool/operation` 后，`pre-execute` SHALL 根据可信工具策略返回 `allow`、`deny` 或 `ask`。只读工具 SHALL 默认允许，有副作用及能力未知的工具 SHALL 默认请求审批，工具配置可显式覆盖。`allow` 进入执行前检查点，`deny` 保存配对的拒绝结果，`ask` 进入审批流程。该判断由普通服务调用提供。

#### Scenario: 策略直接允许或拒绝
- **WHEN** `pre-execute` 返回 `allow` 或 `deny`
- **THEN** 两种情况均不请求审批。允许仍需通过执行前检查点及取消检查，拒绝保存原调用的结果且工具正文调用次数为零

### Requirement: 请求审批与持久化决定
当策略返回 `ask`，系统 SHALL 确认 `tool/operation` 和 `approval/asked` 均已通过 `Session.commit()` 落盘提交，再通过普通服务调用 `approval/request` 向审批渠道发起请求并等待答复。等待 SHALL 释放 Session 提交串行区，Turn 保持活动。系统 SHALL 经 `Session.commit()` 落盘 `approval/decided` 后才按决定继续。仅 `allowed-once` 可以进入工具派发，其余结局 SHALL 保存配对的错误或取消结果。用户明确拒绝 SHALL 结束本轮。

`approval/asked.data` SHALL 保存 `id`、`operationId`、`toolName`、`reason`，以及可用时的 `callId`。`approval/decided.data` SHALL 保存同一 `id`、`outcome` 和适用时的 `reason`。`outcome` 取 `allowed-once`、`rejected`、`cancelled` 或 `unavailable`。同一会话中每个审批 `id` 最多提交一个决定。

#### Scenario: 审批记录写入失败
- **WHEN** `approval/asked` 或 `approval/decided` 提交落盘失败并回滚
- **THEN** 失败事件不进入内存，前者不发起审批交互，后者不进入工具派发，两者的工具正文调用次数均为零

#### Scenario: 无可用审批渠道
- **WHEN** 持久化审批请求后发现没有可用审批渠道
- **THEN** 提交 `approval/decided`，其 `outcome` 为 `unavailable`，保存配对的工具错误且不执行工具

#### Scenario: 重复或迟到的答复
- **WHEN** 对已有持久化决定的审批再次提交答复
- **THEN** 保留该审批原决定，工具正文不会因重复答复再次执行

### Requirement: 审批答复的 HTTP 契约
审批答复 SHALL 以会话和审批 `id` 定位。服务端 SHALL 从已保存的审批取得绑定的 `operationId`。客户端可提交同意一次或拒绝。首次答复持久化后及同决定重发时 SHALL 返回 `200` 和已保存决定。相反决定、因取消或渠道不可用而关闭的审批 SHALL 返回 `409` 和已保存决定。审批不存在 SHALL 返回 `404`。对已有审批请求但因相应工具结果或 Turn 终态关闭且无已保存决定的审批，SHALL 返回 `409 { code: "approval_not_active" }`。

#### Scenario: 同意响应丢失后重复答复
- **WHEN** 同意已持久化，客户端重发同意
- **THEN** 返回 `200` 与原 `allowed-once` 决定，不追加第二条决定或重新触发派发

#### Scenario: 迟到答复与已有决定冲突
- **WHEN** 已保存同意后收到拒绝，或在审批取消后收到同意
- **THEN** 返回 `409` 与已有决定，原审批和执行结果保持不变

#### Scenario: 恢复后收到已关闭审批的答复
- **WHEN** 崩溃修复已结算关联工具或 Turn，只有原 `approval/asked`，旧页面提交答复
- **THEN** 返回 `409 { code: "approval_not_active" }`，工具正文调用次数保持不变

#### Scenario: 审批标识不存在
- **WHEN** 在指定会话中找不到对应审批
- **THEN** 返回 `404`，不创建审批或派发工具

### Requirement: 工具执行前持久化检查点
系统 SHALL 在工具正文执行前确认对应 assistant 调用、`tool/call` 与 `tool/operation` 均已通过 `Session.commit()` 完成落盘提交。需审批时还 SHALL 确认对应的 `approval/decided` 已落盘提交且为 `allowed-once`。上述任一提交失败 SHALL 直接阻止工具执行。落盘确认完成后 SHALL 再次检查取消，再通过原子状态门进入派发。

#### Scenario: 调度调用记录无法落盘
- **WHEN** 提交 `tool/call` 或 `tool/operation` 时底层存储失败回滚
- **THEN** 失败事件不进入内存，工具效果次数为零，不报告工具已执行

#### Scenario: 等待检查点时取消
- **WHEN** 等待 `tool/operation` 或 `approval/decided` 提交落盘期间用户取消，提交随后成功
- **THEN** 工具仍不执行，系统提交对应调用的 `ABORTED_BEFORE_DISPATCH` 取消结果；若在结果提交前崩溃，恢复根据持久调度记录补写 `TOOL_OUTCOME_UNKNOWN` 失败，不断定工具正文已执行

### Requirement: 按工具调用结算取消
系统 SHALL 原子协调取消与工具派发。取消成功阻止派发时，系统 SHALL 按原调用标识保存失败结果，错误码为 `ABORTED_BEFORE_DISPATCH`。调用已发出时 SHALL 发送取消请求，保留已确认的工具结果，取消等待且没有最终结果时保存 `ABORTED` 失败。多个调用 SHALL 分别结算，已确认结果保留并与原调用配对。

#### Scenario: 等待审批时用户取消
- **WHEN** 用户取消尚未获得派发资格的工具调用
- **THEN** 工具不执行，持久结果标明「用户取消，工具未执行」，下一轮模型可读取原调用及其取消结果

#### Scenario: 审批通过与取消竞争
- **WHEN** 审批通过与用户取消同时发生
- **THEN** 后端以原子状态转换结果为准。只有取消成功阻止派发才保存确认未执行，即使审批刚通过仍可在派发前取消

#### Scenario: 已派发工具的取消结果未确认
- **WHEN** 用户取消已发出的调用，但工具未确认停止或最终结果
- **THEN** 系统保存 `ABORTED` 工具失败，模型内容说明取消经过，不声称工具正文未执行

### Requirement: 稳定操作标识
Harness SHALL 为每个逻辑操作生成并持久化稳定的 operationId，并关联模型 toolCallId。相同操作的重复传输 SHALL 复用原标识；模型重新生成调用 SHALL 不被默认判定为原操作。幂等操作的相同标识 SHALL 绑定相同工具和参数。

#### Scenario: 模型生成新的相似调用
- **WHEN** 模型生成参数相同但无法确认属于原操作的调用
- **THEN** Harness 将其作为新操作处理，不声称已经通过参数相同实现去重

### Requirement: 工具端幂等合约
声明支持幂等的工具 SHALL 持久化操作记录，并原子地协调相同标识的执行；重复请求 SHALL 返回已有状态或结果，不重复产生效果；相同标识绑定不同工具或参数 SHALL 被拒绝。Harness SHALL 不将自身调用日志视为外部工具已具备幂等保证。

#### Scenario: 相同请求并发到达
- **WHEN** 相同 operationId 与相同参数的请求并发到达
- **THEN** 工具最多产生一次效果，其余请求取得已有执行状态或结果

#### Scenario: 已成功但响应丢失
- **WHEN** 工具已保存成功结果但响应丢失，随后通过合约验证再次发送原操作
- **THEN** 返回原成功结果且效果次数仍为一次；该验证不要求 Harness 自动重试

#### Scenario: 同一标识参数冲突
- **WHEN** 相同 operationId 携带不同参数再次请求
- **THEN** 工具返回冲突且不产生第二次效果

### Requirement: 工具批次结束意向
系统 SHALL 在当前 Step 的工具批次结算完毕后汇总成功结果中的 concludeTurn。明确的工具错误 SHALL 作为已知结局保存，已存在的成功结束意向仍然有效。用户取消、派发异常及副作用工具超时等中止条件 SHALL 优先按各自的规则结算。工具的结束意向跳过批次自身的模型续答，已接纳的用户引导仍 SHALL 由 Turn 驱动按 Inbox 和 Step 预算规则决定是否消费。

#### Scenario: 前序工具请求结束且后续工具明确失败
- **WHEN** 同一批次中工具 A 成功返回 concludeTurn=true，随后工具 B 返回明确错误
- **THEN** B 照常执行，A 的成功结果和 B 的错误均保存，Step 将结束意向交给 Turn 驱动，没有待用引导时不请求模型续答

#### Scenario: 请求结束后发生副作用工具超时
- **WHEN** 本批已有成功结果请求结束，但后续副作用工具超时且结果未知
- **THEN** 保存 `TOOL_TIMEOUT` 工具失败，Turn 按超时中止策略结算，不标记为工具批次正常完成

#### Scenario: 批次请求结束时已有引导
- **WHEN** 批次结算为结束意向，已有待用引导且同一 Turn 仍可继续
- **THEN** 原批次完整结算，后续 Step 消费引导，工具调用不因引导重试

### Requirement: 超时按副作用分类结算
只读工具超时 SHALL 保存 `TOOL_TIMEOUT` 失败及模型内容，允许在有限模型步数及只读超时预算内继续。有副作用或能力未知的工具在超时后无法确认最终结果时 SHALL 保存 `TOOL_TIMEOUT` 失败并结束本轮，不自动重试、不等待核实、不恢复执行；仅确认停止不能证明此前效果撤销。幂等或结果查询声明 SHALL 不改变此策略。

#### Scenario: 只读调用超时
- **WHEN** 只读工具超时且继续预算尚未耗尽
- **THEN** 模型收到明确超时结果，可选择继续；Harness 不自行重发原调用

#### Scenario: 只读超时预算耗尽
- **WHEN** 本轮只读超时次数达到配置上限
- **THEN** 本轮以明确预算耗尽原因结束，不再调用模型或工具

#### Scenario: 幂等写工具超时
- **WHEN** 声明支持幂等与状态查询的副作用工具超时且最终结果未确认
- **THEN** 调用保存 `TOOL_TIMEOUT` 失败，本轮结束，不查询状态、不自动重试、不继续其他工具

#### Scenario: 超时后迟到结果
- **WHEN** 本轮因副作用工具超时结束后收到迟到响应
- **THEN** 系统不自动恢复本轮，不在第一版将该响应作为核实结果推进后续执行

### Requirement: 执行边界与取消能力分离
工具执行位置与取消后退出保证 SHALL 分别由受信任注册信息提供，模型 SHALL 不可覆盖。MCP 调用 SHALL 默认按远程边界处理，包括 localhost 和本机子进程。只有明确保证取消后等待执行端退出的适配器 SHALL 能采用等待清理策略；本地位置本身 SHALL 不构成此保证。

#### Scenario: 本机 MCP 不保证停止
- **WHEN** 工具通过 localhost 或本机子进程 MCP 调用，适配器未保证取消后退出
- **THEN** 超时按停止等待策略处理，不因本机位置声称已停止或没有副作用

### Requirement: 超时与取消的资源收束
保证协作取消后退出的本地工具 SHALL 在超时或取消时传播信号，等待正文退出与清理再结算。远程或无此保证的工具 SHALL 传播取消并按等待预算停止等待，按已确认事实结算，不声称执行端已停止。确认停止 SHALL 不等同于副作用撤销；迟到回调 SHALL 不改变已结算结果或产生未处理异常。

#### Scenario: 本地工具正在清理
- **WHEN** 支持协作退出的本地工具已收到取消，但清理尚未完成
- **THEN** 系统继续等待，该 Turn 仍活动且拒绝新消息，不提前关闭其运行资源

#### Scenario: 远程取消没有停止确认
- **WHEN** 已派发远程调用收到取消请求，但无法确认停止或最终结果
- **THEN** 保存 `ABORTED` 失败及模型内容，不声称工具未执行，不自动重试
