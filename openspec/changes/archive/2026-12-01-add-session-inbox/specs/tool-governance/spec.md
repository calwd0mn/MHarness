# Tool Governance Delta

## MODIFIED Requirements

### Requirement: 工具批次结束意向
系统 SHALL 在当前 Step 的工具批次结算完毕后汇总成功结果中的 concludeTurn。明确的工具错误 SHALL 作为已知结局保存，已存在的成功结束意向仍然有效。用户取消、派发异常及副作用工具超时等中止条件 SHALL 优先按各自的规则结算。工具的结束意向跳过批次自身的模型续答，已接纳的用户引导仍 SHALL 由 Turn 驱动按 Inbox 和 Step 预算规则决定是否消费。

#### Scenario: 前序工具请求结束且后续工具明确失败
- **WHEN** 同一批次中工具 A 成功返回 concludeTurn=true，随后工具 B 返回明确错误
- **THEN** B 照常执行，A 的成功结果和 B 的错误均保存，Step 将结束意向交给 Turn 驱动，没有待用引导时不请求模型续答

#### Scenario: 请求结束后发生副作用工具超时
- **WHEN** 本批已有成功结果请求结束，但后续副作用工具超时且结果未知
- **THEN** 保存 `TOOL_TIMEOUT` 工具失败，Turn 按超时中止策略结算，不标记为工具批次正常完成

#### Scenario: 批次请求结束时已有引导
- **WHEN** 批次结算为结束意向，已有待用引导且同一 Turn 仍可继续
- **THEN** 原批次完整结算，后续 Step 消费引导，工具调用不因引导重试
