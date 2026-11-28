# 用实例内目录通知与全量快照恢复会话目录

同一后端实例的多个窗口需要同步已提交会话的目录状态。权威会话头与事件日志由 `SessionPersistence` 负责持久化，目录检查点由独立的 `SessionProjectionStore` 非阻塞维护，目录实时通知使用实例内递增版本（`revision`）。普通空会话创建与分支创建均在持久化提交确认后，统一经 `SessionStore` 触发 `session/created` 驱动 `api-session/added` 广播，不再提前注册未提交临时项，也不存在 `503 session_creation_unknown` 或 `api-session/removed (reason: "creation-failed")` 撤回路径。窗口先订阅通知，收到 `api-session/ready` 后再读取完整目录快照，按快照覆盖的版本接续其后的通知。通知缺号、连接断开或实例重启时，窗口重新取得快照。

这一选择将恢复成本放在全量读取上，省去了持久化通知回放及其与会话提交的协调；同时通过独立投影存储和确定性提交边界解耦了目录冷读与核心事件日志。版本的有效范围是当前实例。将来如果多个实例要共同提供一份目录，需要重新确定版本和通知的归属。

来源 `@openspec/changes/archive/2026-11-27-restore-sessions-from-server/design.md:113`；已按 `session-persistence-refactor` 演进更新。
