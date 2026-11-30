# Design

## Context

详见 `proposal.md` 的背景说明。当前实现沿用 ADR 0002 的 200ms 固定窗口写缓冲（`SessionWriter`），`Session.append()` / `Session.appendBatch()` 先修改内存并同步发布 `session/event`，再异步入队写缓冲，由调用方按需 `await session.flush()` 做持久化检查点。高频模型分片（`assistant-stream`）已完全纯内存推送且不落盘；落盘的均为低频结构化事件，底层为同机 SQLite WAL（并保留 `@mharness/session` 零驱动异步持久化契约）。

## Goals / Non-Goals

**Goals:**
- 将已绑定写句柄的 `Session` 在线写入切换为会话级异步串行 **Commit-Before-Publish**，使内存日志、`follow` 原始 `event` 流与持久化存储共享同一份已提交前缀。
- 消除 `SessionWriter` 200ms 写缓冲、失败队首滞留重放以及上层显式 `session.flush()` 执行检查点，降低后续 `add-session-inbox` 的协议与状态复杂度。
- 保留单写者 `ReActAgent` 模型、`SessionPersistence` 零驱动异步契约、`SessionProjectionCoordinator` 非阻塞目录投影、SQLite WAL 回滚确认/写连接退役以及冷 `follow` 确定性只读配平缓存。
- 保持 Web 端协议与 `FollowController` 零改动兼容。

**Non-Goals:**
- 不改变 `assistant-stream` token 增量的纯内存直推语义。
- 不在本变更中实现 `add-session-inbox`、空闲 Agent 驱逐策略或多实例水平扩展。
- 不改变 SQLite WAL 表结构或 JSONL 导入导出格式。

## Decisions

### 1. 会话级异步串行 `commit()` / `commitBatch()` 与无句柄纯内存兼容

- 在 `Session` 上引入会话级异步串行提交入口 `commit(candidate)` 与 `commitBatch(build)`，内部通过串行链（promise tail）保证同一会话同时只有一个提交在构建和落盘：
  1. 串行轮到本次提交时，基于当前内存日志与最新 `seq` 同步执行 `build(this.seq)`、构造不可变批次并完成全部校验（含 `surfaceOp`、工具配对、命令关联、修剪成对约束）；
  2. 若已绑定写句柄，调用底层 `await handle.appendCommitted(events)` 等待事务原子落盘；若落盘失败，直接向调用方抛出错误，**不修改内存 `#events`、`#surface`、`#listMetadata`，不发布 `session/event`**；
  3. 落盘确认后，同步将 `draft` 安装进内存，触发目录投影的非阻塞回调（`onCommitted`），并按 `seq` 同步向监听器发布 `session/event`。
- 未绑定写句柄的纯内存 `Session`（用于 `projectInterruptedSession` 只读配平、`fork` 准备阶段及纯内存单元测试）保留同步 `append()` / `appendBatch()`（同时 `commit()` / `commitBatch()` 也可直接本地兑现）；一旦通过 `handle.bind(session)` 绑定了写句柄，调用同步 `append()` / `appendBatch()` 立即抛错拒绝，防止绕过持久化直接改写在线会话。
- **放弃的备选方案**：强制所有 `Session` 构造都注入 `SessionHandle`（增加冷只读配平与 `fork` 准备的样板与写句柄伪造复杂度）。

### 2. 移除 `SessionWriter` 与 `Session.flush()`，收口句柄与后端屏障

- 移除 `packages/session/src/writer.ts`（200ms 定时写缓冲、暂停与队首滞留重放）及 `Session.flush()`。
- `ManagedSessionHandle.bind(session, options?)` 改为向 `Session` 绑定提交器（直接委托受保护的 `appendCommitted(events)`，并在提交成功后通知 `SessionProjectionCoordinator.recordCommitted(batch)`）。
- `ManagedSessionHandle.flush()` 在已绑定时等待当前在途提交队列排空后调用 `flushCommitted()`；在未绑定时仍支持空会话首次创建提交 header 与显式存储屏障。
- `ManagedSessionHandle.close()` 先拒绝新提交、等待当前在途提交完成，再冲刷关闭 `SessionProjectionCoordinator` 并释放底层写句柄。
- `SessionPersistence.flush()` 保留为捕获活跃已绑定写句柄、逐个等待在途提交并执行底层存储屏障（仍以 `AggregateError` 汇总失败）。
- **放弃的备选方案**：保留 `Session.flush()` 作为空操作兼容方法（容易遗留旧检查点思维，无法在编译期清点所有旧调用点）。

### 3. 单次提交失败的零污染回滚与写连接退役沿用

- 当 `handle.appendCommitted(events)` 抛出瞬时错误且底层已确认事务回滚（写连接未退役）时，内存 `Session` 保持原样、无队首滞留批次，会话继续保持干净可用，允许后续请求或同编号重试从原 `seq` 继续提交。
- 若底层显式 `ROLLBACK` 失败或无法确认退出事务，沿用 ADR 0002 的「写连接退役」机制：立即关闭并永久废弃写连接，后续一切 `commit` 直接 fail-closed 报错。
- **放弃的备选方案**：任意一次提交失败即强制卸载 `ReActAgent`（放弃了 Commit-Before-Publish 瞬时回滚零污染的优势）。

