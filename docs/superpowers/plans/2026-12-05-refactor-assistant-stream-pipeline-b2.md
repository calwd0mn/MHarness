# 流投影与模型回调拆分（b2）实施计划

> 执行时使用 test-driven-development，每项先验证 RED，再完成最小实现并验证 GREEN。

**目标**：从 ReActAgent 抽离实时草稿和重连状态，将模型流与执行错误分别交付，同时保留 SSE 与结算行为。

**结构**：`AssistantStreamProjection` 负责实时版本、展示序号、工具索引和只读快照。`AssistantStreamAttempt` 保有诊断、校验、组装与异步提交。`ModelTurnContext` 拥有流与执行错误两个同步回调。

**技术栈**：TypeScript、Node.js 24、node:test、tsx、现有 follow Zod 契约。

## 2.1 投影与重连快照

- [x] 新增 `apps/server/src/agent/assistant-stream-projection.test.ts`。先覆盖 start/chunk/end 连续版本和展示序号，工具块稀疏索引 10/3 依块开启顺序映射 0/1，文本和推理增量同时生成实时帧和草稿，校验二者值相等及 `nextIndex`；工具续片省略 `callId`/`name` 时这些属性保持缺省。非展示分片和无活动草稿的增量不推进版本，且不使缓存失效；核对缓存引用稳定、更新生成新引用、旧快照与其对象/数组/分片冻结，以及输出分片与草稿存储隔离。
- [x] 运行 `pnpm --filter @mharness/server exec node --import tsx --test src/agent/assistant-stream-projection.test.ts` 验证 RED。
- [x] 新增 `apps/server/src/agent/assistant-stream-projection.ts`，从现有 `react-agent.ts` 搬移投影规则并以 follow 类型约束对外帧和快照。仅在可观察状态发生变更后用 `#dirty` 物化新冻结快照，冻结草稿分片并与外发对象隔离。确保冻结值保持可赋给现有 `FollowFrame` 快照类型的结构，不修改协议定义、`apps/server/src/session/follow.ts` 或 Web。相同命令验证 GREEN。

## 2.2 生命周期与回调收口

- [x] 在 `apps/server/src/agent/assistant-stream.test.ts` 先核对内部帧不含旧索引且访问器按需提供完整块、原始工具参数、文本、用量、结束原因、工具完整性和诊断流。利用可控提交承诺验证 end 晚于提交确认，提交拒绝后仍可 abandon。
- [x] 在 `apps/server/src/agent/model-turn.test.ts` 先覆盖使用真实驱动分别捕获 `publishStream` 和 `reportError`，保留已有跨通道顺序和终态提交失败的断言。运行 `pnpm --filter @mharness/server exec node --import tsx --test src/agent/assistant-stream.test.ts src/agent/model-turn.test.ts` 验证 RED。
- [x] 在 `apps/server/src/agent/assistant-stream.ts` 私有化累加器、校验器、组装器，移除内部 `#index`，提供只读访问器。保持 ADR 0004 保证的 end 发布顺序。移除 b1 暂用的累加器 `stream` getter 若其余调用点均可通过 Attempt 快照读取。
- [x] 在 `apps/server/src/agent/model-turn.ts` 彻底移除 `ExecutionNotice`，通过 Attempt 访问器结算，保持检测 `PROTOCOL` 优先于正常完成，保留 `STREAM_CLOSED` 默认分支，并去掉溢出重试分支在已提交后多余的 abandon。
- [x] 在 `apps/server/src/agent/react-agent.ts` 用 `AssistantStreamProjection.accept/snapshot` 替换现有投影和缓存，保留 `session/event`、`agent/error` 与目录错误的顺序。
- [x] 迁移 `apps/server/src/agent/{compaction-lifecycle,deepseek-turn,model-replay,model-turn-conclude,model-turn-timeout,model-turn,unified-stream}.test.ts` 的直接调用。同步迁移 `apps/server/src/session/routes-acceptance.test.ts`、`apps/server/src/agent/manager.test.ts`、`apps/server/src/session/directory-events-acceptance.test.ts`、`apps/server/src/session/directory-live.test.ts`、`apps/server/src/tools/batch.test.ts` 与 `apps/server/src/tools/mcp.test.ts` 中直接驱动或手工构造回调的用例。维护需要顺序断言的测试，可在测试里汇合回调输出，并继续检验协议帧和错误内容。运行 `pnpm --filter @mharness/server exec node --import tsx --test "src/agent/*.test.ts" "src/session/directory-*.test.ts" src/session/routes-acceptance.test.ts src/session/follow.test.ts src/tools/batch.test.ts src/tools/mcp.test.ts` 和 `pnpm --filter @mharness/server typecheck` 验证 GREEN。

## 2.3 跨包验收

- [x] 运行 `pnpm typecheck`、`pnpm --filter @mharness/server test`（含 packages/session 测试）和 `pnpm --filter @mharness/web test`。检查 `routes-acceptance.test.ts` 的事件先于结束帧与提交失败后的 abandoned、`terminal-eviction-acceptance.test.ts` 的终态故障重连、真实 SQLite 重开和前端重连；核对协议包与 Web 源码零变动。
- [x] 执行 `openspec validate refactor-assistant-stream-pipeline --strict` 与 `git diff --check`，逐项核对中文 JSDoc 与 diff 中的现有断言。

## 验收结果

- 服务端与会话测试 834 项通过，全仓类型检查通过。
- Web 测试共 375 项通过。默认并发的首次运行有 fixture 超时和后续断言失败，重跑仅将 VITEST_MAX_WORKERS 设为 4，沿用同一测试命令与原有断言和超时设置。
- OpenSpec 严格校验与 Git 差异检查通过；Web、会话包和 follow handler 源码无差异。
