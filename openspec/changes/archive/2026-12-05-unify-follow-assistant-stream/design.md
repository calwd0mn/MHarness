# Design

## Context

详见 `proposal.md` 的 Why 部分。在方案 A 归档后，`apps/server/src/agent/assistant-stream-projection.ts` 已隔离了 `StreamChunk -> AssistantChunk` 翻译与 `#toolIndices` 状态，而 `apps/server/src/agent/assistant-stream.ts` 已具备 DSH 风格的在线增量压缩 `AssistantStreamAccumulator` 与无损展开 `expandAssistantStream`。

当前阻断前后端统一的两处边界是：
1. `StreamBlock`、`StreamChunk`、`LlmFinishReason`、`AssistantStreamRecord`、`AssistantStreamAccumulator`、`expandAssistantStream` 均位于 `apps/server`，无法被 `packages/session/src/api/follow.ts` 与 `apps/web` 直接复用。
2. `followFrameSchema` 使用二次投影的 `AssistantChunk` + `activeAttempt.chunks`，丢失了 `block-start`/`block-end`/`usage`/`finish` 和毫秒时间戳 `time`。

## Goals / Non-Goals

**Goals:**
- 将流式分片、紧凑记录与在线编解码算法统一沉淀到纯浏览器安全的 `@mharness/session/contracts`，成为前后端唯一事实来源。
- `follow` SSE 协议改为透传全量 `StreamChunk`（附权威毫秒 `time`）与紧凑流重连基线 `activeAttempt.stream: readonly AssistantStreamRecord[]`，彻底删除 `AssistantChunk` 二次投影与 `#toolIndices`。
- 服务端 `AssistantStreamProjection` 直接复用 `AssistantStreamAccumulator` 产出 `#dirty` 冻结快照，与持久化流 100% 同构。
- 前端 `FollowController` 采用 4C 方案：保留独立 `state.draft`、`view.ts`、`StreamFrameScheduler` 与 `settledNodeIds`，同时在 `Draft` 内以 `O(1)` 维护按 `block.index` 索引的结构化 `blocks`（含起止毫秒与内容/参数累积）、`firstTokenAt` 与 `usage`，不保存逐 token 数组。

**Non-Goals:**
- 不改变 `assistant/message` 与 `assistant/attempt` 的 SQLite 持久化事件结构。
- 不将前端改造成 DSH 的 `transient` 虚拟事件流（保留 MHarness 持久态 `records` 与暂态 `draft` 严格分离）。
- 本次不新增前端可视化 UI 组件（如耗时胶囊、轨迹面板）；仅在 `Draft` 数据层完整就绪。

## Decisions

### 1. `@mharness/session/contracts` 共享流式契约与编解码模块

- **选型**：新增 `packages/session/src/api/assistant-stream.ts`，零 Node 依赖（通过 `tsconfig.contracts.json` 校验），直接复用 `packages/session/src/events.ts` 中已有的纯 JS `snapshotSessionJson`（避免 `-0`、稀疏数组、原型链校验在两处漂移），经 `packages/session/src/api/contracts.ts` 统一导出：
  - **Zod schema 与 TS 类型**：
    - `llmFinishReasonSchema` / `LlmFinishReason`（`failure.code` 枚举与诊断字段范围 `httpStatus: 100..599`、`retryAfterMs >= 0`、`timeoutPhase` 与 `apps/server/src/model/adapter.ts` 保持单一来源，由服务端复用）。
    - `streamBlockSchema` / `StreamBlock`：`tool-call` 分支的 `id`/`name` 使用 `z.string()`（与 `events.ts` 一致，允许空工具块直接关闭）。
    - `streamChunkSchema` / `StreamChunk`：`tool-call-delta` 的可选 `id`/`name` 使用 `z.string().min(1).optional()`（匹配 `StreamProtocolValidator` 约束）；`usage` 计数使用非负安全整数。
    - `timedStreamChunkSchema` / `TimedStreamChunk<T = unknown>`：时间戳 `time` 使用 `z.int()`（允许负安全整数，拒绝 `-0`，与既有回拨测试一致）。
    - `assistantStreamRecordSchema` / `AssistantStreamRecord`：`time0`/`dt[]`/`time` 使用 `z.int()`；`text-chunks`/`reasoning-chunks`/`tool-call-chunks` 约束 `texts`/`args` 为 `.min(1)` 并通过 `.refine()` 校验 `dt.length === items.length - 1`；`tool-call-chunks` 的 `id` 为 `.min(1)`、可选 `name` 为 `.min(1).optional()`。
  - **运行期纯算法与重载**：
    - `AssistantStreamAccumulator`：保持方案 A 的在线增量压缩与不可变冻结快照 `snapshot(): readonly AssistantStreamRecord[]`。
    - `expandAssistantStream`：运行期保持诊断流宽松展开语义（允许单条 `chunk` 保留任意非法诊断 JSON），提供 TypeScript 双重载兼顾前端强类型与服务端诊断流：
      ```ts
      export function expandAssistantStream(stream: readonly AssistantStreamRecord[]): readonly TimedStreamChunk<StreamChunk>[];
      export function expandAssistantStream(stream: unknown): readonly TimedStreamChunk[];
      ```
