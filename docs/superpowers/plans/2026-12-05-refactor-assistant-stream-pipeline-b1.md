# 流式核心组件拆分与在线压缩（b1）实施计划

> 执行时使用 test-driven-development，每项先验证 RED，再完成最小实现并验证 GREEN。

**目标**：将单次模型请求的诊断流在线压缩，独立校验协议与组装内容，保留结算及历史读取行为。

**结构**：`apps/server/src/agent/assistant-stream.ts` 保有压缩记录、展开、组装、校验和 Attempt 生命周期。写入以会话 JSON 快照为边界，记录先于协议校验，发布晚于校验。协议只影响本批次的服务端调用路径，持久化沿用会话现有 JSON 事件字段。

**技术栈**：TypeScript、Node.js 24、node:test、tsx、SQLite。

## 1.1 在线压缩与诊断展开

- [x] 在 `apps/server/src/agent/assistant-stream.test.ts` 先定义可执行验收：连续文本、推理、相同工具属性压缩；异块和交错分片的顺序；工具属性有无和改变、空标识、扩展字段的无损退回；安全整数差边界、倒序时钟；新旧快照隔离、冻结；错误标签、损坏载荷和时差的展开拒绝。
- [x] 在 `apps/server/src/agent/model-replay.test.ts` 加强现有真实 SQLite 混存重开用例：检查新 `text-chunks` 与旧记录原值，并保留模型历史和工具配对断言。将同文件「取消与截断后保留正式工具配对，重放流不重复派生消息」中的正常和失败流均改为通过展开核对，依据模拟时钟验证绝对毫秒 1002–1030，而非原相对时间。
- [x] 运行 `pnpm --filter @mharness/server exec node --import tsx --test src/agent/assistant-stream.test.ts src/agent/model-replay.test.ts`，验证基线因缺少展开或旧记录形状而失败。
- [x] 在 `apps/server/src/agent/assistant-stream.ts` 实现 `push(chunk, time): TimedStreamChunk`、`snapshot()` 和 `expandAssistantStream(stream: unknown)`。按标签、索引、属性存在性和可精确重建的安全整数相邻时差分组；正常 delta 的可压缩字段需完整匹配，业务非法但可记录的原始数据由单条记录按原值保存。只维护一个可变尾部 run 和可复用的冻结前缀。展开严格校验紧凑记录标签和结构，单条记录只校验记录外层与分片的 JSON 安全性，保留可序列化但违反业务流协议的内容以供诊断。不可无损保存的分片仍走 PROTOCOL 并保留既有前缀。将 Attempt 的写入调用同步调整为取 `push(chunk).chunk`；在本批次保留兼容 `stream` getter 来提供会话事件所需的数组类型，共用 `snapshot()` 已冻结的记录。编写中文 JSDoc。
- [x] 更新 `apps/server/src/agent/unified-stream.test.ts`、`apps/server/src/agent/model-turn.test.ts`，通过展开后完整分片比较替代旧结构或 JSON 字符串匹配，并确认实际写入结构为紧凑表示。重新运行上述命令及这两个文件。

## 1.2 协议校验与纯组装

- [x] 在 `apps/server/src/agent/assistant-stream.test.ts` 增加未开块容错组装、首次关闭优先、重复关闭过滤、校验器拒绝未开块/非法 usage/工具元数据改写，以及 Attempt 失败先记录后不发布的测试。`apps/server/src/agent/compaction-lifecycle.test.ts` 覆盖压缩请求收到非法块流后的失败结算。
- [x] 运行 `pnpm --filter @mharness/server exec node --import tsx --test src/agent/assistant-stream.test.ts src/agent/compaction-lifecycle.test.ts` 验证 RED。
- [x] 将现有严格检查移到 `StreamProtocolValidator.validate()`，状态只包含块类型、闭合状态与工具身份；由 `BlockAssembler.push(): void` 收集内容。Attempt 按压缩 → 校验 → 组装 → 发布串联。`apps/server/src/agent/compaction-lifecycle.ts` 与 `apps/server/src/model/providers/pi-ai/stream.test.ts` 显式校验再组装。结算顺序沿用 ADR 0004。
- [x] 重跑用例。批次验收执行 `pnpm --filter @mharness/server test` 和 `pnpm --filter @mharness/server typecheck`。交付前执行 `git diff --check`，对照改动核对中文 JSDoc 和既有行为断言。

## 审查修复

- 已为非法终态、摘要失败终态回调与迭代器清理补充回归。Runtime 在清理成功后交付原终态，由 Attempt 将可记录的非法分片写入诊断，并在协议校验失败后以 PROTOCOL 提交。
- 修复后由主任务复跑服务端与会话全量测试，829 项通过，服务端类型检查及 Git 差异检查均通过。
