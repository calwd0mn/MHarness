# Design

## Context

参见 `proposal.md` 的动机与范围。当前 MHarness 的模型接入层位于 `apps/server/src/model/`：
- `adapter.ts` 定义 `ModelAdapter`、`ModelRequest`、`StreamChunk`、`LlmError`、`ModelInfo`、`ModelBudget`；
- `runtime.ts` 的 `LlmRuntime` 负责按 `route.provider` 选择 Adapter、校验与合并生成参数、冻结 `PreparedModel` 快照并归一化终态；
- `providers/mock.ts` 与 `providers/deepseek.ts` 为现有两个实现，并在 `apps/server/src/app.ts` 中通过环境变量硬编码装配。

现状存在三处制约通用多模型 Adapter 落地的结构约束：
1. `ModelAdapter.modelInfo` 与 `validateParams(params)` 不感知 `route.model`，无法表达同一 Provider 下不同模型的独立容量、模态与推理档位。
2. `BlockAssembler`（`apps/server/src/agent/assistant-stream.ts`）要求每个 `tool-call-delta` 携带非空 `id` 与 `name`，且 `agent-execution` 主规范要求双阶段超时（`requestTimeoutMs` / `idleTimeoutMs`）与及时资源清理。
3. MHarness 压缩摘要逻辑约定关闭推理为 `"none"`，而 `@earendil-works/pi-ai` 使用 `"off"`。

## Goals / Non-Goals

**Goals:**
- 以零破坏、向后兼容的方式扩展 `ModelAdapter` / `LlmRuntime`，支持按 `(provider, model)` 解析能力（含可选 `inputModalities`）与只读目录枚举 `listModels()`。
- 在 `apps/server/src/model/providers/pi-ai/` 实现模块化的通用 `pi-ai` Adapter，支持内置目录 Provider 复用（含 `catalogProvider` 别名）与手工声明兼容网关（`openai-completions` / `openai-responses` / `anthropic-messages` + `compat` 开关与漂移门禁）。
- 通过 `config/models.json`（支持 `MHARNESS_MODELS_CONFIG` 覆盖）提供静态多路由配置，密钥仅通过 `apiKeyEnv` 引用环境变量，并保留 `mock` 与直连 `deepseek` 为不可覆盖内置路由。
- 严格满足 MHarness 既有的双阶段超时、`LlmErrorCode` 归一化、`CONTEXT_WINDOW_EXCEEDED` 检测、跨 Step 重复 `callId` 重映射及取消资源释放约定。

**Non-Goals:**
- 不修改 `ModelMessage` 的纯文本 `text: string` 结构。
- 不在配置或选项中预埋无消费方的图片附件死参数（如 `resolveAttachments`、`maxRequestImageBytes`、`requestImagePixelBudget`）。
- 不修改 `packages/session/src/events.ts`（本期不做 `ReplayEnvelope` 持久化、图片多模态、OAuth 登录与远端 `/models` 发现）。
- 不引入运行时热重载或前端模型选择器 UI（但数据结构与目录接口为后续平滑增量预留）。

## Decisions

### 1. 向后兼容的 `ModelAdapter` / `LlmRuntime` 按模型解析扩展
- **决定**：在 `ModelAdapter` 上新增可选方法 `resolveModel?(model: string): ResolvedModelDescriptor`、`listModels?(): readonly ModelSummary[]`，并将 `validateParams?(params: GenerationParams, model?: string)` 扩展为接收可选 `model`。`ResolvedModelDescriptor` 与 `ModelSummary` 均包含可选 `readonly inputModalities?: readonly ("text" | "image")[]`，且 `ResolvedModelDescriptor` 可选提供绑定当次快照的 `validateParams?(params)` 与 `generate?(request, signal)` 入口。`LlmRuntime.#prepareWithAdapter` 以 `adapter.resolveModel !== undefined` 作为动态/静态分界，优先调用 `resolved.validateParams`，并在提供 `resolved.generate` 或 `resolved.validateParams` 时通过显式委派包装对象将冻结快照绑定到 `PreparedModel` 与 `prepareForSameRoute`；`LlmRuntime` 新增 `listModels(provider?)`（仅枚举静态实例）。
- **备选与取舍**：直接将 `ModelAdapter` 改为强制动态接口会无谓波及 `mock.ts`、`deepseek.ts` 及全部既有单元测试；可选扩展零回归风险，同时让多路由静态实例在 `prepare()` → `generate()` / `prepareForSameRoute()` 跨阶段严格锁定同一不可变快照（含参数校验与生成）。