- **服务端复用**：`apps/server/src/model/adapter.ts` 复用共享 `LlmFinishReason`（保留 `LlmError` 与 `isLlmFinishReason`）；`apps/server/src/model/stream-types.ts` 复导出 `StreamBlock`/`StreamChunk`；`apps/server/src/agent/assistant-stream.ts` 复用共享 `AssistantStreamAccumulator`/`expandAssistantStream` 并保留 `StreamProtocolValidator`、`BlockAssembler`、`AssistantStreamAttempt`。
- **备选与取舍**：放弃了“仅放 Zod schema、前端另写一套展开逻辑”的方案，避免压缩与展开两端漂移；放弃了用 `z.json()` 宽松校验 `finish.reason` 的方案，保证协议边界强类型自洽。

### 2. `follow` 实时流协议与服务端 `AssistantStreamProjection` 对齐 DSH

- **协议形状**（`packages/session/src/api/follow.ts`）：
  - 移除 `assistantChunkSchema` / `AssistantChunk`。
  - `activeAttemptSchema`：`stream` 字段使用 `z.array(assistantStreamRecordSchema).readonly()`，确保推导出的只读类型与 `AssistantStreamAccumulator.snapshot()` 完全兼容：
    ```ts
    { attemptId: string, turn: number, step: number, nextIndex: number, stream: readonly AssistantStreamRecord[] }
    ```
  - `streamFrameSchema`：
    - `start`：`{ type: "start", attemptId, revision, turn, step }`（不变）
    - `chunk`：`{ type: "chunk", attemptId, revision, index, time: z.int(), chunk: StreamChunk }`
    - `end`：`{ type: "end", attemptId, revision, turn, step, index, outcome }`（不变）
- **权威时间戳贯通**：`AssistantStreamAttempt.push(chunk)` 从 `this.#accumulator.push(chunk)` 拿到 `{ time, chunk }`，通过内部帧 `{ type: "assistant/chunk", attemptId, time, chunk }` 传给 `AssistantStreamProjection`。
- **简化 `AssistantStreamProjection`**：
  - 删除 `#toolIndices` 与 `StreamChunk -> AssistantChunk` 翻译逻辑。
  - `assistant/start` 初始化 `{ attemptId, turn, step, stream: new AssistantStreamAccumulator(), nextIndex: 0 }`。
  - `assistant/chunk` 校验 `active && active.attemptId === frame.attemptId`（乱序或未知 `attemptId` 直接返回 `undefined`），调用 `active.stream.push(frame.chunk, frame.time)`，递增 `nextIndex` 与 `revision`，透传 `{ type: "chunk", attemptId, revision, index, time: frame.time, chunk: frame.chunk }`。
  - `snapshot()` 在 `#dirty` 时调用 `active.stream.snapshot()` 产出冻结的 `StreamSnapshot`（无变更时返回同一冻结对象）。

### 3. 前端 `FollowController` 4C 适配（结构化 `Draft` + 精确计时）

