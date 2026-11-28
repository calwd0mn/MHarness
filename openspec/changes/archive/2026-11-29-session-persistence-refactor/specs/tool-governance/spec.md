# Spec Delta

## ADDED Requirements

### Requirement: 工具结果修剪的事实保留与单轨批次提交
修剪 SHALL 只改变工具结果块中的模型可见 content，保留消息 ID、角色与工具来源、turn/step、callId、已有 operationId、isError、error 和 meta。系统 SHALL 记录 `compaction/prune` 所遮蔽的节点及修剪前估算 token 数，并紧邻追加完整替换 `tool/result`（来源引用原结果）。整组记录与替换 SHALL 通过 `Session.appendBatch()` 同步校验、安装到内存 surface、推进一次替换代数并保序入队，随后等待 `session.flush()` 检查点确认；原始结果保留在日志中，后续摘要失败不撤销已提交修剪。

#### Scenario: 修剪后摘要失败
- **WHEN** 修剪批次已通过 `session.flush()` 提交，后续历史摘要失败
- **THEN** 修剪后的模型内容继续生效，原始内容仍可从日志读取，工具执行事实及审批决定均保持不变

#### Scenario: 修剪批次检查点失败或事务回滚
- **WHEN** 修剪批次已在内存成对接受，但底层存储事务回滚导致 `session.flush()` 失败
- **THEN** 数据库不暴露半个修剪批次，完整批次保序保留在会话写缓冲队首，当次检查点直接报错并 fail-closed 阻止本轮后续摘要、业务模型与工具调用（调用次数为 0）；仅在确认原事务已完整回滚且底层故障恢复后，后续排空才按原序号完整落盘，若回滚无法确认则写连接退役并持续拒绝重放

## REMOVED Requirements

### Requirement: 工具结果修剪的事实保留与原子提交
**Reason**: 下线 `commitStaged` 先提交再发布的逆向暂存三态通道与 `pending-reconciliation` 存储阻塞机制，统一并入单轨 `Session.appendBatch + session.flush()` 写入路径。
**Migration**: 由本规格新增的 `Requirement: 工具结果修剪的事实保留与单轨批次提交` 承接修剪事实保留、成对批次安装与检查点 fail-closed 语义。
