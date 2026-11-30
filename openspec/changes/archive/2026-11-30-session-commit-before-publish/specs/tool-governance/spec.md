# Tool Governance Delta

## MODIFIED Requirements

### Requirement: 工具结果修剪的事实保留与单轨批次提交
修剪 SHALL 只改变工具结果块中的模型可见 content，保留消息 ID、角色与工具来源、turn/step、callId、已有 operationId、isError、error 和 meta。系统 SHALL 记录 `compaction/prune` 所遮蔽的节点及修剪前估算 token 数，并紧邻追加完整替换 `tool/result`（来源引用原结果）。整组记录与替换 SHALL 通过 `Session.commitBatch()` 在单次底层事务中原子落盘后再安装进内存 surface、推进一次替换代数并按 `seq` 发布事件；原始结果保留在日志中，后续摘要失败不撤销已提交修剪。

#### Scenario: 修剪后摘要失败
- **WHEN** 修剪批次已通过 `Session.commitBatch()` 原子提交，后续历史摘要失败
- **THEN** 修剪后的模型内容继续生效，原始内容仍可从日志读取，工具执行事实及审批决定均保持不变

#### Scenario: 修剪批次检查点失败或事务回滚
- **WHEN** 修剪批次经 `Session.commitBatch()` 提交时底层存储事务失败并确认回滚
- **THEN** 数据库与内存均不暴露半个修剪批次，不更新 surface 或发布事件，当次提交直接报错并 fail-closed 阻止本轮后续摘要、业务模型与工具调用（调用次数为 0）；若回滚无法确认则写连接退役并持续拒绝后续写入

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

### Requirement: 工具执行前持久化检查点
系统 SHALL 在工具正文执行前确认对应 assistant 调用、`tool/call` 与 `tool/operation` 均已通过 `Session.commit()` 完成落盘提交。需审批时还 SHALL 确认对应的 `approval/decided` 已落盘提交且为 `allowed-once`。上述任一提交失败 SHALL 直接阻止工具执行。落盘确认完成后 SHALL 再次检查取消，再通过原子状态门进入派发。

#### Scenario: 调度调用记录无法落盘
- **WHEN** 提交 `tool/call` 或 `tool/operation` 时底层存储失败回滚
- **THEN** 失败事件不进入内存，工具效果次数为零，不报告工具已执行

#### Scenario: 等待检查点时取消
- **WHEN** 等待 `tool/operation` 或 `approval/decided` 提交落盘期间用户取消，提交随后成功
- **THEN** 工具仍不执行，系统提交对应调用的 `ABORTED_BEFORE_DISPATCH` 取消结果；若在结果提交前崩溃，恢复根据持久调度记录补写 `TOOL_OUTCOME_UNKNOWN` 失败，不断定工具正文已执行
