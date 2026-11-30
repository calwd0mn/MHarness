# 基于 pi-ai 的通用模型接入边界、孪生共存与跨阶段快照冻结

MHarness 需要在不破坏既有直连 `deepseek` 精确传输契约与 `packages/session` 持久日志 Schema 的前提下，以低维护成本接入多模型提供方（OpenAI、Anthropic、DeepSeek 及自定义兼容网关），并为后续前端自选模型与图片多模态扩展保留清晰演进路径。为此确立以下长期架构边界：

1. **双轨孪生共存与保留路由保护**：保留进程内 `mock` 与直连 `deepseek` Adapter（继续拥有精确 HTTP 状态码、`Retry-After`、`stop` 停止序列支持与确定性流生命周期测试），将 `mock` 与 `deepseek` 固定为不可覆盖的内置路由键，配置文件声明同名键时在打开数据库前即 fail-fast 拒绝。基于 `@earendil-works/pi-ai` 的通用 Adapter 承担其余内置目录 Provider 与手工声明兼容网关（`openai-completions`、`openai-responses`、`anthropic-messages` + `compat` 开关及编译期漂移门禁），并允许通过可选 `catalogProvider` 字段以自定义别名复用内置目录 Provider。
2. **向后兼容的按模型动态解析与跨阶段不可变快照冻结**：`ModelAdapter` 通过可选的 `resolveModel?(model)`、`listModels?()` 与 `validateParams?(params, model?)` 升级为按模型解析能力，缺失时整体回退既有静态 `modelBudgets` / `modelInfo`（不跨字段混用）；`LlmRuntime.listModels(provider?)` 跳过函数工厂注册项以避免触发无密钥副作用并深拷贝冻结返回值。动态 Adapter 可在 `ResolvedModelDescriptor` 上附带绑定同次不可变快照的 `validateParams?` 与 `generate?`，`LlmRuntime` 通过显式委派包装对象将其贯通至 `PreparedModel.generate()` 与 `prepareForSameRoute()`，确保运行期配置变更不破坏在途步骤或压缩摘要派生请求。
3. **克制扩展边界与统一推理词汇**：在 `pi-ai` Adapter 边界对外统一关闭推理词汇为 `"none"`（内部双向映射 `pi-ai` 的 `"off"`），压缩摘要统一读取 `PreparedModel.disableReasoningEffort` 而不再硬编码 Provider 名；不支持的 `stop` 与 `topP` 在准备阶段直接拒绝。本期坚持不修改 `packages/session/src/events.ts`（暂不持久化 `ReplayEnvelope`）与 `ModelMessage` 纯文本结构，仅通过保守回退的 `inputModalities`（目录保留原值、手工默认 `["text"]`）和独立同步 `context.ts` 模块为后续图片附件与原生回放预留平滑增量位。

这一选择以「在 `pi-ai` 路径下接受上游 SDK 压平部分精确 HTTP 状态码、暂不支持 `stop`/`topP` 与跨轮原生签名回放降级」换取了零侵入既有 Session 持久契约、零回归保留直连 `deepseek` 能力以及后续接入前端模型选择器、动态热配置与多模态附件的低返工成本。

来源 `add-pi-ai-universal-adapter`（归档于 `@openspec/changes/archive/2026-12-01-add-pi-ai-universal-adapter/design.md`）。
