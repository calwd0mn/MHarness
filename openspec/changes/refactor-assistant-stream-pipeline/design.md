# Design

## Context

详见 `proposal.md` 的 Why 部分。当前 `apps/server/src/agent/` 的流式链路沿单线耦合：
- `AssistantStreamAttempt` 公开持有 `accumulator` 与 `assembler`，并维护未被下游消费的 `#index`。
- `BlockAssembler.push()` 同时负责严格协议校验（抛 `LlmError("PROTOCOL")`）、已关闭块发布过滤（返回 `boolean`）和内容块组装；除 `AssistantStreamAttempt` 外还被 `compaction-lifecycle.ts` 与 `pi-ai/stream.test.ts` 调用。
- `AssistantStreamAccumulator` 仅保存原始 `{ time, chunk }[]`，读取 `stream` 时每次全量 `structuredClone` 再折叠。
- `ReActAgent.#publish` 同时处理 `agent/error`、翻译 `StreamChunk -> AssistantChunk`、维护 `#toolIndices`、`#revision`、`#active` 与重连缓冲，违背单一职责。

本设计遵循 `@docs/adr/0004-single-writer-commit-before-publish.md`，保留异步 `Commit-Before-Publish` 与既有取消/截断/失败结算语义，同时向 DSH（`deepseek-ai/deepseek-harness@d347e703`）的四层职责边界看齐。

## Goals / Non-Goals

**Goals:**
- 将实时流与持久化链路清晰划分为 4 个内聚组件：`AssistantStreamAccumulator`（在线无损压缩）、`StreamProtocolValidator`（协议校验）、`BlockAssembler`（纯内容组装）、`AssistantStreamAttempt`（Attempt 生命周期与异步结算）、`AssistantStreamProjection`（在线投影与重连快照缓存）。
- `ReActAgent` 不再持有 `#revision`、`#active`、`#toolIndices` 或任何 `StreamChunk -> AssistantChunk` 翻译逻辑。
- `AssistantStreamAccumulator` 写时在线增量压缩、读时零全量 `structuredClone` 重组，并支持 `expandAssistantStream` 100% 无损还原。
- 保持前端与 `follow` SSE 协议零改动，所有既有 `apps/server` / `packages/session` / `apps/web` 行为契约完全兼容。

**Non-Goals:**
- 不修改 `packages/session/src/api/follow.ts` 或 `apps/web`（协议层 `AssistantChunk`、`toolIndex`、`activeAttempt.chunks` 保持现状）。
- 不引入 DSH 的 `interruptedBlocks()` 取消落盘为 `assistant/message` 语义（保持 MHarness 现有的 `assistant/attempt (outcome: "cancelled")` 结算约定）。
- 不在本次实现 **方案 B**（前后端统一透传 `StreamChunk` + 重连基线复用 `AssistantStreamAccumulator`）；方案 B 留待本次归档后单独立项，届时仅替换 `AssistantStreamProjection` 边界与前端消费层即可。

## Decisions

### 1. `AssistantStreamAccumulator`：DSH 风格在线增量压缩 + 绝对毫秒 `time0`

- **选型**：`push(chunk: StreamChunk, time = Date.now()): TimedStreamChunk` 边接收边增量压缩为 `AssistantStreamRecord[]`：
  - `text-chunks`: `{ type: "text-chunks", time0, index, dt: number[], texts: string[] }`
  - `reasoning-chunks`: `{ type: "reasoning-chunks", time0, index, dt: number[], texts: string[] }`
  - `tool-call-chunks`: `{ type: "tool-call-chunks", time0, index, dt: number[], id: string, name?: string, args: string[] }`
  - `chunk`: `{ type: "chunk", time, chunk: StreamChunk }`
- **无损合并边界**：
  - `text-delta` / `reasoning-delta` 仅在同 `type`、同 `index` 且相邻时差 `next - lastTime` 为安全整数且满足 `lastTime + gap === next` 时并入尾部 run。
  - `tool-call-delta` 仅在 `id` 为非空字符串、`name` 不为空字符串（若存在）、且与尾部 `tool-call-chunks` 的 `index`、`id`、`Object.hasOwn(..., "name") && name` 完全一致且时差安全时并入；否则（例如后续分片省略 `id`/`name`，或含非法空 `id`/`name` 需留作诊断）按单条 `chunk` 或新 run 保存，确保 `expandAssistantStream` 精确还原每一个原始分片与属性存在性。
- **读出与展开**：`snapshot(): readonly AssistantStreamRecord[]` 返回脱离内部可变数组的不可变快照；配套 `expandAssistantStream(stream)` 做严格结构校验并还原为 `readonly TimedStreamChunk[]`。
- **取舍与备选**：放弃了“保留旧 `{ chunks: [{ time, chunk }] }` 结构仅改在线追加”的保守方案，以及“相对 `#started` 毫秒”方案——绝对毫秒 `time0` + `dt[]` 既能无损恢复相对时序，又与 `event.time` 对齐、消除隐式时钟状态，并直接为方案 B 铺路。

### 2. `BlockAssembler` 与 `StreamProtocolValidator` 职责分离

