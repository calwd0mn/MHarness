# subagent-delegation Specification

## Purpose

为 MHarness 提供持久化一次性子 Agent 委托能力，允许主 Agent 在隔离上下文中委派探索与执行任务，通过内置角色 Profile、单调深度限制与受控失败归还，在保持单一事实来源与可审计性的前提下避免主会话上下文污染。

## Requirements

### Requirement: 同步委托工具契约与结果归一化
系统 SHALL 提供内置委托工具 `delegate_task`，其审批策略为 `allow` 且并发安全判断返回 `true`。工具入参 SHALL 严格校验为 `{ profile: "explore" | "general", title: string, prompt: string }`。每次调用 SHALL 创建一次性独立持久化子会话并运行单个 Turn，成功时返回包含 `subagentSessionId`、`profile`、`title`、`status: "completed"`、`summary` 与 `stepsUsed` 的结构化成功结果；当子会话未产生非空 assistant 文本时 SHALL 提供明确兜底摘要。

#### Scenario: 委托任务正常完成并返回摘要
- **WHEN** 父 Agent 调用 `delegate_task` 且子会话在步数预算内以 `completed` 结束并输出最终文本
- **THEN** 工具返回规范化成功结果，携带子会话标识、角色、标题、消耗步数及末条非空 assistant 文本摘要

#### Scenario: 子会话未输出文本时的兜底摘要
- **WHEN** 子会话以 `completed` 结束但未产生任何非空 assistant 文本块
- **THEN** 工具仍按成功结算并返回明确提示无文本输出的兜底摘要，同时保留 `subagentSessionId`

### Requirement: 内置角色 Profile 与模型路由继承
系统 SHALL 预置 `explore` 与 `general` 两个子 Agent 角色 Profile。`explore` SHALL 仅暴露副作用为 `read-only` 且审批策略为 `allow` 的非委托工具；`general` SHALL 暴露除委托工具外的全部已注册工具并照常执行审批治理。子会话默认 SHALL 继承父会话当前生效的模型配置；当角色声明可选模型覆盖并改变 `provider` 或 `model` 且未显式指定 `reasoningEffort` 时，系统 SHALL 清除继承自父会话的 `reasoningEffort`。

#### Scenario: 只读探索角色裁剪副作用与审批工具
- **WHEN** 父 Agent 以 `profile: "explore"` 发起委托
- **THEN** 子会话模型仅可见只读且免审批的非委托工具，写操作、未知副作用工具及 `delegate_task` 均不可见且不可派发

#### Scenario: 角色覆盖模型路由时清除旧推理档位
- **WHEN** 父会话当前配置带有 `reasoningEffort`，而子角色覆盖了不同的 `provider` 或 `model` 且未声明 `reasoningEffort`
- **THEN** 子会话使用角色指定的目标模型路由且不携带父会话的 `reasoningEffort`

### Requirement: 干净上下文与单调递归深度限制
子会话 SHALL 以完全干净的初始上下文启动，仅包含角色系统提示词与委托入参 `prompt`，不得继承父会话历史消息或父会话 Inbox。系统 SHALL 在子会话元数据中持久化单调递增的 `delegationDepth`（等于父深度加 1），并在首期强制校验 `maxDepth = 1`；超出深度上限时 SHALL 拒绝创建子会话。

#### Scenario: 子会话上下文与父历史隔离
- **WHEN** 父会话已包含多轮历史消息并调用 `delegate_task`
- **THEN** 子会话首个模型请求仅包含角色系统提示词与本次委托 `prompt`，不包含父会话历史消息

#### Scenario: 子会话禁止再次嵌套委托
- **WHEN** 已处于 `delegationDepth = 1` 的子会话尝试再次发起子 Agent 委托
- **THEN** `delegate_task` 不在子会话工具集中，且运行时深度校验拒绝创建更深层子会话

### Requirement: 失败归还、取消级联与崩溃中断配平
子会话的业务失败（模型报错、子工具失败、子工具审批拒绝、输出截断或达到 `maxSteps` 上限）SHALL 归一为 `isError: true` 的 `tool/result` 并携带 `subagentSessionId`、`profile`、`title`、`status` 与 `reason` 交还父 Agent 决策，不得中止父 Turn 或同池其他并发调用。当父 Turn 被取消时，系统 SHALL 立即级联取消所有在途子 Turn；服务崩溃重启后 SHALL 不自动续跑子会话，父子会话各自按确定性中断配平视图收口为 `interrupted`。

#### Scenario: 子会话业务失败或审批拒绝归还父 Agent
- **WHEN** 子会话因工具审批被用户拒绝、步数耗尽或模型调用失败而结束
- **THEN** 委托工具以 `isError: true` 的规范化结果返回父会话（含 `subagentSessionId` 与原因），父 Turn 可继续推进且同批其他并发调用不受强杀

#### Scenario: 父会话取消时级联中止在途子 Turn
- **WHEN** 用户取消正在等待一个或多个子 Agent 的父 Turn
- **THEN** 取消信号级联传播至全部在途子会话的活跃 Turn，待在途子会话排空结算后父 Turn 按中止收口

#### Scenario: 服务端崩溃重启后的子会话恢复
- **WHEN** 服务端在子会话运行中途崩溃并重启
- **THEN** 系统不自动续跑该子会话，用户观察父会话或子会话时均通过确定性中断配平视图看到闭合的 `interrupted` 终态
