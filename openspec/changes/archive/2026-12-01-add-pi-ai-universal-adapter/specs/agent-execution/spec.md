# Spec Delta

## ADDED Requirements

### Requirement: 按模型动态解析能力与只读目录查询
`LlmRuntime` 与 `ModelAdapter` SHALL 支持按模型标识解析独立的容量、推理能力、是否发送助手推理及可选输入模态（`inputModalities`），并暴露只读模型目录查询。未实现动态解析的既有 Adapter SHALL 回退到静态容量与模型信息，保持向后兼容。

#### Scenario: 多模型 Adapter 按具体模型准备快照
- **WHEN** 调用方通过 `LlmRuntime` 为同一 Provider 下的不同模型分别执行准备
- **THEN** 每个准备快照取得对应模型各自的 `contextWindow`、输出预留、推理档位与 `inputModalities`，不相互覆盖；请求未登记模型时在准备阶段报错拒绝

#### Scenario: 既有静态 Adapter 向后兼容
- **WHEN** `mock` 或直连 `deepseek` 等未实现动态解析方法的 Adapter 接入 `LlmRuntime`
- **THEN** 仍按原静态 `modelBudgets` 与 `modelInfo` 完成准备与参数校验，既有行为不变

#### Scenario: 查询已注册 Provider 的只读模型目录
- **WHEN** 调用方通过 `LlmRuntime` 查询全部或指定 Provider 的模型目录
- **THEN** 返回包含模型标识、显示名、容量与可选 `inputModalities`、推理能力的只读清单，且不包含凭据信息

### Requirement: 静态多提供方模型配置文件与路由保护
服务端启动时 SHALL 支持从 `config/models.json`（可通过 `MHARNESS_MODELS_CONFIG` 指定路径）加载并校验多提供方路由配置。配置文件不存在时 SHALL 优雅降级为仅注册内置 `mock` 与直连 `deepseek`；存在但格式非法、路由不可服务或与内置不可覆盖路由（`mock`、`deepseek`）重名时 SHALL 拒绝启动。默认激活路由优先级 SHALL 为环境变量高于配置文件 `default`，均未指定时回退 `mock`。

#### Scenario: 配置文件缺失时优雅降级
- **WHEN** 默认路径未提供 `config/models.json` 且未设置 `MHARNESS_MODELS_CONFIG`
- **THEN** 服务端正常启动，仅注册 `mock` 与直连 `deepseek`，默认使用环境变量指定路由或 `mock`

#### Scenario: 配置文件包含冲突路由或非法字段
- **WHEN** 配置文件声明了 `mock` 或 `deepseek` 路由键，或手工路由缺少协议、合法 HTTP(S) `baseUrl` 或非空 `models` 列表
- **THEN** 启动阶段立即报错拒绝，不开放 HTTP 服务

#### Scenario: 环境变量覆盖配置文件默认模型
- **WHEN** 配置文件声明了顶层 `default` 路由，且环境变量同时设置了 `MHARNESS_MODEL_PROVIDER` 与 `MHARNESS_MODEL_NAME`
- **THEN** 服务端优先采用环境变量指定的路由与模型；未设置环境变量时采用配置文件 `default`

### Requirement: 通用多提供方路由构建与凭据解析
通用多提供方 Adapter SHALL 支持复用内置目录 Provider（含通过可选 `catalogProvider` 指定别名）与手工声明兼容网关（`openai-completions`、`openai-responses`、`anthropic-messages` 及协议 `compat` 开关）。目录模型未覆写模态时 SHALL 保留目录原值，手工声明模型未声明模态时 SHALL 保守回退为 `["text"]`。配置了 `apiKeyEnv` 但环境变量缺失或为空时 SHALL 以 `AUTH` 失败且不静默回退。

#### Scenario: 通过别名复用内置目录 Provider
- **WHEN** 配置文件声明路由 `deepseek-pi` 并指定 `catalogProvider: "deepseek"` 且未覆写协议
- **THEN** 该路由复用内置 `deepseek` 目录的模型元数据与协议实现，不与内置直连 `deepseek` 路由冲突

#### Scenario: 显式配置的凭据环境变量为空
- **WHEN** 路由配置了 `apiKeyEnv` 但对应环境变量未设置或仅含空白字符，随后发起模型请求
- **THEN** 请求立即以 `AUTH` 失败，不静默回退到其他环境变量，且不向远端发送请求

