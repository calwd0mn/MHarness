# Proposal

## Why

在方案 A（`refactor-assistant-stream-pipeline`）完成服务端内部职责解耦后，服务端与前端的 `follow` 实时流仍存在一层中间翻译：`AssistantStreamProjection` 需维护 `#toolIndices` 并将 `StreamChunk` 翻译为定制的 `AssistantChunk`、`activeAttempt.chunks` 与持久化 `assistant/message.data.stream` 割裂，导致前端无法获得块生命周期起止时刻（`block-start`/`block-end`）、精确毫秒时间戳（`time`）与 `usage`，难以支撑后续的块生命周期与精确计时可视化，也无法像 DeepSeek Harness（DSH）一样直接复用 `AssistantStreamAccumulator` 产出重连基线。

## What Changes

- **共享流式契约与在线编解码下沉 `@mharness/session/contracts`**：在 `packages/session/src/api/` 新增纯浏览器安全模块并经 `@mharness/session/contracts` 导出：`LlmFinishReason`、`StreamBlock`、`StreamChunk`、`TimedStreamChunk`、`AssistantStreamRecord` 及其 Zod schema，以及纯无副作用的 `AssistantStreamAccumulator` 和 `expandAssistantStream`。`apps/server` 与 `apps/web` 共用同一份类型与压缩/展开算法。
- **BREAKING — 统一 `follow` SSE 实时流帧与紧凑重连基线（对齐 DSH）**：
  - `snapshot.assistantStream.activeAttempt` 改为 `{ attemptId, turn, step, nextIndex, stream: AssistantStreamRecord[] }`（替代原 `chunks: AssistantChunk[]`）。
  - `assistant-stream` 的 `chunk` 帧改为 `{ type: "chunk", attemptId, revision, index, time, chunk: StreamChunk }`，透传全量 `StreamChunk`（含 `block-start`、`text-delta`、`reasoning-delta`、`tool-call-delta`、`block-end`、`usage`、`finish`）与权威接收毫秒 `time`；`start`/`end` 帧结构保持不变。
  - 移除旧的 `assistantChunkSchema` / `AssistantChunk` 投影类型与 `toolIndex` 映射。
- **简化服务端 `AssistantStreamProjection`**：移除 `StreamChunk -> AssistantChunk` 翻译与 `#toolIndices`，直接复用共享 `AssistantStreamAccumulator` 在线压缩重连基线，并保留 `#dirty` 冻结快照缓存；`AssistantStreamAttempt` 发出 `assistant/chunk` 时携带同一权威接收时间戳 `time`。
- **增量适配前端 `FollowController`（4C 结构化块状态）**：保留独立 `state.draft`、`view.ts`、`StreamFrameScheduler` 与 `settledNodeIds` 无闪烁交接管线；重连快照通过共享 `expandAssistantStream(active.stream)` 展开并校验条数 `=== active.nextIndex`；`Draft` 按 `block.index` 维护结构化 `blocks`（含 `index`/`type`/`startedAt`/`endedAt`/`closed` 与正文/推理/工具参数累积）、`firstTokenAt`、`usage` 及热路径 `text`/`reasoning`，彻底消除逐 token 数组的浅拷贝开销并为后续块生命周期与精确计时可视化打好数据基座。

## Capabilities

### New Capabilities

（无新增对外能力）

### Modified Capabilities

- `execution-streaming`: 将 `模型分片与聊天展示` 需求从二次投影（`AssistantChunk` + `toolIndex` + `activeAttempt.chunks`）升级为直接透传全量 `StreamChunk`（附 `time`）与紧凑流重连基线（`activeAttempt.stream`），前端按 `block.index` 消费并维护结构化块生命周期、精确时间戳与工具参数累积。

## Impact

- **共享契约包（`packages/session`）**：新增 `packages/session/src/api/assistant-stream.ts` 及单测；更新 `packages/session/src/api/follow.ts`、`packages/session/src/api/contracts.ts`、`packages/session/src/api/follow.test.ts`。
- **服务端（`apps/server`）**：更新 `apps/server/src/model/adapter.ts`、`apps/server/src/model/stream-types.ts`、`apps/server/src/agent/assistant-stream.ts`、`apps/server/src/agent/assistant-stream-projection.ts` 及其单测与验收测试。
- **前端（`apps/web`）**：更新 `apps/web/src/session/follow-controller.ts`、`apps/web/src/session/view.ts`（清理旧 `draft.chunks` 回退）、`apps/web/src/fixture.tsx` 及 `follow-controller.test.js` / `app.test.jsx` / `mcp-turn-acceptance.test.jsx` 等测试。
- **Non-Goals**：本次不新增前端块计时/轨迹 UI 展示组件（仅在 `Draft` 数据层就绪），不修改 `assistant/message` 与 `assistant/attempt` 持久化事件结构。
