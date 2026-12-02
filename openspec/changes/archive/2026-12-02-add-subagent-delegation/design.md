# Design

## Context

参见 `proposal.md` 的动机与范围。MHarness 当前具备以下关键架构约束与底座：
- 单写者在线持久化遵循 `Commit-Before-Publish`（`@docs/adr/0004-single-writer-commit-before-publish.md`），高频 `assistant-stream` 纯内存直推，低频结构化事件经 SQLite WAL 原子落盘后再发布 `session/event`。
- `AgentManager`（`@apps/server/src/agent/manager.ts`）按 `sessionId` 持有唯一在线 `ReActAgent` 与写句柄，支持冷 `follow` 确定性中断配平缓存（`ColdFollowCache`）与终态提交失败自动驱逐。
- `ToolRegistry` 与 `runToolBatch`（`@apps/server/src/tools/registry.ts`、`batch.ts`）目前按声明顺序串行执行工具，且所有工具默认强制正整数 `timeoutMs`。
- `ApprovalService`（`@apps/server/src/approval/service.ts`）按 `(sessionId, approvalId)` 持久化唯一审批决定，前端 `ApprovalDock` 以 `1 / N` 瀑布流展示待审批。
- 模型层基于 `pi-ai` 多路由与跨阶段快照冻结（`@docs/adr/0005-pi-ai-universal-adapter-and-model-routing-boundary.md`）。

## Goals / Non-Goals

**Goals:**
- 以零架构返工的方式将工具批调度对齐 DSH 的 `runGroup` / `fillPool` / `commitReady` / `drain` 模型，支持只读无审批工具与 `delegate_task` 在单 Step 内有界并发执行并严格按模型声明序落盘结果。
- 实现基于持久化独立子会话的同步一次性子 Agent 委托（`explore` / `general`），完整复用 `Commit-Before-Publish`、冷恢复、诊断导出与 `ApprovalService`。
- 在 C/S 架构下实现低频、抗背压的父会话 `follow` 运行态与跨会话审批聚合，前端按 DSH `ui-subagent` 风格提供委托卡、顶栏目录入口与右侧单连接只读钻取视图。
- 整个变更拆分为 3 个可独立验收的交付批次（Batch 1 工具并发调度 → Batch 2 子会话与委托运行时 → Batch 3 审批聚合与前端 UI）。

**Non-Goals:**
- 不在首期实现异步协作原语套件（`spawn_agent` / `send_input` / `wait` / `close_agent`）或跨调用续跑（`continuable` / `resume`）。
- 不支持递归嵌套子 Agent（首期 `maxDepth = 1`）。
- 不支持外部配置文件热加载自定义角色（首期服务端内置 `explore` 与 `general`，结构预留扩展位）。
- 不将子会话的高频 `assistant-stream` 分片转发进父会话 `follow` 流。

## Decisions

### 1. 工具并发调度对齐 DSH（`isConcurrencySafe` + `runGroup` + `fillPool` + `commitReady`）
- **决策**：在工具定义中引入可选纯同步判断函数 `isConcurrencySafe?(args: unknown): boolean`（对齐 DSH `packages/core/tools/src/contracts.ts`）。仅当校验后参数存在且 `isConcurrencySafe(args) === true`、同时该工具治理策略为 `approvalPolicy === "allow"` 时允许加入并发池；其余情况（省略、抛错、返回非 `true`、参数无效、或 `approvalPolicy !== "allow"`）一律 fail-closed 视为 `exclusive`。
- **调度流程（对齐 DSH `packages/core/tools/src/batch.ts`）**：
  - `runGroup` 按声明序扫描调用：遇到 `exclusive` 时独占执行（作为屏障）；遇到 `parallel` 时启动有界并发池 `fillPool`（上限 `localConfig.tools.maxParallelToolCalls`，默认 `6`）。
  - 每次 `fillPool` 准备启动下一条调用前重新评估其并发模式；若变为 `exclusive` 则立即跳出填池，等待当前在途调用排空并完成 `commitReady` 后再进入独占屏障。
  - `startCall` 按声明顺序先提交 `tool/call` 与 `prepareToolOperation`（仅 `dispatch` 正文并发重叠）；结果由 `commitReady` 沿连续游标 `committed` 严格按模型声明顺序落盘 `tool/result`。
  - 取消（`signal.aborted`）或阻断级终止（如父工具审批拒绝、只读超时预算耗尽、存储提交失败）时停止填池，向在途调用传播 `AbortSignal` 并 `drain` 等待全部已启动调用结算后再按声明序收口（未启动调用写入 `ABORTED_BEFORE_DISPATCH` 或 `TOOL_NOT_STARTED`）。普通业务错误（含 `delegate_task` 返回的 `isError: true`）不中断同池其他已在途的 `parallel` 调用。
