# Task 2.6 真实 Provider 接入实施计划

状态为待用户批准。当前参考基线为 `main` 的 `2f5456b`，OpenSpec 任务 6.2 已完成。以现行 `agent-harness-prototype/tasks.md` 的 2.6、`design.md` §3、§3.1、§3.2 和 §8.1，以及 `agent-execution`、`execution-streaming` 的相关规格为验收依据。

## 按 DSH 对齐模型流与 Attempt

现有设计已指定 `AssistantStreamAttempt`。当前代码在 Turn 驱动里合并承担了分片缓存、内容组装、实时发布和结算。接入首个真实 Provider 前，先把这些职责移到明确的模型流和 Attempt 边界，再用 Mock 回归已有执行行为。

| 类型或模块 | 持有的语义与职责 |
| --- | --- |
| `StreamChunk` | Adapter、Runtime、Agent 共用一套模型流类型，收拢 `AdapterChunk` 和 `LlmChunk`。按 DSH 定义 `block-start`、带内容块索引的 `text-delta`、`reasoning-delta`、`tool-call-delta`、携带完整内容块的 `block-end`、`usage` 和 `finish`。Runtime 仍负责将抛错和取消归一成唯一终态。内容块索引贯穿文字、推理和工具调用。 [DSH StreamChunk](https://github.com/deepseek-ai/deepseek-harness/blob/39163dd30f703a79079e2d2446545cff3c453738/packages/llm/llm/src/types.ts#L487-L511) |
| `AssistantStreamAccumulator` | 接收分片时做一次脱离原对象的时间快照，增量积累紧凑记录，可按原边界、顺序和相对毫秒重放。保留现有记录外壳，新增模型流标签随原始会话事件交付，旧日志继续按原值读取。 [DSH Accumulator](https://github.com/deepseek-ai/deepseek-harness/blob/39163dd30f703a79079e2d2446545cff3c453738/packages/llm/llm/src/assistant-stream.ts#L90-L146) |
| `BlockAssembler` | 以内容块索引跟踪分片，按块首次出现顺序组装。每块以第一次 `block-end.block` 携带的完整内容为准，该块后续增量和重复关闭均沿用首次结果。提供已关闭的工具块、可展示的部分文字、用量和模型终态。原始参数字符串交给工具层解析及校验。 [DSH BlockAssembler](https://github.com/deepseek-ai/deepseek-harness/blob/39163dd30f703a79079e2d2446545cff3c453738/packages/llm/llm/src/assembler.ts#L22-L89) |
| `AssistantStreamAttempt` | 每次模型请求各有一个实例，拥有 `attemptId`、开始/结束状态、分片计数和两个聚合器。一次 `push` 将同一分片快照交给组装、记录和实时发布。Turn 驱动选定结算事件并传入追加动作，Attempt 在追加成功后发布一次 `end: committed`。已发布 `start` 且无法取得结算事件引用时发布 `end: abandoned`。 [DSH AssistantStreamAttempt](https://github.com/deepseek-ai/deepseek-harness/blob/39163dd30f703a79079e2d2446545cff3c453738/packages/core/agent-loop/src/assistant-stream.ts#L16-L110) |

### 影响范围和时序

| 位置 | 需要调整或重点回归的行为 |
| --- | --- |
| Turn / Step / Attempt | Turn 驱动继续拥有步数、工具超时预算、Step/Turn 结算和取消决策。每次模型调用新建 Attempt，模型续答也建立新实例。Step 可包含模型生成及随后的工具批次。给未来同一 Step 的模型重试保留独立 Attempt 的归属，当前 2.6 仍执行现有推进策略。 |
| 请求准备与前置检查点 | 每次模型请求从当时的会话前缀派生输入和配置快照，先 `flush()`。取得流对象并检查取消后才发布 `start`。覆盖检查点失败、取流同步失败、开始前取消和开始后零分片等分支。新实例不能继承上次的分片、usage、结束原因或索引。 |
| 模型结算和工具派发 | Turn 驱动结合 `finish` 和块状态选择 `assistant/message` 或 `assistant/attempt`，并映射到 Session 的 `finishReason`、`reason` 和 `turn/end`。`tool-calls` 要求至少一个工具块，且所有工具块均已关闭并结构完整。工具层继续解析 JSON、校验参数、应用权限策略及审批。Assistant 结算追加后才能发 `end: committed`，工具正文须通过已有落盘检查点和取消门。失败 Attempt 保存可安全记录的诊断流。 |
| 工具续答和 Step 推进 | 工具结果归属声明所在的 Step，以 `turn / step / callId` 配对。需要续答时，在工具结果和 `step/end` 写入并通过检查点后追加下一 `step/start`，重新准备请求并启动新 Attempt。验收复用同一 `callId` 的两个 Step、结果失败及不可继续的分支、达到步数上限和 `concludeTurn`。 |
| ReActAgent / follow / Web | 在 `ReActAgent` 的对外观察入口把内部 `AssistantStreamFrame` 投影为现有 follow 草稿载荷，活动草稿快照与实时订阅共用投影。正文和推理增量直接进入各自的展示通道，工具块按首次出现顺序映射为 `toolIndex`。对外 `index`、`revision` 和 `end.index` 按已交付帧计算。回归断线快照、零增量、结算事件与 `end` 交错及浏览器草稿接管。 |
| Session 历史、重放和恢复 | 旧 SQLite 事件按原样读取，新记录保存统一模型分片的紧凑流。读取和诊断覆盖旧、新记录，历史与 follow 交付相同的原始前缀。使用各次 `request/header` 和相应日志前缀验证重开后的模型输入，包括历史推理的适用范围、调用与结果的配对及截断或失败输出的排除。回归未完成 Step 的恢复。 |

## Provider 与接入方式

首个 Provider 使用 DeepSeek 官方 Chat Completions 的 `deepseek-v4-pro`。使用 Node.js 24 `fetch` 向 `https://api.deepseek.com/chat/completions` 发起单次 Bearer 鉴权请求，将 SSE 转换为统一 `StreamChunk`。推理模式下提供工具时，从已结算的历史 Assistant 消息取得对应的推理内容，编码为 `reasoning_content`。 [DeepSeek 快速入门](https://api-docs.deepseek.com/en/) · [Chat Completions 参考](https://api-docs.deepseek.com/api/create-chat-completion/) · [推理模式与工具调用](https://api-docs.deepseek.com/guides/thinking_mode/)

DeepSeek Adapter 每次请求最多开启一个正文块和一个推理块，并为每个 Provider 工具索引开启一个工具块。块索引按首次开启顺序分配，正文、推理和参数增量随解析交付。将 Provider 的 `stop`、`tool_calls`、`length` 分别映射为 `stop`、`tool-calls`、`max-tokens`，暂存结果及最新用量。在 `[DONE]` 到达时按开启顺序发 `block-end`，接着发可用的最新 `usage` 和唯一的 `finish`。缺少结束原因时，至少有一个工具块且所有工具块结构完整才补为 `tool-calls`，其余补为 `stop`。显式结束原因优先。此规则固定在 DeepSeek Adapter。

| 输入 | 2.6 验收结果 |
| --- | --- |
| `[DONE]` 后结算 `stop`，包含可用的正文或推理块 | 一个正式 Assistant 消息。 |
| `[DONE]` 后结算 `tool-calls`，至少一个工具块且全部已关闭并结构完整 | 正式消息通过检查点后进入参数校验、权限和审批流程。工具结果成对保存，符合续答条件时打开下一 Step。 |
| 收到 `[DONE]`，缺少显式结束原因，至少有一个工具块且全部结构完整 | 先发各块关闭和可用用量，再交付推断出的 `tool-calls`，经过同一工具流程。 |
| `stop` 完全没有内容块，包括无显式结束原因的空响应 | Agent 写一条 `EMPTY_RESPONSE` 失败 Attempt，流保留已交付用量。 |
| `stop` 携带工具块，或 `tool-calls` 缺少工具块、包含未关闭或结构不完整的工具块 | Agent 写一条 `PROTOCOL` 失败 Attempt，新增正式消息、审批和工具正文调用数均为零。 |
| `[DONE]` 后结算 `max-tokens`，可能已收到工具块 | 写截断 Attempt，保留可展示的部分文字，工具正文调用数为零。 |
| 流在 `[DONE]` 前结束，包括已收到 `finish_reason: tool_calls` 的情况 | Adapter 报 `STREAM_CLOSED`，Agent 写一条失败 Attempt 并保留已收到的安全分片，新增工具正文调用数为零。 |

## 测试边界

- Mock Adapter 到 Agent Turn 驱动，再到 Session 和实时观察。以同一组内容块分片比对 Attempt 输出的完整块、可重放的紧凑流和 follow 时间线；验证 Step 和工具检查点的先后关系，覆盖异常收束。
- `LlmRuntime.prepare()`、DeepSeek Adapter 和受控 HTTP/SSE 传输。直接从传输入口观察鉴权头、URL、JSON 请求体和发送次数，从统一流观察增量和结束原因。用可变后端配置和受控停顿验证快照时序。
- `createEventSessionApp()` 和现有 Session HTTP、follow、SQLite 公开历史。以同一个真实 Adapter 连接本地替身，验证正式装配、成功续答、请求头、日志和对外事件。用临时数据库及唯一假密钥，避免外部账户和已有库影响结果。

## 实施步骤

1. **先用 Mock 贯通统一流与 Attempt。** 先以 Mock 写失败测试，再迁移 `adapter.ts`、`runtime.ts`、Mock 和 Turn 驱动到统一 `StreamChunk`，接入 `AssistantStreamAttempt`、累积器、组装器和观察投影。验证首次关闭内容覆盖此前增量、失败诊断流与成功记录的边界，以及追加失败时只终结一次；核对失败、截断、取消的工具调用数和 Step 推进。复跑现有服务端会话、工具、审批、MCP 与 Web 同步用例，再接 DeepSeek。
2. **接入 DeepSeek 文本、推理和工具流。** 用受控 HTTP/SSE 先验证最小文本请求，再补工具定义、参数和结果配对。流式解码 UTF-8 和 SSE，覆盖拆包、CRLF 和 keep-alive 注释。验证一条流中交错的正文、推理和多路工具分片及各自块索引。覆盖显式结束原因、缺失原因的固定推断、两种空响应和结束标记前断流。用可控停顿确认已收到 `finish_reason` 后仍在等 `[DONE]`。用量覆盖随结束原因送达及尾部单独送达，取最后一个有效值。请求取消信号传给 `fetch`，迭代关闭时释放响应体。完整错误码矩阵、请求和空闲超时及取消竞态在 2.7 验收。
3. **接入生成配置。** 将 `temperature`、`topP`、`maxOutputTokens`、`reasoningEffort`、`stop` 分别映射到 `temperature`、`top_p`、`max_tokens`、`reasoning_effort`、`stop`。方案默认 `reasoningEffort: "none"`，由 `modelInfo` 记录默认来源，同时支持 `low`、`high`、`max`。根据 Provider 限制在发网前拒绝不支持的设置，例如推理模式下显式传入会被忽略的采样参数，或超过限制的停止序列。`topP` 通过 Runtime 边界测试映射，Session 路径沿用目前对不可记录 `topP` 的拒绝。 [Chat Completions 参数](https://api-docs.deepseek.com/api/create-chat-completion/) · [推理模式采样限制](https://api-docs.deepseek.com/guides/thinking_mode/)
4. **接入后端配置和快照。** `LlmRuntime.prepare()` 支持解析本次请求使用的 Adapter，同时接受现有固定注册。DeepSeek Adapter 绑定准备时的连接、凭据和生成配置。后端通过 `MHARNESS_MODEL_PROVIDER=deepseek` 选择 Provider，从服务端读取 `DEEPSEEK_API_KEY`，并支持 `MHARNESS_MODEL_REASONING_EFFORT`、`MHARNESS_MODEL_MAX_TOKENS`、`MHARNESS_MODEL_TEMPERATURE`、`MHARNESS_MODEL_STOP`。停止序列以 JSON 字符串数组配置，默认启动使用 Mock。分别在准备完成、尚未发送时和读取流期间变更凭据与参数。核对当前请求使用原快照、同一会话下一请求使用新配置及原有历史，并核对 `request/header` 与实际出站请求。在工具续答用例中核对当前工具定义、保存的推理块和配对结果，重开 SQLite 后按当次日志前缀比对请求输入。凭据仅用于后端连接和出站 Authorization，出站请求采用拒绝重定向模式。用含假密钥的 Provider 错误响应验证普通日志、HTTP 历史、follow 快照与重开历史的凭据隔离。
5. **记录最小真实验证。** 在 README 写明 PowerShell 7 下的凭据及参数配置、临时会话库、启动和一条低 token 的纯文本验证步骤。说明预期的 `request/header`、Assistant 响应和 `turn/end`，以及如何恢复 Mock。自动验收使用受控 HTTP/SSE，按实际运行情况记录真实 Provider 验证结果。

## 开发与审查交接

- 用户批准此计划和测试边界后，核对 `main` 基线，在仓库 `.worktrees/deepseek-provider` 从 `main` 创建 `codex/deepseek-provider`。按文件把获批计划与现行 OpenSpec 文档带入工作树，并核对工作树中的验收依据。由一位新建的 GPT-6.1 Terra、`high` 推理强度的子代理实施 2.6。每个切片先记录测试失败，再实现并记录通过。使用 `pwsh.exe`、严格 TypeScript，以及 `jsdoc-contracts` 中文 API 契约。提交时使用项目要求的中文 Conventional Commits 格式。
- 主代理在交付范围内复跑定向用例、`pnpm typecheck`、`pnpm --filter @mharness/server test`、相关 Web 测试及构建、`git diff --check` 和 `openspec validate agent-harness-prototype --strict`。确认后端启动和 Mock 回归，并人工核对新增及变更 API 的 JSDoc。只有 2.6 的交付通过才勾选该项。
- 按用户已指定的 `continue-review` 直接发起审查。使用一个干净上下文的子代理，提供基线、工作树路径、OpenSpec 和获批计划，要求其独立核对实际差异、调用入口和验证结果。审查发现的问题由开发代理修复，主代理复验并请审查代理复核；最终报告分支、验证结果及剩余限制。
