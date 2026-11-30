# Tasks

## 1. Session 核心与句柄 Commit-Before-Publish 底座

- [x] 1.1 在 `packages/session/src/session.ts` 实现会话级异步串行 `commit()` 与 `commitBatch()`（先校验构建不可变批次，已绑定存储时先落盘确认再安装进内存并发布 `session/event`，失败不修改内存且不发布通知），移除 `Session.flush()`，并禁止已绑定写句柄的会话调用同步 `append()` / `appendBatch()`；同步维护中文 JSDoc。通过单元测试验证正常提交、并发串行排序、失败回滚零污染、纯内存无句柄兼容及绑定后拒绝同步追加。
- [x] 1.2 改造 `packages/session/src/handle-binding.ts` 并移除 `packages/session/src/writer.ts`（200ms 写缓冲与队首滞留重放），将 `ManagedSessionHandle.bind()` 改为绑定 Commit-Before-Publish 提交器与非阻塞 `SessionProjectionCoordinator` 回调；更新 `ManagedSessionHandle.flush()` / `close()` 与持久化契约测试套件，确保在途提交排空、关闭拒绝新提交并释放写入权、SQLite 回滚确认后可从原序号继续提交以及写连接退役后 fail-closed 拒绝。通过 `packages/session` 与 `packages/session-sqlite` 契约及单元测试验证。

## 2. Agent 受理、执行循环与工具/压缩提交迁移

- [x] 2.1 将 `apps/server/src/agent/react-agent.ts` 的 `prompt()` 改为异步原子提交 `[turn/start, user/message]` 并实现 `pendingPrompt` 并发同 `requestId` 合并（成功同返 `{ accepted: true }`，失败同拒绝且不占用编号，不同编号仍返 `409 agent_busy`）；将 `recordBusyCommand()` 改为 `commitBatch()`；同步更新 `apps/server/src/commands.ts` 与相关 JSDoc。通过单测与路由测试验证原子提交、并发同编号去重、提交失败不占编号及 busy 命令记录。
- [x] 2.2 将 `apps/server/src/agent/assistant-stream.ts` 的 `AssistantStreamAttempt.commit()` 改为异步等待结算事件落盘后再发布 `end: committed`（失败则由 `abandon()` 发 `end: abandoned`），并将 `model-turn.ts`、`request-context.ts`、`tools/batch.ts`、`tools/operation.ts`、`tools/result-event.ts`、`approval/service.ts`、`compaction-lifecycle.ts`、`commit-tool-result-pruning.ts`、`commit-compaction-summary.ts`、`settle-compaction-summary.ts` 全部迁移为 `await session.commit()` / `commitBatch()`，移除冗余的 `session.flush()` 检查点与旧暂存/队首滞留逻辑；同步维护中文 JSDoc。通过对应单元测试验证提交失败阻止模型请求/工具派发/审批交互、无内存脏状态及 `end: abandoned` 结算。

## 3. 终态提交失败自动驱逐与 follow 收敛

- [x] 3.1 在 `ReActAgent`、`AgentManager` 与 `apps/server/src/session/follow.ts` 实现终态（`turn/end` / `compaction/end`）提交失败时的自动驱逐：不伪造未落盘终态，发出 `agent/error` 后自动从 `AgentManager` 卸载运行对象并释放写句柄，同时主动结束挂接在该故障实例上的既有 `follow` 连接；同步处理目录状态更新与并发 `load()` 竞态。通过集成测试验证终态写盘失败后既有 `follow` 断开、客户端重连命中 `ColdFollowCache` 确定性中断配平视图并收敛到 `interrupted`，以及存储恢复后按需加载自愈。

## 4. 全量联合验收

- [x] 4.1 迁移并补齐受影响的后端与共享包集成测试（含真实 HTTP、SSE、SQLite WAL 回滚与写连接退役、目录非空/活动广播及冷热切换路径）。运行 `pnpm typecheck`、`pnpm --filter @mharness/session-sqlite test`、`pnpm --filter @mharness/server test`、`pnpm --filter @mharness/web test`、`pnpm --filter @mharness/web build` 和 `openspec validate session-commit-before-publish --type change --strict`，并核对本次变更的中文 JSDoc 与 Web 端零回归。

## Delivery Batches (Confirmed)

| 批次 ID | 包含任务 | 可观测交付结果 | 前置批次 | 验收检查 |
| --- | --- | --- | --- | --- |
| B1 | `1.1`，`1.2`，`2.1`，`2.2` | 移除 `SessionWriter`（200ms 写缓冲）与 `Session.flush()`，在线 `Session` 切换为异步串行 Commit-Before-Publish；`ReActAgent.prompt()`、`AssistantStreamAttempt`、`model-turn`、工具审批与压缩全部迁移并消除内存未落盘脏状态 | 无 | `pnpm typecheck`、`pnpm --filter @mharness/session-sqlite test`、`pnpm --filter @mharness/server test` |
| B2 | `3.1`，`4.1` | 落地 `turn/end` / `compaction/end` 提交失败时的自动驱逐（释放写句柄 + 主动结束 `follow` + 重连命中冷只读 `interrupted` 配平视图 + 存储恢复后自愈），完成全仓集成测试与 Web 零回归验收 | B1 | `pnpm typecheck`、`pnpm --filter @mharness/session-sqlite test`、`pnpm --filter @mharness/server test`、`pnpm --filter @mharness/web test`、`pnpm --filter @mharness/web build`、`openspec validate session-commit-before-publish --type change --strict` |

- **B1 跟踪记录**：分支 `feat/session-commit-before-publish-b1`（原提交保留至 `b04868f`），基线提交 `11e4989`，工作树 `.worktrees/session-commit-before-publish-b1`，已 squash 交付至 `main`（提交 `5500882`）。
- **B2 跟踪记录**：分支 `feat/session-commit-before-publish-b2`（原提交保留至 `08855dd`），基线提交 `5500882`，工作树 `.worktrees/session-commit-before-publish-b2`，已 squash 交付至 `main`（提交 `bd82933`）。

## Workflow follow-up

- 任务清单与交付批次确认后，按 `matt-openspec-superpowers-workflow` 依次执行实施计划、审批、TDD 开发、双独立只读代码审查与交付提交。
- 全部批次交付且验证通过后，执行溯源检查（新增 ADR 0004 记录 Commit-Before-Publish 决策并注明部分取代 ADR 0002 第 2 条，检查 `GLOSSARY.md` 是否需补充/修订），随后等待明确的 `continue-archive` 指令归档本变更，再基于新底座修订并推进 `add-session-inbox`。
