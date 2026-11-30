# Tasks

## 1. 依赖安装与模型运行边界扩展

- [x] 1.1 在 `apps/server/package.json` 新增 `@earendil-works/pi-ai` 依赖并安装，验证 `pnpm -r run typecheck` 通过且不引入其他包变更。
- [x] 1.2 在 `apps/server/src/model/adapter.ts` 与 `apps/server/src/model/runtime.ts` 向后兼容地新增按模型动态能力解析接口（`resolveModel?(model)`、`listModels?()`、`validateParams?(params, model?)`、可选 `inputModalities?: readonly ("text" | "image")[]`）与 `LlmRuntime.listModels(provider?)`，缺失时回退静态 `modelBudgets` / `modelInfo`；在 `apps/server/src/model/runtime.test.ts` 补齐动态解析、`prepareForSameRoute` 派生请求、未知模型拒绝、只读目录查询与既有静态 Adapter 兼容测试并运行通过。

## 2. Pi-AI 目录解析、路由配置与 Provider 构建

- [x] 2.1 实现 `apps/server/src/model/providers/pi-ai/catalog.ts`：内置目录查询、`models` / `modelOverrides` 合并、保守 `input` 模态回退（目录模型保留原值，手工模型回退 `defaultInput` / `["text"]`）、`compat` 字段合并与针对 `@earendil-works/pi-ai` 类型的编译期漂移门禁；编写 `apps/server/src/model/providers/pi-ai/catalog.test.ts` 并运行通过。
- [x] 2.2 实现 `apps/server/src/model/providers/pi-ai/provider.ts`：双路径 `Provider` 构建（命中 `catalogProvider` 且未覆写 `api` 时复用内置 Provider；否则按 `openai-completions` / `openai-responses` / `anthropic-messages` 协议表经 `createProvider` 构建）及请求级凭据桥接；编写 `apps/server/src/model/providers/pi-ai/provider.test.ts` 并运行通过。
- [x] 2.3 实现 `apps/server/src/model/providers/pi-ai/config.ts`：使用 `zod` v4 校验 `config/models.json`（含顶层可选 `default` 及其引用路由/模型合法性校验、内置路由 `mock`/`deepseek` 冲突拒绝、`baseUrl` URL 安全校验、`headers` 合法性校验、手工路由必填与可服务性检查）及文件加载（默认路径缺失降级、显式路径或非法文件 fail-fast）；编写 `apps/server/src/model/providers/pi-ai/config.test.ts` 并运行通过。

## 3. 同步上下文转换与流式事件翻译

- [x] 3.1 实现 `apps/server/src/model/providers/pi-ai/context.ts`：独立同步 `ModelInput` → `pi-ai` `Context` 转换（系统提示、文本、非空 `assistant.reasoning` → `thinking`、工具参数 `JSON.parse` 容错 `{}`、`tool` 消息从前置调用回查 `toolName` 且缺省 `"unknown"` / 空文本 `"(no output)"`、跨 Step 重复 `callId` 确定性同步重映射）；编写 `apps/server/src/model/providers/pi-ai/context.test.ts` 并运行通过。
- [x] 3.2 实现 `apps/server/src/model/providers/pi-ai/stream.ts`：`AssistantMessageEvent` → `StreamChunk` 翻译（对齐 `BlockAssembler` 的 `tool-call-delta` 缓冲与 `JSON.stringify` 闭合）、`usage` 映射、`isContextOverflow` + 文本归类 `CONTEXT_WINDOW_EXCEEDED`、空 `stop` → `EMPTY_RESPONSE`、无终态断流 → `STREAM_CLOSED` 与错误文本归类（`AUTH` / `RATE_LIMIT` / `TIMEOUT` / `TRANSPORT` / `UNKNOWN`）；编写 `apps/server/src/model/providers/pi-ai/stream.test.ts`（含 `BlockAssembler` 联调断言）并运行通过。

## 4. Pi-AI 通用 Adapter 核心与服务端装配

- [x] 4.1 扩展 `ResolvedModelDescriptor.validateParams?` / `generate?` 及 `LlmRuntime.#prepareWithAdapter` 显式委派快照绑定（向后兼容，并在 `runtime.test.ts` 补齐跨阶段快照冻结与移除模型后 `prepareForSameRoute` 校验测试），并实现 `apps/server/src/model/providers/pi-ai/adapter.ts` 与 `index.ts`：不可变 `(profiles, Models)` 快照在 `prepare()` / `resolveModel()` 时冻结并贯通 `validateParams`、`generate()` 与 `prepareForSameRoute()`、`resolveModel` / `listModels` / `includesAssistantReasoning`（按 `model.reasoning`）、推理词汇双向映射（`"none"` ↔ `"off"`）、准备阶段拒绝 `stop` 与不支持推理档位（含非推理模型传入 `reasoningEffort`）、`apiKeyEnv` 缺失报 `LlmError("AUTH")`、`maxRetries: 0`、以首个远端有效事件（排除初始 `start`）为界的累计扣减双阶段超时（`requestTimeoutMs` / `idleTimeoutMs`）及取消/提前退出不阻塞清理；编写 `apps/server/src/model/providers/pi-ai/adapter.test.ts` 并运行通过。
- [x] 4.2 在 `apps/server/src/app.ts` 接入静态配置文件加载（`config/models.json` / `MHARNESS_MODELS_CONFIG`）、多路由注册、内置 `mock` 与直连 `deepseek` 保留、`环境变量 > config.default > mock` 默认路由选择及统一透传 `businessModel.disableReasoningEffort`（移除 `provider === "deepseek"` 硬编码）；新增 `config/models.example.json` 并将 `config/models.json` 加入 `.gitignore`；编写 `apps/server/src/pi-ai-assembly.test.ts`（覆盖配置降级、冲突拒绝、环境变量覆盖、压缩摘要关闭推理及 pi-ai 路由在完整 Turn / 上下文超限恢复链路中的行为）并运行 `pnpm -r run typecheck` 与 `pnpm --filter @mharness/server test` 验证全量通过。

## Delivery Batches

- **B1（运行边界与配置底座）**：任务 `1.1`、`1.2`、`2.1`、`2.2`、`2.3`；前置批次：无；分支：`feat/add-pi-ai-universal-adapter-b1`；基线提交：`4d5aa940d384a7c18d3ff0643c6db2e570bbc044`；工作树：`.worktrees/add-pi-ai-universal-adapter-b1`；交付提交：`d14b7e203ce1a6934bb9895c8a02b00c389c3cbf`（`main`）；状态：`done`
- **B2（转换、通用 Adapter 与服务端装配）**：任务 `3.1`、`3.2`、`4.1`、`4.2`；前置批次：`B1`；分支：`feat/add-pi-ai-universal-adapter-b2`；基线提交：`d14b7e203ce1a6934bb9895c8a02b00c389c3cbf`；工作树：`.worktrees/add-pi-ai-universal-adapter-b2`；交付提交：`5e76deb71556df8334496e46247203da724ca177`（`main`）；状态：`done`

## Workflow follow-up

- 待所有交付批次通过验收与双独立代码审查并提交后，执行溯源检查并经显式确认归档本 OpenSpec 变更。
