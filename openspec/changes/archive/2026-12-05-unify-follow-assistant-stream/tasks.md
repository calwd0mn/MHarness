# Tasks

## 1. 共享流式契约与在线编解码下沉 `@mharness/session/contracts`（Batch `b1`）

- [x] 1.1 在 `packages/session/src/api/assistant-stream.ts` 新增纯浏览器安全的流式契约与编解码模块，直接复用 `packages/session/src/events.ts` 的 `snapshotSessionJson`（零 Node API 依赖，同步维护中文 JSDoc），定义并导出 `llmFinishReasonSchema`/`LlmFinishReason`、`streamBlockSchema`/`StreamBlock`、`streamChunkSchema`/`StreamChunk`、`timedStreamChunkSchema`/`TimedStreamChunk`、`assistantStreamRecordSchema`/`AssistantStreamRecord`（`time`/`time0`/`dt` 支持安全整数含负 `dt`、`texts`/`args` 约束 `.min(1)` 且校验 `dt.length === items.length - 1`、`StreamBlock` 的 `tool-call` 允许空串而 `tool-call-delta` 可选 `id`/`name` 须非空）、`AssistantStreamAccumulator` 及带双重载的 `expandAssistantStream`（兼容 `readonly AssistantStreamRecord[]` 强类型与 `unknown` 诊断流宽松展开），经 `packages/session/src/api/contracts.ts` 统一导出；新增 `packages/session/src/api/assistant-stream.test.ts` 覆盖上述全部边界，运行 `packages/session` 类型检查（含 `tsconfig.contracts.json`）与单测全绿。
- [x] 1.2 将 `apps/server/src/model/adapter.ts`、`apps/server/src/model/stream-types.ts` 与 `apps/server/src/agent/assistant-stream.ts` 改为直接复用/复导出 `@mharness/session/contracts` 的共享契约、常量与 `AssistantStreamAccumulator`/`expandAssistantStream`（暂不改动 `followFrameSchema` 与 `AssistantStreamProjection`）；运行 `apps/server` 类型检查与流式/模型回归单测确认零退化。

## 2. 统一 `follow` 实时流协议、服务端透传与前端 4C 适配（Batch `b2`）

- [x] 2.1 更新 `packages/session/src/api/follow.ts` 与 `packages/session/src/api/contracts.ts`：移除 `assistantChunkSchema`/`AssistantChunk`，将 `activeAttemptSchema` 改为 `{ attemptId, turn, step, nextIndex, stream: z.array(assistantStreamRecordSchema).readonly() }`，`chunk` 帧改为 `{ type: "chunk", attemptId, revision, index, time: z.int(), chunk: streamChunkSchema }`；更新 `packages/session/src/api/follow.test.ts` 覆盖新帧与紧凑快照校验并运行 `packages/session` 类型检查与单测全绿。
- [x] 2.2 更新 `apps/server/src/agent/assistant-stream.ts`（`AssistantStreamFrame` 的 `assistant/chunk` 携带同一权威 `time`）并重构 `apps/server/src/agent/assistant-stream-projection.ts`：移除 `StreamChunk -> AssistantChunk` 翻译与 `#toolIndices`，在 `assistant/chunk` 中校验 `active.attemptId === frame.attemptId` 并直接复用共享 `AssistantStreamAccumulator` 透传全量 `StreamChunk` 与 `time`、以 `#dirty` 缓存冻结的紧凑 `StreamSnapshot`；同步更新 `apps/server/src/agent/assistant-stream-projection.test.ts`、`assistant-stream.test.ts`、`manager.test.ts`、`apps/server/src/session/follow.test.ts`、`apps/server/src/agent/model-turn.test.ts` 及 `apps/server/src/text-session.test.ts`（含因 `block-start` 成为首个 `chunk` 帧所需的计数与 `text-delta` 等待条件收窄），运行 `apps/server` 类型检查与全量单测全绿。
- [x] 2.3 按 4C 方案更新 `apps/web/src/session/follow-controller.ts` 与 `apps/web/src/session/view.ts`：使用共享 `expandAssistantStream` 展开 `activeAttempt.stream` 并校验长度等于 `nextIndex`，在不可变 `Draft` 中按 `block.index` 维护按首次出现顺序排列的结构化 `blocks`（浅拷贝替换不原地修改，含 `index`/`type`/`startedAt`/`endedAt`/`closed` 与正文/推理/工具参数累积）、`firstTokenAt`（跳过空字符串 delta）、`usage` 与热路径 `text`/`reasoning`（移除逐 token `chunks` 数组与 `toolIndex` 校验，`block-end` 覆写最终内容/工具字段并同步校正聚合文本、已关闭块忽略迟到分片），保留 `StreamFrameScheduler` 旁路、帧事务回滚与 `settledNodeIds` 无闪烁交接不变；同步更新 `apps/web/src/fixture.tsx`、`apps/web/src/session/follow-controller.test.js`（新增 `blocks` 生命周期与精确计时、`firstTokenAt`、`usage`、`block-end` 文本校正及展开条数不匹配回滚重连单测）、`apps/web/src/app.test.jsx`、`apps/web/src/mcp-turn-acceptance.test.jsx`（收窄首片等待为 `text-delta`）、`apps/web/src/tools-live.test.jsx`、`apps/web/src/approval-cancel-live.test.jsx` 与 `apps/web/scripts/session-directory-browser-acceptance.mjs`，运行 `packages/session`、`apps/server`、`apps/web` 全量类型检查与回归测试全绿。

## Delivery Batches (Confirmed)

| Batch ID | Size | Tasks | Prerequisites | Status | Branch | Base Commit | Plan Path | Delivery Commit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `b1` | `M` (2 tasks, ~4 core files) | 1.1, 1.2 | — | `delivered (integration)` | `feat/unify-follow-assistant-stream-b1` | `8889860` | `docs/superpowers/plans/2026-12-05-unify-follow-assistant-stream-b1.md` | `39bcd7b` |
| `b2` | `L` (3 tasks, ~5 core files + 跨包破坏性协议切换与测试适配；因前后端共享 `followFrameSchema`，需原子合入以保持仓库全绿) | 2.1, 2.2, 2.3 | `b1` | `delivered (integration)` | `feat/unify-follow-assistant-stream-b2` | `e13c965` | `docs/superpowers/plans/2026-12-05-unify-follow-assistant-stream-b2.md` | `82ffa85` |

## Workflow follow-up

- 交付归档前评估是否新增 ADR 记录“前后端统一 `StreamChunk` 实时流协议与紧凑流重连基线”架构决策。
- 归档后即可基于 `Draft.blocks`、`firstTokenAt`、`usage` 与历史 `expandAssistantStream(event.data.stream)` 单独立项实现块生命周期与精确计时可视化 UI。