- **替代方案与取舍**：曾考虑静态枚举 `concurrencyMode: "parallel" | "exclusive"`，但静态字段无法支持按入参动态区分读写安全性的工具，且偏离 DSH 原始契约，故改用 `isConcurrencySafe`。

### 2. 协作式工具支持省略硬截止 `timeoutMs`
- **决策**：放宽 `ToolGovernance.timeoutMs` 为可选（`number | undefined`），当工具显式声明 `timeoutMs: undefined`（且 `cancellationGuarantee: "cooperative-exit"`）时表示无工具级硬截止，由协作取消信号 `signal` 控制生命周期；普通未显式置空的工具仍沿用 `localConfig.tools.timeoutMs` 默认值。
- **理由**：`delegate_task` 内部包含多步模型调用且可能等待用户人工审批。采用 DSH 的无硬截止 + 协作取消 + 子会话 `maxSteps`（默认 `12`）与子工具各自 `timeoutMs` 兜底，比在父工具上维护“审批期间暂停计时器”更简单且无跨异步竞态。

### 3. 子会话身份、持久化边界与 SQLite Schema 策略
- **决策**：扩展 `SessionHeader`（`@packages/session/src/session.ts`）支持 `kind?: "root" | "fork" | "subagent"`（默认非子会话兼容既有结构）；子会话携带：
  - `kind: "subagent"`
  - `parentSessionId: string`
  - `parentCallId: string`
  - `agentProfile: "explore" | "general"`
  - `title: string`
  - `delegationDepth: number`（单调递增下界，`childDepth = parentDepth + 1`）
- **SQLite 持久化**：由于现有主规范（`agent-execution`）明确要求不兼容旧版 SQLite Schema 时直接报错拒绝启动、不隐式多版本迁移，本变更升级 SQLite `user_version` 并在 `sessions` 表增加子会话元数据列及 `(parent_session_id, created_at)` 索引，同时在 `SessionPersistence` 接口增加按父会话查询子会话摘要的方法（如 `listChildren(parentSessionId)`）。
- **只读保护**：
  - `SessionDirectory` 忽略 `kind === "subagent"` 的会话，不进入顶层侧栏列表、不广播顶层目录 `api-session/added`。
  - HTTP 入口 `POST /messages`、`POST /inbox/:itemId/actions`、`POST /compact`、`POST /fork`、`POST /cancel` 对子会话统一返回 `409 { code: "subagent_read_only" }`（取消必须由父会话 `/cancel` 级联触发，避免破坏同步委托契约）。保留 `GET /api/sessions/:id`、`GET /follow`、`GET /export` 与 `POST /approvals/:id`。

### 4. 角色 Profile、模型路由继承与失败传播
- **决策**：服务端提供内置角色表：
  - `explore`：只读探索，专属系统提示词，工具视图过滤为仅保留 `sideEffect === "read-only" && approvalPolicy === "allow"` 的非委托工具；
  - `general`：通用执行，专属系统提示词，工具视图保留除 `delegate_task` 外的所有已注册工具（写操作照常走 `ApprovalService`）。
- **路由继承（对齐 DSH `resolveChildAgentOptions`）**：子会话默认继承父会话当前生效模型配置；若角色配置了可选模型覆盖且改变了 `provider` 或 `model` 但未显式指定 `reasoningEffort`，必须清除从父会话继承的 `reasoningEffort`，防止跨模型透传不兼容的推理档位。
- **失败传播**：子 Turn 以 `completed` 结束时提取末条非空 assistant 文本作为 `summary`（空则兜底说明），连同 `{ subagentSessionId, profile, title, status: "completed", summary, stepsUsed }` 返回成功 `tool/result`；子 Turn 因 `error`、`blocked`、`max-tokens`、`max-steps` 或子工具审批拒绝结束时，均规范化为 `isError: true` 的 `tool/result` 并携带 `{ subagentSessionId, profile, title, status, reason }` 交还父 Agent；仅父 `signal.aborted`（级联中止子 Turn）或存储级持久化故障才中止父 Turn。

