# Proposal

## Why

MHarness 当前仅支持进程内 `mock` 与直连 `deepseek` 两个模型 Adapter，且 `ModelAdapter.modelInfo` 与 `validateParams` 停留在静态单模型粒度，无法通过配置接入 OpenAI、Anthropic、OpenRouter 或各类 OpenAI/Anthropic 兼容网关。为使 MHarness 以低维护成本支持多模型提供方与自定义兼容网关，并为后续前端自选模型及图片附件扩展预留清晰边界，需要参考 DSH 的 `@deepseek-ai/dsh-llm-pi-ai` 基于 `@earendil-works/pi-ai` 构建通用模型 Adapter。

## What Changes

- **扩展模型接入边界（向后兼容）**：在 `ModelAdapter` 与 `LlmRuntime` 上新增按 `(provider, model)` 动态解析模型能力与容量的可选接口（`resolveModel?(model)`、`listModels?()`、`validateParams?(params, model?)`），并透出可选只读 `inputModalities?: readonly ("text" | "image")[]`，保持既有 `mock` 与直连 `deepseek` 零回归兼容。
- **新增基于 `@earendil-works/pi-ai` 的通用模型 Adapter**：在 `apps/server/src/model/providers/pi-ai/` 实现模块化的通用 Adapter（`adapter.ts`、`provider.ts`、`catalog.ts`、`config.ts`、`context.ts`、`stream.ts`），支持：
  - 内置目录 Provider 复用（含可选 `catalogProvider` 别名）与手工声明网关（`openai-completions`、`openai-responses`、`anthropic-messages` + `compat` 兼容开关及 TypeScript 漂移门禁）；
  - 内部不可变 `(profiles, Models)` 快照按次冻结；
  - 推理档位词汇双向映射（对外统一 `"none"` ↔ 内部 `"off"`，其余档位透传）；
  - 独立 `context.ts` 同步纯文本/推理/工具上下文转换（含 `toolName` 回查与跨 Step 重复 `callId` 确定性重映射）；
  - 严格对齐 `BlockAssembler` 的流分片翻译、双阶段超时（`requestTimeoutMs` / `idleTimeoutMs`）、`maxRetries: 0`、上下文超限检测（`CONTEXT_WINDOW_EXCEEDED`）与既有 `LlmErrorCode` 归一化。
- **新增静态多 Provider 配置文件与启动装配**：支持读取 `config/models.json`（可通过 `MHARNESS_MODELS_CONFIG` 覆盖，附 `config/models.example.json` 模板并将 `config/models.json` 加入 `.gitignore`），以 `zod` v4 校验 Schema；保留 `mock` 与直连 `deepseek` 为不可覆盖内置路由；支持顶层可选 `default: { provider, model }` 与环境变量覆盖；移除 `apps/server/src/app.ts` 中 `provider === "deepseek"` 硬编码，统一透传 `businessModel.disableReasoningEffort`。
- **明确不做（非目标）**：不改动 `ModelMessage` 的纯文本 `text: string` 结构、不预埋无消费方的附件死参数、不改动 `packages/session/src/events.ts`（本期暂不做 `ReplayEnvelope` 持久化、图片多模态、OAuth 登录与远端 `/models` 发现）。

## Capabilities

### New Capabilities

<!-- 本次模型接入层扩展归属既有 `agent-execution` 能力边界，不引入重叠的新顶级能力。 -->

### Modified Capabilities

- `agent-execution`: 扩展 `LlmRuntime` / `ModelAdapter` 按模型解析能力与目录查询、新增基于 `pi-ai` 的多提供方通用 Adapter（含内置目录与自定义兼容网关配置、双阶段超时、流翻译与错误归类）以及服务端启动装配规则。

## Impact

- **受影响代码**：
  - `apps/server/package.json`（新增 `@earendil-works/pi-ai` 依赖）
  - `apps/server/src/model/adapter.ts`、`apps/server/src/model/runtime.ts`
  - `apps/server/src/model/providers/pi-ai/*`（新增）
  - `apps/server/src/app.ts`
  - `config/models.example.json`（新增）、`.gitignore`
- **不受影响边界**：`packages/session`、`packages/session-sqlite`、`apps/web`、`apps/server/src/model/providers/deepseek.ts`、`apps/server/src/model/providers/mock.ts` 保持原行为与契约不变。