- **选型**：
  - `BlockAssembler` 成为纯组装器：`push(chunk: StreamChunk): void`，容错收集块（缺 `block-start` 时按首个 delta 自动创建），已关闭块的迟到分片静默忽略，首次 `block-end.block` 为最终值，不再抛出 `LlmError("PROTOCOL")` 也不返回 `boolean`。
  - 新增 `StreamProtocolValidator`：`validate(chunk: StreamChunk): "accept" | "ignore-closed"`，保留现有全部严格协议校验（非负安全整数 `index`/`usage`、重复 `block-start`、未开块 delta/end、类型不匹配、`tool-call-delta` 首个分片须有非空 `id`/`name` 且不得变更、`block-end` 须与已有 `id`/`name` 一致等），违规抛出 `LlmError("PROTOCOL")`，已关闭块后续分片返回 `"ignore-closed"`。
- **组合顺序不变量**：`AssistantStreamAttempt.push(chunk)` 严格按 `accumulator.push` → `validator.validate` → `assembler.push` → `publishStream` 执行，保证可安全 JSON 序列化的非法分片在抛 `PROTOCOL` 前已进入 `accumulator` 留存诊断证据；当 `validator.validate` 返回 `"ignore-closed"` 时不向 `assembler` 重复推送也不向外发布。
- **其他调用点**：`compaction-lifecycle.ts` 与 `pi-ai/stream.test.ts` 显式组合 `StreamProtocolValidator` + `BlockAssembler`，保持既有严格校验语义不退化。

### 3. 独立 `AssistantStreamProjection` 与 `AssistantStreamAttempt` 收口

- **选型**：
  - `AssistantStreamAttempt` 将 `#accumulator`、`#validator`、`#assembler` 全部私有化，移除下游未使用的 `#index`，提供只读访问器（`content`、`toolCalls`、`text`、`usage`、`finish`、`completeTools`、`stream`）。内部观察帧收敛为纯生命周期帧：
    - `{ type: "assistant/start"; attemptId: string; turn: number; step: number }`
    - `{ type: "assistant/chunk"; attemptId: string; chunk: StreamChunk }`
    - `{ type: "assistant/end"; attemptId: string; turn: number; step: number; outcome: { kind: "committed"; eventType: "assistant/message" | "assistant/attempt"; seq: number } | { kind: "abandoned" } }`
  - 新增 `@apps/server/src/agent/assistant-stream-projection.ts`（`AssistantStreamProjection`）：
    - 接收 `AssistantStreamFrame`，维护 `#revision`、`#active`、`#toolIndices` 与 `#dirty` 缓存。
    - `accept(frame): StreamFrame | undefined` 完成 `StreamChunk -> AssistantChunk` 投影、稀疏 `block.index -> 稠密 toolIndex` 映射、对外 `index` 与 `revision` 递增；不可投影分片（如 `block-start`/`block-end`/`usage`/`finish`）返回 `undefined` 且不推进 `revision`。
    - `snapshot()` 使用 `#dirty` 缓存仅在状态变更后物化不可变快照对象（冻结或只读副本），避免高频重连或并发读取时反复 `structuredClone` 整个 `chunks` 数组。
  - `ReActAgent` 仅持有 `readonly #streamProjection = new AssistantStreamProjection()`：`snapshot()` 直接委派 `#streamProjection.snapshot()`；流帧直接调用 `#streamProjection.accept(frame)` 并在返回非空时 `#emit({ type: "assistant-stream", frame })`。

### 4. `ModelTurnContext` 通道一步到位拆分与 `model-turn.ts` 清理

- **选型**：移除 `ExecutionNotice`，将 `ModelTurnContext` 拆分为：
  - `publishStream: (frame: AssistantStreamFrame) => void`
  - `reportError: (error: { turn: number; message: string }) => void`
- `ReActAgent.#startDispatch()` 分别注入 `publishStream`（经 `#streamProjection` 投影并发射）与 `reportError`（直接 `#emit({ type: "agent/error", ... })` 并调 `#reportDirectoryError`）。
- `model-turn.ts` 通过 `attempt` 只读访问器获取 `content` / `toolCalls` / `text` / `usage` / `completeTools` / `stream`，并删除 `overflowRetries` 分支在 `attempt.commit()` 成功后多余的 `attempt.abandon()` 调用。
- 同步更新 `apps/server/src/agent/` 下 7 个直接调用 `driver(...)` 的内部单测文件。

## Risks / Trade-offs

- **[Risk] 紧凑流结构升级破坏依赖旧 `{ chunks: [...] }` 结构的服务端测试** → Mitigation：盘点并同步更新 `unified-stream.test.ts` 与 `model-turn.test.ts` 中对新写入紧凑流的断言，同时保留“重开旧格式与新格式混存 SQLite 历史”的回归测试确保向后兼容。
- **[Risk] `AssistantStreamProjection.snapshot()` 若缓存共享对象被调用方意外就地修改会污染缓存** → Mitigation：对缓存的 `snapshotValue`（含 `activeAttempt` 与 `chunks`）使用 `Object.freeze`（或深冻结）强制不可变，测试验证连续调用在无变更时返回同一冻结快照且状态更新后返回新快照。
- **[Risk] 拆离 `StreamProtocolValidator` 后 `compaction-lifecycle.ts` 遗漏严格校验** → Mitigation：在 `compaction-lifecycle.ts` 中显式组合 `StreamProtocolValidator` + `BlockAssembler`，并补充非法分片触发 `PROTOCOL` 的回归断言。
- **[Risk] 方案 B 后续替换 `AssistantStreamProjection` 时出现二次返工** → Mitigation：让 `AssistantStreamAttempt` 仅输出原始 `StreamChunk` 生命周期帧、让 `AssistantStreamAccumulator` 成为独立可复用的在线压缩类，方案 B 届时可直接替换 `AssistantStreamProjection` 内部实现而零修改 `ReActAgent` 与 `model-turn.ts`。
