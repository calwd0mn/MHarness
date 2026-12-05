# Proposal

## Why

当前 `apps/server/src/agent` 中的实时流与持久化链路存在明显的职责耦合：`ReActAgent.#publish` 同时承担了错误旁路分发、`StreamChunk -> AssistantChunk` 协议翻译、`#toolIndices` 状态映射、重算 `nextIndex`、`#revision` 管理与重连草稿缓冲；`BlockAssembler` 同时承担内容组装、严格 `PROTOCOL` 校验与发布门控布尔返回；`AssistantStreamAccumulator` 写入时不压缩、读取时全量 `structuredClone` 再折叠；`AssistantStreamAttempt` 公开暴露内部成员且维护了下游完全丢弃的 `#index`。需要参考 DeepSeek Harness（DSH）的清晰分层，在不破坏前端与 `follow` SSE 协议的前提下，彻底理顺服务端实时流与持久化链路职责，并为后续前后端流协议统一（方案 B）铺平边界。

## What Changes

- **在线增量压缩 `AssistantStreamAccumulator`**：将 `AssistantStreamAccumulator` 升级为 DSH 风格的在线无损增量压缩实现（`text-chunks` / `reasoning-chunks` / `tool-call-chunks` / `chunk`，使用绝对毫秒 `time0` + 相邻增量 `dt[]` + `texts[]`/`args[]`），去除双份原始数组与读时全量 `structuredClone`，并配套提供无损展开函数 `expandAssistantStream`；旧历史记录继续按原值读取。
- **拆分 `BlockAssembler` 与 `StreamProtocolValidator`**：`BlockAssembler` 回归纯内容块组装器（`push(chunk): void`，容错收集块并静默忽略已关闭块迟到分片）；新增独立 `StreamProtocolValidator`（`validate(chunk): "accept" | "ignore-closed"`，违规抛 `LlmError("PROTOCOL")`），由 `AssistantStreamAttempt`、`compaction-lifecycle.ts` 与 `pi-ai/stream.test.ts` 显式组合使用，继续守住“可安全序列化非法分片先入 `accumulator` 留存诊断，再触发 `PROTOCOL`”的不变量。
- **抽离独立 `AssistantStreamProjection` 并瘦身 `ReActAgent`**：新增 `AssistantStreamProjection` 独占 `#revision`、`#active`、`#toolIndices`、`StreamChunk -> AssistantChunk` 翻译及带 `dirty` 缓存的只读 `snapshot()`；`AssistantStreamAttempt` 私有化 `accumulator`/`assembler`、移除未使用的 `#index`，仅发射纯内部生命周期帧（`start` / `chunk` / `end`），由投影层统一分配对外 `revision` 与投影后 `index`。
- **一步到位拆分 `ModelTurnContext` 通道并收口 `model-turn.ts`**：移除 `ExecutionNotice` 联合类型，将 `ModelTurnContext` 拆分为 `publishStream` 与 `reportError`；通过 `AssistantStreamAttempt` 只读访问器（`content`、`toolCalls`、`text`、`usage`、`completeTools`、`stream`）收口 `model-turn.ts` 并清理 `overflowRetries` 分支中多余的 `attempt.abandon()`；严格保持现有异步 `Commit-Before-Publish`（ADR 0004）与取消/截断/失败结算语义不变。
- **Non-Goals & 后续路线图（方案 B）**：本次不修改前端代码与 `follow` SSE 协议（`AssistantChunk` / `toolIndex` / `activeAttempt.chunks` 保持零改动），也不变更取消落盘语义。待本次变更归档后，**方案 B** 将单独立项：统一前后端 `follow` 帧直传 `StreamChunk`，并让投影层直接复用 `AssistantStreamAccumulator` 作为重连紧凑流基线。

## Capabilities

### New Capabilities

（无新增对外能力）

### Modified Capabilities

- `agent-execution`: 明确 `AssistantStreamAccumulator` 采用 DSH 风格在线无损增量压缩记录（`text-chunks` / `reasoning-chunks` / `tool-call-chunks` / `chunk`、`time0 + dt[]`）及无损展开契约，并保留旧格式混存兼容与非法分片诊断留存不变量。

## Impact

- **服务端 Agent 核心**：`@apps/server/src/agent/assistant-stream.ts`、新增 `@apps/server/src/agent/assistant-stream-projection.ts`、`@apps/server/src/agent/react-agent.ts`、`@apps/server/src/agent/model-turn.ts`、`@apps/server/src/agent/compaction-lifecycle.ts`。
- **服务端单测**：`@apps/server/src/agent/assistant-stream.test.ts`、`@apps/server/src/agent/unified-stream.test.ts`、`@apps/server/src/agent/model-turn.test.ts`、`@apps/server/src/agent/react-agent.test.ts`、`@apps/server/src/agent/compaction-lifecycle.test.ts`、`@apps/server/src/agent/deepseek-turn.test.ts`、`@apps/server/src/agent/model-replay.test.ts`、`@apps/server/src/agent/model-turn-conclude.test.ts`、`@apps/server/src/agent/model-turn-timeout.test.ts`、`@apps/server/src/model/providers/pi-ai/stream.test.ts`。
- **零影响范围**：`packages/session` 契约与数据库 schema、`apps/server/src/session/follow.ts`、`apps/web` 全量代码均无需改动。
