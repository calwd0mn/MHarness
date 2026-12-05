# Spec Delta

## MODIFIED Requirements

### Requirement: 活跃回答草稿恢复

快照 SHALL 包含会话 ID、`inheritedEventCount`、完整原始事件前缀、游标和 Assistant 实时基线。有活动 Attempt 时 SHALL 提供其 ID、Turn、Step、与持久化同构的无损紧凑流前缀 `stream`（`AssistantStreamRecord[]`）和 `nextIndex`。`nextIndex` SHALL 等于无损展开 `stream` 后的分片条数。安装快照和消费增量时 SHALL 校验事件顺序、实时版本、Attempt 身份和分片顺序。

#### Scenario: 切回仍在生成的会话
- **WHEN** 用户切离正在生成回答的会话，后端生成更多文本后用户切回
- **THEN** 页面展开快照中的 `activeAttempt.stream` 恢复当前草稿，后续增量按分片序号接续，结算后只显示一条正式回答

#### Scenario: 快照截点前后都有更新
- **WHEN** 建立订阅时，快照截点前后均产生 Session 事件或 Assistant 实时帧
- **THEN** 截点前的数据由快照代表，截点后的更新有序跟随

#### Scenario: 客户端收到序号或实时帧不匹配
- **WHEN** 客户端发现事件序号缺口、实时版本缺口、快照展开条数与 `nextIndex` 不一致，或 Attempt 的身份、范围、分片序号、结束序号不匹配
- **THEN** 当前有效代次保留画面并在关闭连接前失效，按有界退避重新 follow，以合法全量快照原子替换窗口

### Requirement: Attempt 实时帧
每次业务模型请求 SHALL 拥有 Agent 生命周期内唯一的 `attemptId`。对外实时帧 SHALL 按实际发布顺序分配连续递增的 `revision`。`start`、`chunk`、`end` 均携带两者，`start` 和 `end` 还携带 `turn`、`step`，`chunk` 还携带权威接收毫秒 `time` 与原始 `StreamChunk`。取得异步流对象并检查取消后，读取首个模型分片前发送 `start`。草稿的 `chunk.index` 从 0 开始，按经执行层校验通过的全量 `StreamChunk` 连续递增，`end.index` 等于已发送分片数。每次 `start` 后均有对应 `end`，包括零分片。发出 `end` 后停止该次增量。压缩摘要不作为业务实时回答发布。

#### Scenario: 按序交付模型增量
- **WHEN** Attempt 发出 `start` 后产生两个通过校验的 `StreamChunk`
- **THEN** 两个 `chunk` 的 `index` 分别为 0、1 且携带权威接收毫秒 `time`，随后 `end.index` 为 2，实时 `revision` 连续

#### Scenario: 内部事件穿插在草稿分片之间
- **WHEN** 统一流在增量之间交付内容块边界（`block-start`/`block-end`），或在结尾交付 `usage` 与 `finish`
- **THEN** 实时订阅与快照活动草稿 `activeAttempt.stream` 均按同一全量 `StreamChunk` 序列推进，`revision`、`chunk.index`、`end.index` 及快照 `nextIndex` 均计入所有已透传的 `StreamChunk`

#### Scenario: 开始发布之前的失败或取消
- **WHEN** 输入准备或持久化检查点失败、取得流对象时同步抛错，或在 `start` 前已取消
- **THEN** 此次尝试没有实时 `start`、`chunk` 或 `end` 帧。若已发出 `start`，即使首个 chunk 前停止，也发送对应 `end`

### Requirement: 模型分片与聊天展示

SSE SHALL 在 `assistant-stream` 中直接透传经执行层校验的全量 `StreamChunk`（含 `block-start`、`text-delta`、`reasoning-delta`、`tool-call-delta`、`block-end`、`usage`、`finish`）并附带权威接收毫秒 `time`，活动草稿快照 `activeAttempt.stream` SHALL 使用与持久化同构的无损在线紧凑流记录（`AssistantStreamRecord[]`），不再进行 `AssistantChunk` 二次投影或 `toolIndex` 重映射。Web SHALL 使用共享的无损展开能力还原活动草稿快照并校验展开条数与 `nextIndex` 一致，按内容块 `index` 分别处理正文、reasoning 与工具参数累积，在草稿数据层维护结构化块生命周期（含块起止毫秒、闭合状态）、首字时间与最新 `usage`；reasoning 可折叠或隐藏。工具卡片和结算正文仍从原始持久化事件派生。

#### Scenario: 模型生成工具参数
- **WHEN** 模型在正文、推理等内容块之后按块 `index` 依次发出 `block-start`、`tool-call-delta` 与 `block-end`
- **THEN** SSE 直接透传对应的 `StreamChunk` 与接收毫秒 `time`，Web 数据层按块 `index` 校验工具标识一致性并累积参数与块起止时间，页面保留忙碌提示，直到 `tool/call` 到来才建立工具卡片

#### Scenario: 重连恢复活跃流紧凑快照
- **WHEN** 客户端在模型流式生成正文、推理与工具参数期间断线重连，收到携带 `activeAttempt.stream` 与 `nextIndex` 的 `snapshot`
- **THEN** Web 展开紧凑流并校验条数等于 `nextIndex`，准确恢复正文、reasoning、各内容块起止时间与工具参数累积态，并无缝衔接后续带递增 `index` 与 `revision` 的实时 `StreamChunk` 帧

#### Scenario: 成功消息含 reasoning 或只有工具声明
- **WHEN** Assistant 消息带 reasoning 块，或内容仅包含工具调用声明
- **THEN** 前者可从正式消息恢复独立的 reasoning 展示，后者只保留调用关联数据