#### Scenario: 手工声明兼容网关的模态与容量回退
- **WHEN** 手工声明网关的模型条目未显式设置 `input`、`contextWindow` 或 `maxTokens`
- **THEN** `inputModalities` 保守回退为路由 `defaultInput`（缺省 `["text"]`），容量回退为路由默认上下文窗口与默认输出预留，且默认输出预留不自动作为请求 `maxOutputTokens` 上限

### Requirement: 通用适配器的推理词汇映射与参数约束
通用 Adapter SHALL 对外统一使用 `"none"` 表示关闭推理，并在与底层交互时双向映射，其余支持的推理档位原样透传。压缩摘要调用 SHALL 依据当前生效模型的 `disableReasoningEffort` 决定是否关闭推理，不硬编码特定 Provider 名称。请求携带通用适配器不支持的 `stop` 序列或不受支持的推理档位时 SHALL 在准备阶段拒绝。

#### Scenario: 关闭推理在通用适配器与压缩摘要间一致生效
- **WHEN** 通用适配器服务的推理模型支持关闭推理，调用方请求 `reasoningEffort: "none"` 或触发会话压缩摘要
- **THEN** 准备阶段识别其支持关闭推理，实际请求按关闭推理发送且不再依赖 `provider === "deepseek"` 硬编码

#### Scenario: 传入不支持的停止序列
- **WHEN** 调用方为通用适配器路由传入 `stop` 参数
- **THEN** 在准备阶段即抛出参数错误拒绝，不发起远端网络请求

### Requirement: 通用适配器的流式翻译、双阶段超时与错误归类
通用 Adapter SHALL 关闭底层 SDK 隐式重试（单次调用至多一次远端请求），将底层流事件翻译为满足内容块组装约束的 `StreamChunk`，并以首个远端有效事件为界分别执行 `requestTimeoutMs` 与 `idleTimeoutMs`。底层错误与异常结束 SHALL 归一化为既有 `LlmErrorCode`，包含 `CONTEXT_WINDOW_EXCEEDED`、`EMPTY_RESPONSE`、`STREAM_CLOSED`、`AUTH`、`RATE_LIMIT`、`TIMEOUT`、`TRANSPORT` 与 `UNKNOWN`。

#### Scenario: 首个远端事件前与后续空闲分别触发超时
- **WHEN** 通用适配器发起请求后在 `requestTimeoutMs` 内未收到任何远端有效事件（不含本地初始 `start`），或在收到首个远端文本后超过 `idleTimeoutMs` 未收到后续事件
- **THEN** 分别中止底层请求并以 `TIMEOUT`（`timeoutPhase` 依次为 `request` 与 `idle`）失败，不等待不合作的底层清理

#### Scenario: 工具调用分片标识晚于参数增量到达
- **WHEN** 底层工具调用流在 `id` 或 `name` 尚未就绪前产生参数增量，随后在完整工具块结束时提供解析后的参数对象
- **THEN** 适配器先缓冲待就绪后再交付合法的 `tool-call-delta`，并以 JSON 字符串形式交付 `block-end`，不误触发 `PROTOCOL` 错误

#### Scenario: 上下文超限与空完成归一化
- **WHEN** 通用适配器收到上下文窗口超限错误或无内容块的正常完成响应
- **THEN** 分别归一化为 `CONTEXT_WINDOW_EXCEEDED`（可触发上层压缩恢复）与 `EMPTY_RESPONSE`，不泄露原始凭据

### Requirement: 通用适配器的同步上下文转换与重复调用标识重映射
通用 Adapter SHALL 通过独立同步上下文转换将统一消息投影为底层请求上下文：非空助手推理转为思考块，工具结果从前置助手调用回查工具名（缺省 `"unknown"`，空文本兜底 `"(no output)"`），且同一请求中若出现跨步骤重复的 `callId`，SHALL 确定性同步重映射对应工具调用与结果的引用标识。

#### Scenario: 跨步骤出现相同工具调用标识
- **WHEN** 同一模型请求的历史消息中两个不同步骤的助手工具调用使用了相同的 `callId`
- **THEN** 发送给底层协议的上下文将两次调用及其各自配对的工具结果同步重映射为互不冲突的唯一标识，且不修改持久会话日志