### 4. `ReActAgent.prompt()` 异步原子受理与并发同 `requestId` 合并

- `ReActAgent.prompt(request)` 改为异步方法，在确认空闲占用后通过单次 `await session.commitBatch(() => [turn/start, user/message])` 原子落盘两个事件，落盘成功后再启动后台 `runTurn` 并返回 `202 { accepted: true }`。这同时消除了此前「仅落盘 `turn/start` 而 `user/message` 未落盘」的半成品窗口。
- 在 `commitBatch` 尚未返回、事件尚未进入内存的窗口期，通过 `pendingPrompt: { requestId, promise }` 跟踪在途受理：
  - 并发到达的**同 `requestId`** 请求共享该 `promise`（落盘成功同返 `{ accepted: true }`，落盘失败同拒绝且清除 `pendingPrompt`，不占用该编号）；
  - 并发到达的**不同 `requestId`** 请求仍因忙碌返回 `409 { code: "agent_busy" }`。
- `ReActAgent.recordBusyCommand()` 改为在活动退出交接后调用 `await session.commitBatch(() => [command/run, command/done])`。

### 5. `AssistantStreamAttempt` 异步结算与 `model-turn` / `tools` / `approval` / `compaction` 简化

- `AssistantStreamAttempt.commit(persist)` 改为异步，等待 `await persist()`（即 `session.commit(...)`）落盘并发布 `event` 帧后，再发出 `assistant/end (outcome: committed, eventType, seq)`。若落盘失败，`session` 未被修改，`finally` 中的 `attempt.abandon()` 发出 `assistant/end (outcome: abandoned)`，前端 `FollowController` 清除未落盘草稿并展示 `agent/error`。
- `model-turn.ts`、`tools/batch.ts`、`approval/service.ts`、`compaction-lifecycle.ts`、`commit-tool-result-pruning.ts`、`commit-compaction-summary.ts`、`commands.ts` 全部改为 `await session.commit(...)` / `await session.commitBatch(...)`，移除冗余的执行前 `session.flush()` 检查点调用；每次提交成功本身即构成持久化边界。

### 6. 终态写入失败时的自动驱逐与 `follow` 收敛

- 当 Turn 的 `finally` 写入 `turn/end`（或独立压缩 `finally` 写入 `compaction/end`）本身因存储故障失败时：
  - 不向内存伪造未落盘的 `turn/end` / `compaction/end`（内存与数据库保持一致的未闭合前缀）；
  - 发出 `agent/error`（通知前端与目录执行失败）；
  - 触发 `ReActAgent` 故障退出并由 `AgentManager` 自动驱逐卸载该实例（从 `#entries` 移除、释放写句柄、不再接受新任务）；
  - 主动结束挂接在该故障 `ReActAgent` 上的既有 `follow` 订阅连接（`followSession` 感知故障卸载后结束流），触发前端按既有有界退避重连；重连时因 `AgentManager` 已无该实例，自动命中 `ColdFollowCache` 的确定性中断配平视图并收敛到闭合的 `interrupted` 终态。
- 目录投影 `SessionProjectionCoordinator` 保持非阻塞节流不变；由于 `turn/start`、`user/message` 落盘后才发布 `session/event`，目录的 `api-session/updated` 和 `api-session/activity` 也天然变为已落盘广播。

## Risks / Trade-offs

- **[Risk] 每次结构化事件提交增加一次 SQLite WAL 写入延迟** → 在同机 SQLite WAL（`synchronous = NORMAL`）下单次小事务通常 < 2ms，远小于网络 RTT 与 LLM 响应耗时；多条关联事件（如 `turn/start` + `user/message`、修剪成对事件、压缩成功三连事件、busy 命令两连事件）均通过 `commitBatch` 合并为单事务提交。
- **[Risk] 终态提交失败驱逐 `ReActAgent` 期间若有并发请求进入** → `AgentManager` 在驱逐释放写句柄前需正确协调 `#entries` 与 `#loading`，确保并发 `load()` 要么等待旧句柄释放后重新按需加载并执行确定性中断恢复，要么在短暂窗口报可重试错误，绝不出现双写者冲突。
- **[Risk] 既有测试大量同步调用 `session.append()` 与 `session.flush()`** → 纯内存单元测试继续可用同步 `append()`；绑定了写句柄的测试与服务端集成测试集中迁移为 `await session.commit()` / `commitBatch()` 并移除过时的 200ms 写缓冲与队首滞留测试，替换为 Commit-Before-Publish、并发 `requestId` 在途合并、终态失败驱逐与冷配平重连测试。

## Migration Plan

- 仅涉及后端与共享 `@mharness/session` 包，无数据库 Schema 变更，无需数据迁移，Web 前端无需协议改动。
- 归档本变更时新增 **ADR 0004** 记录 Single-Writer Actor + Commit-Before-Publish 决策，并注明部分取代 ADR 0002 第 2 条（写缓冲与队首滞留重放部分），保留 ADR 0002 原文。
