# 单轨 SQLite WAL 持久化、投影分治与惰性确定性恢复

会话权威事件存储与目录元数据、运行期写缓冲及崩溃恢复原本耦合在单一存储实现中，导致核心包绑定 `node:sqlite`、压缩与修剪需要额外暂存通道及 `#storageBlocked` 封锁态、服务启动时全库扫描写打开历史会话。为此确立以下长期架构边界：

1. **核心契约零驱动与独立存储子包**：`@mharness/session` 仅定义异步 `SessionPersistence`、独立 `SessionProjectionStore`、后端无关契约测试套件及无损 JSONL 导入导出，保持零数据库驱动依赖；SQLite 实现迁入独立子包 `@mharness/session-sqlite`，采用 `WAL` + `synchronous = NORMAL` 同库异表（权威表 `mh_sessions` / `mh_events` 与非阻塞目录投影表 `mh_session_projections`）及数据库级单实例锁，对不兼容旧库结构 fail-fast 拒绝启动。
2. **单轨内聚写缓冲与回滚确认退役**：200ms 固定窗口写缓冲与目录投影节流协调器内聚于 `SessionHandle.bind(session, options?)`，修剪与压缩替换统一经 `Session.appendBatch` + `session.flush()` 提交，移除暂存通道、`#storageBlocked` 与 `pending-reconciliation`。写事务异常后依据连接 `isTransaction` 状态确认回滚（仍活动则显式 `ROLLBACK` 并校验，已自动回滚则直接保留连接），仅在回滚已确认后允许队首按原 `seq` 自愈重放；若显式回滚失败或仍无法确认退出事务，立即关闭并永久退役该写连接，禁止重放未确认批次。
3. **`O(1)` 惰性确定性恢复与冷观察缓存**：服务启动仅组合 `SessionPersistence.list()` 与 `SessionProjectionStore.list()` 重建目录，不扫描或写打开历史会话。离线中断恢复为完全确定性纯函数（复用持久前缀末尾 `time`、固定格式错误消息 ID），使冷 `follow` 按 `(sessionId, revision)` 有界 LRU 缓存返回逐字节一致的确定性中断配平视图（零写库、不预热 `ReActAgent`），并在 `AgentManager.load()` 按需落盘时无缝衔接；`GET /api/sessions/:sessionId` 与流式诊断导出 `GET /api/sessions/:sessionId/export` 则严格返回真实物理已提交前缀。

这一选择以显式 fail-fast 拒绝旧库和单实例写入约束换取了清晰的事务确定性、零驱动核心包边界、单轨无锁自愈与 `O(1)` 启动成本。将来接入其他关系型存储后端时，只需实现 `@mharness/session` 契约并通过同一套契约测试套件，无需改动领域模型或上层路由。

来源 `session-persistence-refactor`（归档于 `@openspec/changes/archive/2026-11-29-session-persistence-refactor/design.md`）。