- **数据结构**：
  ```ts
  type DraftBlock =
    | { index: number; type: "text" | "reasoning"; text: string; startedAt: number; endedAt?: number; closed: boolean }
    | { index: number; type: "tool-call"; id: string; name: string; arguments: string; startedAt: number; endedAt?: number; closed: boolean };

  type Draft = {
    attemptId: string;
    turn: number;
    step: number;
    blocks: readonly DraftBlock[];
    firstTokenAt?: number;
    usage?: { inputTokens: number; outputTokens: number };
    nextIndex: number;
    nodeId: string;
    text: string;
    reasoning: string;
    pendingSeq?: number;
  };
  ```
- **不可变性与帧事务回滚**：`FollowController` 的帧级事务回滚依赖 `this.state` 不可变；任何对 `draft.blocks` 及目标 `DraftBlock` 的更新均做浅拷贝替换，严禁原地修改；`draftTools`（按 `chunk.index` 键控）及任何辅助状态继续纳入 `select` / `consume` 回滚 / `settle` / `abandoned` 清理。
- **快照安装与校验**：收到 `snapshot.assistantStream.activeAttempt` 时，调用共享 `expandAssistantStream(active.stream)` 展开为 `TimedStreamChunk<StreamChunk>[]`，严格校验 `expanded.length === active.nextIndex`（不等则抛错进入重连恢复），随后单遍折叠构造 `Draft`（`blocks` 按首次出现顺序排列，与 `BlockAssembler` 一致）与 `draftTools`。
- **实时 `chunk` 消费与边界规则**：
  - `block-start`：在 `blocks` 中登记新块（`startedAt: frame.time`，`closed: false`）；若该 `index` 已存在则忽略。
  - `text-delta` / `reasoning-delta`：已关闭块忽略迟到增量；未开块时按 `frame.time` 兜底建块；若 `firstTokenAt === undefined` 且 `chunk.text.length > 0` 记录 `firstTokenAt = frame.time`；`O(1)` 增量更新 `draft.text` / `draft.reasoning`。
  - `tool-call-delta`：已关闭块忽略迟到增量；未开块时按 `frame.time` 兜底建块；按 `chunk.index` 校验 `id` / `name` 首片非空且后续重带不得变更（替代原 `toolIndex` 校验），累积 `arguments` 到对应 `tool-call` 块。
  - `block-end`：已关闭块忽略重复关闭；未开块直接收到 `block-end` 时 `startedAt = endedAt = frame.time`；按首次关闭权威块覆写最终字段并置 `closed: true`（`tool-call` 块若已有 `draftTools` 登记须校对 `id`/`name` 未漂移）；若 `text`/`reasoning` 最终文本与此前累积值不同，按 `blocks` 顺序低频重拼 `draft.text`/`draft.reasoning` 保证一致。
  - `usage`：更新 `draft.usage`。
  - `finish`：推进 `nextIndex`。
  - 所有 `chunk` 帧继续走 `this.emit("chunk")`，保持 `StreamFrameScheduler` Leading+rAF 合帧与 `meta.kind === "chunk"` 旁路零退化；`view.ts` 移除已失效的旧 `draft.chunks` 回退分支。

## Risks / Trade-offs

- **[Risk] 破坏性协议切换导致 `packages/session`、`apps/server`、`apps/web` 中间态不兼容** → Mitigation：先在 `b1` 纯增量完成 `@mharness/session/contracts` 下沉与服务端复用（协议不变、全仓全绿），再在 `b2` 一次性完成 `follow.ts` 协议切换、服务端 `AssistantStreamProjection` 与前端 `FollowController` 适配并全量回归。
- **[Risk] `block-start` 成为首个 `chunk` 帧导致既有测试中“等待首个 `chunk` 即取消/断言正文”出现竞态或误判** → Mitigation：在 `b2` 中系统排查并收窄 `text-session.test.ts`、`mcp-turn-acceptance.test.jsx`、`model-turn.test.ts` 等测试对首片的等待与计数断言（区分 `block-start` 与 `text-delta`）。
- **[Risk] `packages/session` 浏览器端 contracts 构建引入 Node 依赖** → Mitigation：`packages/session/src/api/assistant-stream.ts` 严禁引入任何 `node:*` API，复用零 Node 依赖的 `snapshotSessionJson`，每批均运行 `pnpm --filter @mharness/session typecheck`（覆盖 `tsconfig.contracts.json`）。
