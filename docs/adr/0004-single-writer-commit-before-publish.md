# Single-Writer Actor 与 Commit-Before-Publish 在线持久化边界

MHarness 是前后端分离的 C/S 架构，高频模型分片（`assistant-stream`）已采用纯内存直推而不落盘，需要持久化的均为低频结构化事件。此前沿用本地桌面应用模式的 200ms 固定窗口写缓冲（`SessionWriter`）与「先改内存、先推 SSE、再按需 `Session.flush()`」会在 C/S 场景下制造内存与数据库两套真相，导致写盘失败时无法回滚已进入内存的事件，并迫使后续 `Inbox` 等能力引入复杂的未提交游标对账。为此确立以下长期架构边界（**部分取代 `@docs/adr/0002-single-track-wal-persistence-and-lazy-recovery.md` 第 2 条中的 200ms 写缓冲与队首滞留重放部分**，保留 ADR 0002 原文与其余条款）：

1. **会话级异步串行 Commit-Before-Publish**：已绑定写句柄的在线 `Session` 移除 `SessionWriter`（200ms 定时缓冲）与 `Session.flush()`，所有结构化事件必须经会话级异步串行 `commit()` / `commitBatch()` 先在串行边界内完成构建与全量校验，再经 `ManagedSessionHandle` 原子落盘确认，随后才安装进内存日志、`surface`、非阻塞目录投影并同步发布 `session/event`。底层事务确认回滚时直接向调用方抛错，内存零污染且无队首滞留批次，允许后续请求从原 `seq` 继续提交；显式回滚无法确认时沿用 ADR 0002 的写连接退役机制永久 fail-closed。未绑定写句柄的纯内存 `Session` 保留同步 `append()` / `appendBatch()` 供只读配平、分支准备与隔离测试使用，一旦绑定写句柄则立即拒绝同步追加。
2. **原子受理、异步结算与单轨执行**：`ReActAgent.prompt()` 通过单次 `commitBatch([turn/start, user/message])` 原子落盘后再启动 Turn 并返回 `202 { accepted: true }`，在落盘窗口期以 `#pendingPrompt` 合并并发同 `requestId`、拒绝不同 `requestId`（`409 agent_busy`）；`AssistantStreamAttempt.commit()` 异步等待结算事件落盘并发布 `event` 帧后再发 `assistant/end (committed)`，失败则由 `abandon()` 发 `assistant/end (abandoned)`；模型驱动、工具调度/审批与压缩链路统一使用 `await session.commit()` / `commitBatch()`，不再维护散落的 `session.flush()` 检查点。
3. **终态提交失败自动驱逐与冷配平收敛**：当活动 Turn 或独立维护压缩在收尾提交终态事件（`step/end`、`turn/end`、`compaction/end`）本身持久化失败时，绝不向内存伪造未落盘终态，也不在未闭合子范围之上误写外层 `turn/end`；系统立即封住新任务准入、活动 Turn 发布 `agent/error` 后从 `AgentManager` 同步摘除实例并经 `#evicting` 协调安全释放写句柄（并发 `load()` 等待旧写句柄释放避免 `OwnershipConflictError`），同时主动结束挂接在其上的既有 `follow` 连接，触发客户端按既有有界退避重连命中 `ColdFollowCache` 的确定性 `interrupted` 配平视图，并在存储恢复后按需加载自愈。

这一选择以「每次结构化事件提交增加同机 SQLite WAL 单次小事务延迟（通常 < 2ms，多条关联事件合并为 `commitBatch`）」换取了内存日志、实时 `follow` 与物理已提交前缀的单一权威事实来源，保持 Web 端协议零改动兼容，并为后续 `add-session-inbox` 省去了未提交游标对账复杂度。

来源 `session-commit-before-publish`（归档于 `@openspec/changes/archive/2026-11-30-session-commit-before-publish/design.md`）。
