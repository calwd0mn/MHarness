# Tasks

## 1. 工具并发调度对齐 DSH（Batch 1 候选）

- [x] 1.1 在 `config/local.ts` 与 `apps/server/src/tools/registry.ts`、`apps/server/src/tools/dispatch.ts` 中新增 `maxParallelToolCalls`（默认 `6`）、纯同步 `isConcurrencySafe?(args: unknown): boolean` 契约以及协作式工具省略硬截止 `timeoutMs` 的支持，并补充单元测试验证省略/抛错/非 `true` 降级为 `exclusive` 与省略 `timeoutMs` 不触发默认短超时。
- [x] 1.2 重构 `apps/server/src/tools/batch.ts` 为 DSH 风格的 `runGroup` / 有界并发池 `fillPool` / 声明序落盘 `commitReady` / 取消与故障 `drain` 调度器，保持普通 `exclusive` 工具及 `ask` 工具串行屏障语义不变；通过新增并发池乱序完成按声明序提交、独占屏障动态重分类、普通业务错误不强杀同池在途调用、取消 `drain` 及存储提交失败排空等单元测试，且运行现有 `apps/server` 工具与审批回归测试全绿。

## 2. 持久化子会话、角色 Profile 与 `delegate_task` 运行时（Batch 2 候选）

- [x] 2.1 扩展 `packages/session` 中的 `SessionHeader` 与浏览器/服务端契约（新增 `kind: "subagent"`、`parentSessionId`、`parentCallId`、`agentProfile`、`title`、`delegationDepth` 及 `listChildren(parentSessionId)` 持久化接口），更新内存持久化实现与契约测试套件，运行 `packages/session` 类型检查与测试全部通过。
- [x] 2.2 升级 `packages/session-sqlite` 的 WAL 表结构与 `user_version` 以持久化子会话元数据及 `(parent_session_id, created_at)` 索引，实现 `listChildren(parentSessionId)` 并验证不兼容旧库版本立即报错拒绝启动；运行 `packages/session-sqlite` 契约与单元测试全部通过。
- [x] 2.3 在 `apps/server/src/session/directory.ts`、`apps/server/src/session/routes.ts` 与 `apps/server/src/commands.ts` 中实现子会话顶层目录隐藏及外部写入口（`POST /messages`、`/inbox/:itemId/actions`、`/compact`、`/fork`、`/cancel`）fail-closed 返回 `409 subagent_read_only`，保留 `GET`、`/follow`、`/export` 与 `POST /approvals/:id`；通过服务端路由与目录集成测试验证。
- [x] 2.4 在 `apps/server/src/agent/` 与 `config/local.ts` 中实现内置角色 Profile（`explore` 只读免审批工具裁剪、`general` 剔除委托工具）、路由继承防坑（覆盖 `provider`/`model` 且未指定 `reasoningEffort` 时清除父 `reasoningEffort`）、单调 `delegationDepth`（`maxDepth = 1`）、默认 `maxSteps = 12` 及内置并发安全协作工具 `delegate_task`（干净上下文、结构化成功/兜底摘要、业务失败归一为 `isError: true`、父取消级联中止全部在途子 Turn、崩溃重启后确定性中断配平）；通过单/多并发子 Agent 集成测试与 `apps/server` 回归测试验证。

## 3. C/S `follow` 聚合与前端 DSH 风格只读钻取 UI（Batch 3 候选）

- [x] 3.1 扩展 `packages/session` 的 `follow` 契约与服务端 `SubagentRuntimeTracker`、`apps/server/src/session/follow.ts`，在父 `snapshot` 中汇总持久化与活跃子会话状态及所有活跃子会话待审批列表，运行期仅向父 `follow` 推送低频 `subagent/updated` 与 `subagent/approval` 帧（绝不转发子会话高频 `assistant-stream` 分片），并在子审批提交落盘后向所有订阅父会话的窗口广播清除；通过 C/S 多窗口 `follow`、冷重连快照恢复与背压隔离测试验证。
- [x] 3.2 在 `apps/web/src/session/` 与 `apps/web/src/features/conversation/` 中接入父 `follow` 子状态与跨会话审批状态，在父消息流渲染紧凑 `delegate_task` 委托卡、在父顶栏提供子 Agent 目录入口、实现右侧只读钻取面板（按需维护单条子会话 `follow` 连接、切换/关闭立即释放、底部渲染 `SubagentReadOnlyComposer`、不写入共享恢复提示），并将子会话待审批汇入父 `ApprovalDock` 的 `1 / N` 瀑布流（标注来源并直接提交至子会话审批端点）；通过 `apps/web` 组件单测、联调测试与全仓类型检查/测试验证。

## 交付分批（已确认）

- **b1 — 工具并发调度对齐 DSH**（1.1–1.2）。无前置批次。已交付：`main` 提交 `37bc7c2674c45e95a415e76f297405692123eac5`（起点 `40240a2ec0b097f793a4d4f0dc75122a3edbc884`，实施分支 `feat/add-subagent-delegation-b1` 保留于 `1bc40ba`，worktree `.worktrees/add-subagent-delegation-b1`，实施计划 `docs/superpowers/plans/2026-12-02-add-subagent-delegation-b1.md`）。
- **b2 — 持久化子会话、角色 Profile 与 `delegate_task` 运行时**（2.1–2.4）。前置批次：`b1`。已交付：`main` 提交 `621a7597cdefd3c0eb0a506e12515714bdc6eec8`（起点 `37bc7c2674c45e95a415e76f297405692123eac5`，实施分支 `feat/add-subagent-delegation-b2` 保留于 `4b2316b`，worktree `.worktrees/add-subagent-delegation-b2`，实施计划 `docs/superpowers/plans/2026-12-02-add-subagent-delegation-b2.md`）。
- **b3 — C/S `follow` 聚合与前端 DSH 风格只读钻取 UI**（3.1–3.2）。前置批次：`b2`。已交付：`main` 提交 `d970a03832c3fb14233012a1a2b447426f50f7f6`（起点 `f9705166b07fd07b40c7c2c4ccb068a09b356776`，实施分支 `feat/add-subagent-delegation-b3` 保留于 `17902b4`，worktree `.worktrees/add-subagent-delegation-b3`，实施计划 `docs/superpowers/plans/2026-12-02-add-subagent-delegation-b3.md`）。

## Workflow follow-up

- 待全部批次交付且代码、测试与规范对齐后，执行归档前追溯检查（评估沉淀新术语至 `GLOSSARY.md` 与架构决策至 `docs/adr/`）。
- 经用户显式指令（`continue-archive` 或 `$openspec-archive-change`）归档本变更并验证归档结果。
