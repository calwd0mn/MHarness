# 共享 Assistant 流式契约实施计划

目标是让服务端和浏览器共用模型流契约与无损编解码。本批保留原有 follow SSE 与持久化行为。

## 1.1 共享契约

- 先在 `packages/session/src/api/assistant-stream.test.ts` 从 `contracts.ts` 引入共享 API，验证结束原因及诊断值的边界、工具完整块与增量字段的空字符串差异、用量与索引范围、`time`、`time0`、`dt` 的负数、负零和安全整数边界，以及各聚合记录的非空与条数约束。验证压缩快照冻结、回拨还原、旧诊断单片无损以及强类型和宽松重载的声明行为。
- 运行 `pnpm --filter @mharness/server exec node --import tsx --test ../../packages/session/src/api/assistant-stream.test.ts`，观察共享导出缺失。
- 在 `packages/session/src/api/assistant-stream.ts` 定义 Zod 契约，沿用模型索引和终态字段，显式拒绝时间的负零。迁移线上压缩和诊断展开逻辑，复用 `../events.ts` 的 JSON 快照。执行层仍校验跨分片状态，诊断重载仍保留任意合法 JSON 的单条分片。通过 `packages/session/src/api/contracts.ts` 导出并维护中文 JSDoc。
- 重跑单测及 `pnpm --filter @mharness/session typecheck`。

## 1.2 服务端复用

- 在 `apps/server/src/agent/assistant-stream.test.ts` 验证服务端入口与共享编解码的运行时身份，观察现有两入口不一致。运行 `pnpm --filter @mharness/server exec node --import tsx --test src/agent/assistant-stream.test.ts`。
- `apps/server/src/model/adapter.ts` 复用共享结束原因和校验，保留 `LlmError`、固定文案和既有公共导出。用共享失败代码类型约束固定文案映射。 `apps/server/src/model/stream-types.ts` 复导出共享类型。 `apps/server/src/agent/assistant-stream.ts` 复用并复导出共享编解码，保留 `StreamProtocolValidator`、`BlockAssembler`、`AssistantStreamAttempt` 与现有内部帧。
- 重跑入口测试并运行 `pnpm --filter @mharness/server typecheck` 与 `pnpm --filter @mharness/server test`，后者覆盖服务端和 session 全量单测。

## 计划评审核对

- 用 `pnpm --filter @mharness/session typecheck` 核验重载声明的红灯和绿灯，tsx 定向测试只核验运行期。
- 用兼容用例固定 `isLlmFinishReason` 对额外字段和非 TIMEOUT 错误中合法 `timeoutPhase` 的接收行为。 `LlmError.toFinishReason()` 依旧只为 TIMEOUT 生成此阶段字段。
- 实时记录的单片分支使用 `streamChunkSchema`。诊断展开绕开实时 schema，保留 null 和其他合法 JSON 单片及额外字段。
