# Proposal

## Why

MHarness 是服务器后端与浏览器前端分离的 C/S 架构，高频模型分片（`assistant-stream`）本身纯内存推送不落盘，需要持久化的均为低频结构化事件。当前沿用本地桌面应用模式的「内存优先 + 200ms 写缓冲 + 先推 SSE 再按需 `flush()`」在 C/S 场景下会制造内存与持久化两套真相，导致 HTTP 写接口落盘失败时无法回滚已进入内存的事件，并迫使后续 `add-session-inbox` 等能力引入 `committedCursor` 等复杂对账协议。将结构化事件写入切换为 **Single-Writer Actor + Commit-Before-Publish**，可在保持单写者串行简洁性的同时统一权威事实来源。

## What Changes

- **BREAKING**：将已绑定写句柄的 `Session` 在线写入切换为会话级异步串行 **Commit-Before-Publish**（`commit()` / `commitBatch()`），先校验构建不可变批次并经 `handle.append()` 落盘确认，再原子安装进内存日志、surface 与目录投影并发布 `session/event` 通知；未绑定句柄的纯内存 `Session` 保留本地追加能力，已绑定写句柄后禁止绕过存储直接同步 `append`。
- **BREAKING**：移除 `SessionWriter`（200ms 固定窗口写缓冲与失败队首滞留重放）及 `Session.flush()` 执行检查点；保留 `SessionHandle.flush()`（空会话头提交与显式存储屏障）和 `SessionPersistence.flush()`（等待活跃提交完成后执行底层屏障）。
- 明确单次提交失败（事务已确认回滚）时失败事件不进入内存、会话保持干净可继续接收后续提交；写连接退役（回滚未确认）继续永久 fail-closed 拒绝后续写入。
- 将 `ReActAgent.prompt()` 改为异步原子提交 `[turn/start, user/message]` 落盘后返回 `202 { accepted: true }`，并通过在途 `pendingPrompt` 合并并发同 `requestId` 请求。
- 将 `AssistantStreamAttempt.commit()` 改为异步等待结算事件落盘并发布 `event` 帧后再发 `assistant/end (outcome: committed)`，落盘失败时发布 `assistant/end (outcome: abandoned)`；`assistant-stream` token 增量继续保持纯内存直推。
- 当 Turn 或独立压缩 `finally` 块写入终态（`turn/end` / `compaction/end`）失败时，不伪造未落盘终态，发出 `agent/error` 后自动停止并从 `AgentManager` 驱逐该 `ReActAgent`（释放写句柄），同时主动结束既有 `follow` 连接以触发前端重连命中 `ColdFollowCache` 的确定性中断配平视图。
- 保持 `SessionProjectionCoordinator` 非阻塞节流不变，将挂接点从 `SessionWriter.onCommitted` 迁至 `ManagedSessionHandle` 的提交成功回调；归档时新增 ADR 0004 说明对 ADR 0002 第 2 条的部分取代。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `agent-execution`：会话在线写入切换为 Commit-Before-Publish、移除 200ms 写缓冲与 `Session.flush()` 检查点、`prompt` 异步原子受理与并发同编号合并、终态写入失败自动驱逐与单轨恢复语义。
- `execution-streaming`：实时 `follow` 原始 `event` 帧与持久历史统一为已提交前缀、`assistant/end` 等待结算事件落盘、故障驱逐主动结束连接以重连收敛至冷配平视图、目录非空与活动广播基于已提交事件。
- `tool-governance`：工具调度、操作、审批、结果及工具结果修剪改为直接原子提交（Commit-Before-Publish），不再依赖独立的执行前 `session.flush()` 检查点或旧暂存隔离条款。

## Impact

- `packages/session`：`Session`、`ManagedSessionHandle`、移除 `SessionWriter`、持久化与契约测试。
- `apps/server`：`ReActAgent`、`AgentManager`、`model-turn`、`assistant-stream`、`commands`、`approval`、`tools`、`compaction`、`follow`、`directory` 及测试。
- `apps/web`：无需协议或代码改动，既有 `FollowController` 与有界退避重连自动兼容。
- 后续变更：`openspec/changes/add-session-inbox` 将在本变更落地后基于新的 Commit-Before-Publish 底座精简修订。