### 2. 双路径 `Provider` 构建与 `catalogProvider` 别名（`provider.ts` + `catalog.ts`）
- **决定**：参考 DSH 的 `dsh-llm-pi-ai`：
  - 若路由解析出的目录键（`profile.catalogProvider ?? routeKey`）命中 `@earendil-works/pi-ai/providers/all` 内置目录且未覆写 `api`，直接复用内置 `Provider`（保留其专有协议与默认目录），仅替换 `models` / `baseUrl` / `auth`；
  - 若不在内置目录或显式覆写 `api`，通过 `createProvider()` 与受控协议表（`openai-completions`、`openai-responses`、`anthropic-messages`）组装；
  - 对 `compat`（`OpenAICompletionsCompat`、`OpenAIResponsesCompat`）、`thinkingFormat`、`maxTokensField`、`cacheControlFormat`、`chatTemplateVar`、`ModelThinkingLevel` 与 `inputModalities` 建立编译期 `Record<..., ...>` 漂移门禁。
  - `mock` 与 `deepseek` 为内置不可覆盖路由键，配置同名键时启动 fail-fast；想通过 `pi-ai` 复用内置 `deepseek` 目录时使用自定义路由键 + `catalogProvider: "deepseek"`。
- **备选与取舍**：允许配置覆盖内置 `deepseek` 虽可少写一个别名，但会破坏现有直连 `deepseek` 验收路径与测试预期；增加 `catalogProvider` 既零冲突，又天然支持对同一内置 Provider 配置多条不同代理/端点路由。

### 3. 静态 JSON 配置与凭据边界（`config.ts`）
- **决定**：使用 `zod` v4 校验 `config/models.json`（可用 `MHARNESS_MODELS_CONFIG` 覆盖），顶层为 `{ default?: { provider, model }, providers: Record<string, PiAiProviderProfile> }`。文件不存在时优雅降级为仅注册 `mock` 与直连 `deepseek`；存在但 JSON 畸形、Schema 非法或路由不可服务（如手工路由缺 `api` / `baseUrl` / 非空 `models`、`modelOverrides` 与 `models` 并存或点名不存在目录模型、路由键冲突、`baseUrl` 含 userinfo/query/fragment、`headers` 非法）时启动报错拒绝。
- 凭据解析：密钥绝不写入配置文件，仅通过 `apiKeyEnv` 指定环境变量名。配置了 `apiKeyEnv` 但运行期环境变量缺失或为空时，直接以 `LlmError("AUTH")` 失败，不静默回退；省略 `apiKeyEnv` 时目录路由交由 `pi-ai` 原生环境发现，手工网关允许无 key 或经 `headers` 鉴权。
- 模态与容量回退：`defaultContextWindow` 默认 `262_144`、`defaultMaxTokens` 默认 `32_768`（仅作 `ModelBudget.defaultOutputTokens` 回退，不自动设为请求 `maxOutputTokens`）、`defaultInput` 默认 `["text"]`（目录模型保留目录原 `input`，手工模型保守回退，避免高估视觉能力）。
- **备选与取舍**：YAML 需新增第三方解析依赖；TS 配置易污染 git 工作树；JSON + `.gitignore` + `config/models.example.json` 零额外依赖且贴合 MHarness 现状。

### 4. 内部不可变快照与推理词汇桥接（`adapter.ts`）
- **决定**：`PiAiAdapter` 接收 `profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>`（或等价静态包装），缓存按引用标识的不可变快照 `{ profiles, models: Models }`，每次 `prepare()` / 请求消费前捕获同一快照，避免未来接入动态配置时在途请求漂移。
- 推理强度映射：对外统一暴露 `"none"`，内部传给 `pi-ai` 时映射为 `"off"`（且 `"off"` 转换为省略 `reasoning` 选项），其余档位 `minimal / low / medium / high / xhigh / max` 原样透传；不支持 `stop` 停止序列，在 `validateParams` 阶段直接抛 `RangeError` 拒绝。
- 在 `apps/server/src/app.ts` 移除 `provider === "deepseek"` 硬编码，统一将 `businessModel.disableReasoningEffort` 透传给压缩摘要；默认激活模型优先级为 `环境变量 > config/models.json 的 default > mock`。

