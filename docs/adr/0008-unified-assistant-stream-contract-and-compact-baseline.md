# 统一 Assistant 流式契约、在线紧凑重连基线与前端独立草稿块生命周期

在 ADR 0004 确立在线单写者 `Commit-Before-Publish` 与纯内存高频 `assistant-stream` 分离边界后，MHarness 通过两阶段重构（先服务端职责解耦、再前后端协议统一）确立了实时流与持久化流的长期契约边界：

1. **共享流式契约与同源无损编解码下沉 `@mharness/session/contracts`**：将 `LlmFinishReason`、`StreamBlock`、`StreamChunk`、`TimedStreamChunk`、`AssistantStreamRecord` 及其 Zod 校验规则，连同零 Node 依赖的在线增量压缩类 `AssistantStreamAccumulator` 与双重载展开函数 `expandAssistantStream` 统一沉淀至 `@mharness/session/contracts`（复用 `snapshotSessionJson`）。服务端执行层将严格协议校验（`StreamProtocolValidator`）与纯内容块组装（`BlockAssembler`）分离，严格守住“可安全 JSON 序列化的非法分片先入诊断紧凑流、再触发 `PROTOCOL`”的不变量；`apps/server` 与 `apps/web` 共用同一份压缩/展开实现，彻底消除跨端编解码漂移。
2. **`follow` 实时流全量透传 `StreamChunk` 与同构紧凑重连基线**：移除 `AssistantChunk` 二次投影与 `toolIndex` 映射。`AssistantStreamAttempt` 校验通过的全量 `StreamChunk`（`block-start`、`text-delta`、`reasoning-delta`、`tool-call-delta`、`block-end`、`usage`、`finish`）携带同一权威接收毫秒 `time` 经 `AssistantStreamProjection` 直接透传至 SSE，并由投影层直接复用 `AssistantStreamAccumulator` 在线压缩产出 `#dirty` 冻结的重连基线 `activeAttempt.stream: readonly AssistantStreamRecord[]`，使持久化诊断流与在线重连基线 100% 同构。
3. **前端保持独立暂态 `Draft` 并采用结构化块生命周期（4C）**：前端 `FollowController` 坚持物理已提交事实（`state.records`，严格整数 `seq`）与内存暂态草稿（`state.draft`）严格分离，不采用将分片包装为小数 `seq` 虚拟 `transient` 事件混入主列表的方案（4B）。重连快照通过共享 `expandAssistantStream` 展开并严格校验条数等于 `nextIndex`；`Draft` 内以不可变浅拷贝按 `block.index` 维护 `blocks`（起止毫秒、闭合态、正文/推理/工具参数累积）、`firstTokenAt`、`usage` 及 `O(1)` 增量 `text`/`reasoning`，既消除逐 token 数组的 `O(N^2)` 拷贝并保全 Leading+rAF 合帧与 `settledNodeIds` 无闪烁交接，又为块生命周期与精确计时可视化提供与历史持久化流完全同源的数据基座。

这一选择放弃了继续在服务端维护二次展示投影（割裂持久化流与重连流并丢失块边界与精确时间戳），也放弃了将前端状态机重写为虚拟事件流（冲击 `records` 引用稳定与副作用旁路），以「共享契约 + 全量透传 + 4C 独立块草稿」换取了端到端单一事实来源、零漂移编解码与高性能流式渲染的长期平衡。

来源 `refactor-assistant-stream-pipeline`（归档于 `@openspec/changes/archive/2026-12-05-refactor-assistant-stream-pipeline/design.md`）与 `unify-follow-assistant-stream`（归档于 `@openspec/changes/archive/2026-12-05-unify-follow-assistant-stream/design.md`）。
