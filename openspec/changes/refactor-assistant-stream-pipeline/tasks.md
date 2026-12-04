# Tasks

## 1. 流式核心组件拆分与在线压缩（Batch `b1`）

- [x] 1.1 在 `apps/server/src/agent/assistant-stream.ts` 中将 `AssistantStreamAccumulator` 升级为 DSH 风格在线增量压缩实现（`text-chunks` / `reasoning-chunks` / `tool-call-chunks` / `chunk`，绝对毫秒 `time0` + `dt[]`，移除双份原始数组），配套实现 `expandAssistantStream` 无损展开与严格校验函数并维护中文 JSDoc；新增单元测试覆盖连续同类合并、属性变化/非法空标识降级为单条 `chunk`、安全整数时差边界与无损往返还原，同步更新 `apps/server/src/agent/unified-stream.test.ts` 与 `apps/server/src/agent/model-turn.test.ts` 中的紧凑流结构断言，验证旧新格式混存历史读取与相关单测全绿。
- [x] 1.2 在 `apps/server/src/agent/assistant-stream.ts` 中将 `BlockAssembler` 纯化为无协议抛错、无发布门控返回值的纯内容块组装器（`push(chunk): void`），新增独立 `StreamProtocolValidator`（`validate(chunk): "accept" | "ignore-closed"`，违规抛 `LlmError("PROTOCOL")`），并在 `AssistantStreamAttempt.push` 中显式按 `accumulator.push` → `validator.validate` → `assembler.push` 串联（守住非法分片先入诊断流再抛 `PROTOCOL` 的不变量）；同步更新 `apps/server/src/agent/compaction-lifecycle.ts` 与 `apps/server/src/model/providers/pi-ai/stream.test.ts` 显式组合两者，补充校验器与组装器单元测试并运行服务端流式、压缩及 `pi-ai` 回归测试全绿。

## 2. 独立流投影层抽离、`ReActAgent` 瘦身与 `ModelTurnContext` 通道拆分（Batch `b2`）

- [x] 2.1 新增 `apps/server/src/agent/assistant-stream-projection.ts`（`AssistantStreamProjection`），独占 `#revision`、`#active`、`#toolIndices`、`StreamChunk -> AssistantChunk` 投影翻译及带 `#dirty` 缓存的不可变 `snapshot()`，同步维护中文 JSDoc；新增独立单元测试覆盖 `start`/`chunk`/`end` 序列、稀疏 `block.index` 到稠密 `toolIndex` 映射、非展示分片不递增 `revision`、`dirty` 缓存引用稳定性与冻结不可变性并运行通过。
- [x] 2.2 收口 `apps/server/src/agent/assistant-stream.ts` 中的 `AssistantStreamAttempt`（私有化 `#accumulator`/`#validator`/`#assembler`、移除未使用的 `#index`、提供只读访问器 `content`/`toolCalls`/`text`/`usage`/`finish`/`completeTools`/`stream`），将 `apps/server/src/agent/model-turn.ts` 的 `ModelTurnContext` 一步到位拆分为 `publishStream` 与 `reportError`（移除 `ExecutionNotice`）并清理 `overflowRetries` 分支多余的 `attempt.abandon()`，重构 `apps/server/src/agent/react-agent.ts` 委派 `AssistantStreamProjection` 移除 `#publish`/`#revision`/`#active`/`#toolIndices`；同步更新 `apps/server/src/agent/` 下受影响的 7 个内部单测文件并运行通过。
- [x] 2.3 运行全量类型检查与跨包回归测试（`apps/server`、`packages/session`、`apps/web`），验证 SSE `follow` 帧协议、重连快照、异步 `Commit-Before-Publish` 与前端消费零退化。

## Delivery Batches (Confirmed)

| Batch ID | Size | Tasks | Prerequisites | Status | Branch | Base Commit | Plan Path | Delivery Commit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `b1` | `M` (2 tasks, ~3 core files) | 1.1, 1.2 | — | `delivered (integration)` | `feat/refactor-assistant-stream-pipeline-b1` | `5ffa87880ccc28ce52eb82b9819b9ae12a6b5c8c` | `docs/superpowers/plans/2026-12-05-refactor-assistant-stream-pipeline-b1.md` | `71a7d8628318dc90ff4e1e70f772022e11adb4b2` |
| `b2` | `M` (3 tasks, ~4 core files) | 2.1, 2.2, 2.3 | `b1` | `delivered (integration)` | `feat/refactor-assistant-stream-pipeline-b2` | `71a7d8628318dc90ff4e1e70f772022e11adb4b2` | `docs/superpowers/plans/2026-12-05-refactor-assistant-stream-pipeline-b2.md` | `fc01194c2afdc5434b87f29b7b6eda7f1fcb421c` |

## Workflow follow-up

- 本次变更交付并归档后，单独立项 **方案 B**：统一前后端 `follow` SSE 协议直传 `StreamChunk`，移除 `StreamChunk -> AssistantChunk` 翻译与 `toolIndex` 重映射，让投影层直接复用 `AssistantStreamAccumulator` 产出紧凑重连基线并联动更新 `packages/session` 与 `apps/web`。