### 5. 独立同步上下文转换与跨 Step 重复 `callId` 重映射（`context.ts`）
- **决定**：将 `ModelInput` → `pi-ai` `Context` 独立为 `context.ts` 纯同步模块，与 `adapter.ts` 的流与超时循环隔离，方便后续接入图片附件时局部扩展。
  - `assistant.reasoning` 非空时转为 `{ type: "thinking", thinking }`；`includesAssistantReasoning` 按目标模型 `model.reasoning` 返回。
  - `tool` 消息从前置 `assistant.toolCalls` 按 `callId` 回查 `toolName`（找不到兜底 `"unknown"`），空文本兜底 `"(no output)"`。
  - 工具参数 `arguments` 字符串经 `JSON.parse` 转为对象（畸形非对象兜底 `{}`）。
  - 单次请求投影内若检测到跨消息重复的 `callId`，按出现顺序确定性重映射 `toolCall.id` 与后续配对 `toolResult.toolCallId`，满足主规范的请求内 ID 唯一要求。

### 6. 流翻译、双阶段超时与错误归类（`stream.ts` + `adapter.ts`）
- **决定**：
  - `streamSimple` 固定传 `maxRetries: 0` 关闭 SDK 隐式重试。
  - 双阶段超时包装：发起请求后以 `requestTimeoutMs` 计时，收到首个远端有效事件（`text_*` / `thinking_*` / `toolcall_*` / `done` / `error`，排除 `pi-ai` 本地同步发出的 `start`）后切换至 `idleTimeoutMs`；超时或上游 `AbortSignal` 触发时立即中止内部 `AbortController` 并抛 `LlmError("TIMEOUT", { timeoutPhase })` / `LlmError("ABORTED")`，迭代提前退出时异步触发清理且不无限等待不合作的底层流。
  - `BlockAssembler` 对齐：`toolcall_start` 发出 `block-start`；在 `id` 与 `name` 均非空前暂存 `toolcall_delta` 增量，就绪后合并发出，避免触发 `BlockAssembler` 的严格 `PROTOCOL` 拒绝；`toolcall_end` 以 `JSON.stringify(event.toolCall.arguments)` 交付 `block-end`。
  - 错误归类：复用 `isContextOverflow(message, contextWindow)` 与超限文本模式归类为 `CONTEXT_WINDOW_EXCEEDED`；空内容 `stop` → `EMPTY_RESPONSE`；流无 `done`/`error` 提前结束 → `STREAM_CLOSED`；`error` 文本按模式归类为 `AUTH`（401/403）、`RATE_LIMIT`（429/rate limit）、`TIMEOUT`、`TRANSPORT`（断流/网络/socket）、其余归为 `UNKNOWN`（原始信息放 `cause`，向调用方仅暴露 `LlmError` 固定安全文案）。

## Risks / Trade-offs

- **[`pi-ai` 压平底层错误导致无法获取精确 HTTP 状态码与 `Retry-After`]** → 保留直连 `deepseek` Adapter 为孪生实现；在 `stream.ts` 用明确的文本分类规则覆盖常见 `AUTH` / `RATE_LIMIT` / `TIMEOUT` / `TRANSPORT` / `CONTEXT_WINDOW_EXCEEDED`，并将原错误保留在 `cause` 供服务端日志诊断。
- **[缺少 `ReplayEnvelope` 时 Anthropic / Gemini 推理模型多轮工具调用回放降级]** → 本期明确采用 `foreignAssistant` 降级，不破坏 `packages/session` 持久契约；后续如需原生签名回放，可在 `assistant/message` 增加可选 `replayState` 平滑升级。
- **[`pi-ai` 升级引入新 compat/modality 字段导致静默漂移]** → 通过编译期 `satisfies Record<..., ...>` 漂移门禁在 `typecheck` 阶段暴露变更。
- **[`config/models.json` 中的自定义 `headers` 可能携带敏感标头]** → 文档与示例明确要求凭据走 `apiKeyEnv`，且 `headers` 仅停留于 Adapter 内部，不进入 `request/header` 或会话日志。
