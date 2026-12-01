# 基于会话事件日志的 Inbox 持久化与 Step 边界步间引导

MHarness 需要在保持「同会话最多一个活动 Turn」与 `Commit-Before-Publish`（ADR 0004）单一事实来源的前提下，支持运行中排队输入、行内编辑/移除、步间引导（Steering）以及跨窗口/跨重启幂等恢复。为此确立以下长期架构边界：

1. **会话事件日志作为 Inbox 唯一事实来源**：普通文本输入统一经 `POST /api/sessions/:sessionId/messages` 落盘 `agent/inbox/spliced`（`enqueue`）进入 `next-turn` 队列，空闲与运行态共用同一 `202 { accepted: true }` 受理路径；单条编辑、移除、引导经 `POST /api/sessions/:sessionId/inbox/:itemId/actions` 以会话内唯一的 `operationId` 落盘 `agent/inbox/spliced`；热路径通过 `SessionInbox` 内存投影维护队列顺序与 `requestId`/`operationId` 回执，冷恢复仅从本会话自有事件（`seq >= inheritedEventCount`）折叠，子会话不继承父队列或回执。
2. **会话级串行裁决与 Step 边界原子领取**：入队、队列变更、首批领取、步间引导领取、终态提交及 `step/end` 故障封闭共享同一 `ReActAgent` 串行边界。首批领取在同一 `commitBatch()` 中原子提交 `turn/start`、`claim` 与 `user/message`；后续 Step 在 `pre-step` 前原子领取 `next-step` 引导，并将「是否有引导续步」与「实际领取」合并为一次串行裁决，确保取消、移除或预算耗尽不会触发无输入的额外模型调用。
3. **停驻队列、故障隔离与显式唤醒**：手动停止（保留未领取队列）、首次领取回滚（会话 `follow` 发一次 `turn: null` 的 `agent/error`、不广播目录错误）、终态提交失败驱逐以及 SQLite 写连接退役卸载后，未领取条目均保持原位停驻；读历史、重连或同编号重试均不自动唤醒，由后续成功提交的新普通消息显式唤醒且旧队首优先领取。前端仅在 `follow` 处于 `ready` 权威快照态时对本地队列操作执行闭世界对账，并在调用 React `setState` 前同步更新用于异步守卫的 `ref`。

这一选择放弃了进程内临时队列（重启即丢）与独立队列数据表（需跨表分布式事务协调），以「复用既有会话日志与提交批次」换取了入队/领取原子性、与 `follow` 游标天然对齐、首次入队即驱动目录可见性及端到端幂等收敛。

来源 `add-session-inbox`（归档于 `@openspec/changes/archive/2026-12-01-add-session-inbox/design.md`）。