### 5. C/S 架构下的 `follow` 聚合与背压保护
- **决策**：父会话事件日志保持标准 `tool/call` → `tool/operation` → `tool/result`，不向父日志写入持久化 `subagent/*` 事件，彻底避免跨会话双写一致性问题。
- **实时与快照聚合**：
  - 服务端维护轻量 `SubagentRuntimeTracker`：记录每个父会话下活跃子会话的运行态（`subagentSessionId`、`parentCallId`、`profile`、`title`、`status`、`stepsUsed`、`startedAt`、`endedAt`）及活跃待审批列表（监听子会话的 `approval/asked` 与 `approval/decided`）。
  - 父会话 `follow` `snapshot` 帧新增可选/空数组字段 `subagents`（合并持久化 `listChildren(parentSessionId)` 与内存活跃态）和 `subagentApprovals`（当前所有活跃子会话的未决审批列表）。
  - 父会话 `follow` 新增两类**低频结构化增量帧**：`subagent/updated`（子会话创建/步数推进/终态变更）与 `subagent/approval`（子审批新增或已决定清除）。**绝不转发子会话高频 `assistant-stream` 分片**，保护父连接的 1 MiB 背压窗口。
- **多窗口与单连接约束**：
  - 跨窗口审批通过直接调用 `POST /api/sessions/:subagentSessionId/approvals/:id` 实现，`ApprovalService` 保障单会话唯一决定与 `200`/`409` 幂等；落盘后广播 `subagent/approval` 给所有订阅父会话的窗口。
  - 前端在右侧只读面板查看子会话时，同时最多只维护 **1 条**当前查看子会话的独立 `follow` SSE 连接（切换或关闭立即 `AbortController.abort()` 释放），且不将子会话 ID 写入 `localStorage` 共享恢复提示。

### 6. 前端交互对齐 DSH `ui-subagent`
- **决策**：复用既有 `DisclosureRow`、`StateDot`、`ToolCard`、`ApprovalDock` 与 `ConversationView`：
  - 父消息流中的 `delegate_task` 工具调用展示为紧凑委托卡（角色标签、任务 `title`、`StateDot` 实时状态、步数、点击打开右侧面板）；
  - 父会话顶栏增加子 Agent 目录按钮（类 DSH `SubagentCatalogAction`），展示当前会话全部子 Agent 列表、状态点与点击钻取入口；
  - 右侧只读钻取面板按需订阅目标子会话 `follow`，顶部显示来源血缘与关闭按钮，底部用 `SubagentReadOnlyComposer` 提示条替代普通输入框与队列区；
  - 活跃子会话待审批汇入父会话底部 `ApprovalDock` 的 `1 / N` 队列，卡片头部清晰标注来源子 Agent 角色与 `title`。

## Risks / Trade-offs

- **[Risk] SQLite WAL 单写者并发锁争用** → 多子 Agent 并发时仅低频结构化事件落盘，高频流纯内存直推；通过默认 `maxParallelToolCalls = 6` 与既有 `busy_timeout` 控制写竞争，且子会话终态提交失败仅驱逐该子会话并向父工具返回存储错误，不污染父会话日志。
- **[Risk] `runGroup` 并发下事件序与既有单测假设冲突** → Batch 1 保持普通 `exclusive` 工具及 `ask` 工具的严格串行行为不变，并先补齐并发池/屏障/重分类/取消 drain 的专项单元测试，确认所有既有工具与审批回归测试全绿后再进入 Batch 2。
- **[Risk] 子会话在父 Turn 取消时尚未创建完成（竞态窗口）** → `delegate_task` 在创建子会话前与启动子 Turn 前均检查 `signal.aborted`，并在注册到 `AgentManager` 后立即挂接父 `signal` 到子 `agent.cancel()`，避免遗留孤儿活跃子 Turn。
- **[Risk] 服务崩溃重启后残留未闭合子会话** → 不自动续跑，父会话与子会话各自沿用 `ColdFollowCache` 确定性中断配平为 `interrupted`，父 `snapshot` 通过持久化 `listChildren` 仍能展示历史子会话入口供只读回溯。

## Migration Plan

1. **Batch 1（工具并发调度对齐 DSH）**：扩展 `ToolGovernance` 与 `runToolBatch`，完成并发池、独占屏障、声明序 `commitReady` 与取消 `drain` 及全量回归验证。
2. **Batch 2（持久化子会话与 `delegate_task` 运行时）**：升级 `SessionHeader` / SQLite Schema（bump `user_version`）、目录过滤与只读 HTTP 保护，落地角色 Profile、深度限制与 `delegate_task` 执行器。
3. **Batch 3（C/S `follow` 聚合与前端 DSH 风格 UI）**：实现 `SubagentRuntimeTracker`、父 `follow` 快照与增量帧透传、前端委托卡/顶栏目录/右侧只读面板/`SubagentReadOnlyComposer` 与 `ApprovalDock` 跨会话审批联调。
