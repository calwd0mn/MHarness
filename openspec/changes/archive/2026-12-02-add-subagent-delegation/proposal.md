# Proposal

## Why

当前 MHarness 仅支持在单会话主上下文内顺序执行工具调用，面对大规模代码探索、多模块调研或隔离试错型任务时，大量中间工具输出会迅速污染主会话上下文并提前触发压缩，且单 Step 内多个独立只读或委派任务无法并行推进。本变更引入持久化子 Agent 委托机制，并同步将工具批次调度对齐 DeepSeek Harness（DSH）的有界并发池模型，在保持 MHarness `Commit-Before-Publish` 单一事实来源与完整可观测性的前提下，实现上下文隔离与可控并发。

## What Changes

- **工具并发调度对齐 DSH**：
  - 在工具契约中引入纯同步并发安全判断 `isConcurrencySafe?(args: unknown): boolean`（默认省略、抛错或返回非 `true` 一律 fail-closed 视为 `exclusive`），并允许协作式工具省略工具级硬截止 `timeoutMs`。
  - 将 `runToolBatch` 升级为 DSH 风格的 `runGroup` / 有界并发池 `fillPool`（`maxParallelToolCalls`，默认 `6`）+ 动态重分类独占屏障 + 声明序落盘 `commitReady` + 取消/故障 `drain` 语义。
- **持久化独立子会话与只读保护**：
  - 扩展 `SessionHeader` 与 SQLite WAL Schema，显式记录子会话元数据（`kind: "subagent"`、`parentSessionId`、`parentCallId`、`agentProfile`、`title`、`delegationDepth`）。
  - `SessionDirectory` 过滤子会话不进入顶层侧栏列表；HTTP 写入口（`POST /messages`、`/inbox/...`、`/compact`、`/fork`、`/cancel`）对子会话服务端 fail-closed 返回 `409 subagent_read_only`，保留 `GET`、`/follow`、`/export` 与 `POST /approvals/:id`。
- **内置角色 Profile 与 `delegate_task` 同步委托工具**：
  - 服务端内置 `explore`（只读探索，仅允许 `read-only` + `allow` 工具）与 `general`（通用执行，剔除委托工具、写操作正常触发审批）两个角色 Profile，支持默认继承父模型路由及角色级可选模型覆盖（路由变更且未显式指定 `reasoningEffort` 时清除继承档位）。
  - 提供内置并发安全委托工具 `delegate_task`（一次性 One-shot、干净上下文窗口、最大递归深度 `maxDepth = 1`、默认 `maxSteps = 12`），将子 Agent 业务失败/超时/审批拒绝归一为 `isError: true` 的 `tool/result` 交还父 Agent，仅父取消或存储致命故障级联中止父 Turn。
- **C/S 跨会话审批聚合与 DSH 风格前端只读钻取 UI**：
  - 父会话 `follow` 流新增低频结构化子状态与活跃子审批聚合帧（绝不转发子会话高频 `assistant-stream` 分片，保护 1 MiB 背压窗口），并在 `snapshot` 中汇总子会话状态与待审批列表以支持冷重连/多窗口自愈。
  - 前端对齐 DSH `ui-subagent` 风格：主消息流渲染紧凑委托披露卡、父顶栏提供子 Agent 目录入口、点击按需打开右侧只读面板（单条独立 `follow` 连接 + `SubagentReadOnlyComposer` 提示，不写入共享恢复提示），子会话待审批统一停靠在父会话 `ApprovalDock` 并直接提交至子会话既有审批端点。

## Capabilities

### New Capabilities
- `subagent-delegation`: 定义持久化一次性子 Agent 的委托工具契约（`delegate_task`）、内置角色 Profile、干净上下文与路由继承、单调递归深度限制、业务失败归还、取消级联与崩溃中断配平语义。

### Modified Capabilities
- `tool-governance`: 将工具批次调度从纯串行升级为 DSH 风格有界并发池（`isConcurrencySafe` 动态重分类、`runGroup`/`fillPool`/`commitReady` 声明序落盘、取消/故障 `drain`），并允许协作式工具省略硬截止 `timeoutMs`。
- `agent-execution`: 扩展 `SessionHeader` 与持久化元数据以支持 `subagent` 身份字段，定义子会话在 `SessionDirectory` 中的顶层隐藏与外部写入口 fail-closed 只读保护。
- `execution-streaming`: 扩展父会话 `follow` 快照与增量帧以承载低频子任务状态与跨会话审批聚合，并定义前端对齐 DSH 风格的委托卡、顶栏目录入口、右侧只读钻取面板及多窗口审批一致性行为。

## Impact

- **会话与存储包**：`packages/session`（`SessionHeader`、契约 Schema、`follow` 帧定义）、`packages/session-sqlite`（SQLite WAL `sessions` 表元数据列与按 `parentSessionId` 查询）。
- **服务端**：`config/local.ts`（`maxParallelToolCalls`、子 Agent `maxSteps`）、`apps/server/src/tools/`（`registry.ts`、`batch.ts`、`dispatch.ts`）、`apps/server/src/agent/`（子 Agent 委托执行器与角色 Profile）、`apps/server/src/session/`（`directory.ts`、`follow.ts`、`routes.ts`）、`apps/server/src/commands.ts` 与 `apps/server/src/app.ts`。
- **前端**：`apps/web/src/session/`（父 `follow` 子状态与跨会话审批状态桥接）、`apps/web/src/features/conversation/`（委托卡、顶栏子 Agent 目录、右侧只读子会话面板、`SubagentReadOnlyComposer`、`ApprovalDock` 来源标注）。
