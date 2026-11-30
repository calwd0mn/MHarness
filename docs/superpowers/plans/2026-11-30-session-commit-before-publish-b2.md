# Session Commit-Before-Publish (Batch B2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:test-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现终态事件（`step/end` / `turn/end` / `compaction/end`）提交失败时的自动驱逐（不伪造未落盘终态、不向未闭合子范围之上误写外层 `turn/end`、发出 `agent/error`、从 `AgentManager` 卸载运行对象并释放写句柄、主动结束既有 `follow` 连接使客户端重连命中 `ColdFollowCache` 的确定性 `interrupted` 配平视图并在存储恢复后自愈），完成全仓集成测试、Web 零回归验收与 OpenSpec 严格校验。

**Architecture:** 在 `compaction-lifecycle.ts` 与 `model-turn.ts` 引入类型化的终态提交失败错误（`CompactionTerminalCommitError extends CompactionCheckpointError` 与 `TerminalCommitError`）。在 `model-turn.ts` 中，一旦 `step/end` 提交失败或本轮捕获了 `CompactionTerminalCommitError`，外层 `finally` 不再尝试提交 `turn/end`（防止瞬时故障造成 `step/start -> turn/end` 或 `compaction/start -> turn/end` 永久破坏 `recovery.ts` 不变量），而是确保发一次 `agent/error` 后抛出 `TerminalCommitError` / 传播 `CompactionTerminalCommitError`。`ReActAgent` 在 `.finally()` 切换 `#setState("idle")` **之前**同步执行 `beginStop()` 并置 `#fatalFault = true`（彻底消除准入微任务空窗并抑制排队中的 `recordBusyCommand()` 写入故障前缀），在 `finishRunning()` 兑现 `#running` 后再通过 `onFatalFault` 通知 `AgentManager.evict(sessionId, agent)`（避免 `stop()` -> `waitForIdle()` 死锁）。`AgentManager.evict()` 在 `#closing` 期间直接交由 `#close()` 统一处理；非关闭期立即从 `#entries` 摘除实例（让新 `follow` 立刻命中 `ColdFollowCache`），以 `#evicting` 协调并发 `load()` 等待旧写句柄释放避免 `OwnershipConflictError`。`followSession()` 检查 `next.stopped` 并监听 `next.onStopped()`，在排空缓冲帧（如 `agent/error`）后主动结束 SSE 流，触发客户端重连收敛到冷只读 `interrupted` 快照。注：`followFrameSchema` 要求 `agent/error.turn` 为正整数，独立维护 `/compact` 无活动 Turn（`turn: null`），因此独立压缩 `compaction/end` 失败不发送 `agent/error`（符合 `agent-execution/spec.md` Scenario 2 与 Web 零改动约束）。

**Tech Stack:** TypeScript (strict, 禁止 `any`), Node.js 24 `node:test` (`--import tsx`), Fastify SSE, `node:sqlite` (WAL), pnpm monorepo (`@mharness/session`, `@mharness/session-sqlite`, `@mharness/server`, `@mharness/web`).

**Batch Scope & Tracking:**
- **Batch ID:** B2 (`3.1`, `4.1` in `openspec/changes/session-commit-before-publish/tasks.md`)
- **Branch:** `feat/session-commit-before-publish-b2`
- **Base Commit:** `5500882`
- **Worktree:** `.worktrees/session-commit-before-publish-b2`
- **Acceptance Checks:**
  - `pnpm typecheck`
  - `pnpm --filter @mharness/session-sqlite test`
  - `pnpm --filter @mharness/server test`
  - `pnpm --filter @mharness/web test`
  - `pnpm --filter @mharness/web build`
  - `openspec validate session-commit-before-publish --type change --strict`

---

## File Map

| Task | Action | File | Responsibility |
| --- | --- | --- | --- |
| 3.1 | Modify | `apps/server/src/agent/compaction-lifecycle.ts` | 新增 `CompactionTerminalCommitError extends CompactionCheckpointError`，标识 `compaction/end` 终态自身提交失败（与 `compaction/start` / 修剪失败区分） |
| 3.1 | Modify | `apps/server/src/agent/settle-compaction-summary.ts` | 当 `success` 批次失败后的兜底 `compaction/end` 或普通失败/取消 `compaction/end` 自身提交失败时，抛出 `CompactionTerminalCommitError`（保留 `cause`） |
| 3.1 | Modify | `apps/server/src/agent/model-turn.ts` | 新增并导出 `TerminalCommitError`（`terminal: "step/end" | "turn/end"`）；维护轮次级 `turnErrorPublished` 与 `terminalFaultError`；当 `step/end` 提交失败或捕获 `CompactionTerminalCommitError` 时外层 `finally` 不再提交 `turn/end`，确保发一次 `agent/error` 后抛出终态错误；`turn/end` 提交失败时同样不伪造终态、发一次 `agent/error` 后抛 `TerminalCommitError` |
| 3.1 | Modify | `apps/server/src/agent/react-agent.ts` | 新增 `get stopped(): boolean` 与 `onFatalFault(listener)`；维护 `#pendingTerminalFault` 与 `#fatalFault`；在 `prompt()` / `runMaintenance()` 的 `.finally()` 中于 `#setState("idle")` **之前**同步调用 `beginStop()` 并置 `#fatalFault = true`，在 `finishRunning()` 之后调用 `#reportFatalFault()`；`recordBusyCommand()` 在等待 `#running` 结束后若 `#fatalFault` 为真拒绝抛出 `AgentError("agent_closed")`；`stop()` 的 `finally` 置 `#stopped = true` 并清理 `#fatalFaultListeners` |
| 3.1 | Modify | `apps/server/src/agent/manager.ts` | 新增 `#evicting = new Map<string, Promise<void>>()` 与 `evict(sessionId, agent)`；关闭中（`this.#closing`）不从 `#entries` 摘除交由 `#close()` 统一汇总；装配 `ReActAgent` 时绑定 `agent.onFatalFault(() => void this.evict(sessionId, agent))`；`#load()` 入口等待同会话 `#evicting` 完成后再 `open(write)`；`#close()` 在 `await stopping` 与 `await loading` 之后排空 `#evicting` |
| 3.1 | Modify | `apps/server/src/session/follow.ts` | 在 `connect(next)` 检查 `next.stopped` 并监听 `next.onStopped(() => { stopped = true; notify(); })`；主循环在排空剩余 `frames`（确保 `agent/error` 送达）且 `stopped === true` 时主动结束生成器关闭 SSE 流；`finally` 解除 `offStopped` |
| 3.1 | Modify / Create | `apps/server/src/session/follow.test.ts`、`apps/server/src/agent/manager.test.ts`、`apps/server/src/session/terminal-eviction-acceptance.test.ts` | 单元与全链路集成测试：覆盖 `turn/end`、`step/end`（含瞬时故障不误写 `turn/end`）、Turn 内 `compaction/end` 及独立 `/compact` 的 `compaction/end` 提交失败自动驱逐、`follow` 收到 `agent/error` 后主动断流、重连命中 `ColdFollowCache` 确定性 `interrupted` 视图、并发 `load()` 等待旧写句柄释放、存储恢复后按需加载自愈与续写 |
| 4.1 | Verify | 全仓验收命令 | 运行 `pnpm typecheck`、`@mharness/session-sqlite test`、`@mharness/server test`、`@mharness/web test`、`@mharness/web build`、`openspec validate session-commit-before-publish --type change --strict` 并核对 JSDoc 与 Web 零回归 |

---

### Task 3.1: 终态提交失败自动驱逐与 `follow` 主动收敛

**Files:**
- Modify: `apps/server/src/agent/compaction-lifecycle.ts`
- Modify: `apps/server/src/agent/settle-compaction-summary.ts`
- Modify: `apps/server/src/agent/model-turn.ts`
- Modify: `apps/server/src/agent/react-agent.ts`
- Modify: `apps/server/src/agent/manager.ts`
- Modify: `apps/server/src/session/follow.ts`
- Modify: `apps/server/src/session/follow.test.ts`
- Modify: `apps/server/src/agent/manager.test.ts`
- Create: `apps/server/src/session/terminal-eviction-acceptance.test.ts`

- [ ] **Step 1: 编写失败单元测试与集成测试**

1. 在 `apps/server/src/session/follow.test.ts` 新增用例：
   - 在线 `agent` 发出 `agent/error` 后被 `stop()`（模拟驱逐）：`followSession` 先交付该 `agent/error` 帧，随后立即正常结束（`done: true`），并释放全部监听器；
   - 连接到已停止（`agent.stopped === true`）的 `agent` 时，交付首帧快照后立即正常结束。
2. 在 `apps/server/src/agent/manager.test.ts` 新增用例：
   - 驱逐期间并发调用 `manager.load(sessionId)`：等待旧写句柄 `handle.close()` 完成后再重新 `open("write")`，不抛出 `OwnershipConflictError`，成功加载新实例。
3. 新建 `apps/server/src/session/terminal-eviction-acceptance.test.ts`，覆盖真实 HTTP + SSE + SQLite WAL 端到端场景：
   - **场景 1（`turn/end` 提交失败）**：注入 SQLite 写事务故障（在写入 `turn/end` 时失败回滚，只读连接正常）：
     - 内存不伪造 `turn/end`；
     - 既有 SSE `follow` 收到 `{ type: "agent/error", turn: 1, message }` 后服务端主动关闭 SSE 流；
     - `agents.get(sessionId)` 变为 `undefined`，SQLite 写句柄已释放，目录状态变为 `running: false`；
     - 客户端重连 `GET /api/sessions/:id/follow` 命中 `ColdFollowCache`，首帧 `snapshot` 包含确定性 `turn/end (interrupted)`（数据库未写入）；
     - 恢复 SQLite 写入后，发送新 `POST /api/sessions/:id/messages`，`AgentManager.load()` 自动执行 `recoverInterruptedSession()` 落盘确定性 `interrupted` 并启动 Turn 2，已重连的冷 `follow` 幂等跳过 `<= cursor` 事件并连续收到 Turn 2 全部事件。
   - **场景 2（`step/end` 瞬时提交失败）**：仅拦截 `step/end` 写入使其失败（后续写入若触发本可成功）：
     - 验证外层 `finally` **不会**再提交 `turn/end`（不产生 `step/start -> turn/end` 损坏日志）；
     - 自动驱逐并断开既有 `follow`，重连命中 `ColdFollowCache` 收到按 `step/end -> turn/end (interrupted)` 确定性配平的闭合视图，后续按需加载自愈成功。
   - **场景 3（独立 `/compact` 的 `compaction/end` 提交失败）**：`compaction/start` 落盘成功后，在提交 `compaction/end` 时注入写故障：
     - 内存不伪造 `compaction/end`，`/compact` 返回 `500`；
     - 运行对象释放维护占用并从 `AgentManager` 卸载、释放写句柄，既有 `follow` 主动结束（不发非法 `turn` 的 `agent/error`）；
     - 客户端重连 `follow` 命中 `ColdFollowCache` 收到闭合的 `compaction/end (interrupted)`；
     - 存储恢复后再次加载自动收口未闭合压缩并恢复可用。
   - **场景 4（Turn 内压缩 `compaction/end` 提交失败）**：`preStep` 触发压缩且 `compaction/end` 失败（即使随后存储恢复）：
     - 不在未闭合 `compaction/start` 之上提交 `turn/end`；
     - 发出 `agent/error` 并自动驱逐、断开 `follow`，重连与恢复均确定性收口为 `compaction/end(interrupted)` + `turn/end(interrupted)`。

- [ ] **Step 2: 运行新增测试确认失败**

Run: `pnpm --filter @mharness/server exec node --import tsx --test src/session/follow.test.ts src/agent/manager.test.ts src/session/terminal-eviction-acceptance.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `compaction-lifecycle.ts`、`settle-compaction-summary.ts` 与 `model-turn.ts`**

1. **`apps/server/src/agent/compaction-lifecycle.ts`**：
   - 新增并导出：
     ```ts
     /** 压缩终态（compaction/end）本身持久化提交失败，导致会话残留未闭合压缩范围，需触发运行对象自动驱逐。 */
     export class CompactionTerminalCommitError extends CompactionCheckpointError {
       constructor(cause: unknown) {
         super(cause);
         this.name = "CompactionTerminalCommitError";
       }
     }
     ```
2. **`apps/server/src/agent/settle-compaction-summary.ts`**：
   - `source.status === "commit-checkpoint-failed" && source.side === "success"` 时：
     ```ts
     if (source.side === "success") {
       try {
         await context.session.commit({
           type: "compaction/end",
           data: {
             ...source.attempt,
             status: "failed",
             reason: JSON.stringify({ status: "failed", code: "success-checkpoint-failed", message: "摘要成功批次提交失败" }),
           },
         });
       } catch (endError) {
         // 兜底 compaction/end 也提交失败时，会话残留未闭合 compaction/start，须升级为终态提交失败以触发自动驱逐。
         throw new CompactionTerminalCommitError(endError);
       }
     }
     throw new CompactionCheckpointError(source.error);
     ```
   - 普通失败/取消终态提交失败时抛出 `new CompactionTerminalCommitError(error)`。
   - 同步更新中文 JSDoc。
3. **`apps/server/src/agent/model-turn.ts`**：
   - 新增并导出：
     ```ts
     /** Step 或 Turn 终态持久化提交失败，导致会话残留未闭合范围，需触发运行对象自动驱逐。 */
     export class TerminalCommitError extends Error {
       constructor(readonly terminal: "step/end" | "turn/end", cause: unknown) {
         super(`终态事件 ${terminal} 持久化提交失败`, { cause });
         this.name = "TerminalCommitError";
       }
     }
     ```
   - 在 Turn 作用域维护 `let turnErrorPublished = false;` 与 `let terminalFaultError: TerminalCommitError | CompactionTerminalCommitError | undefined;`：
     - Step 内捕获 `CompactionTerminalCommitError` 时同时记 `terminalFaultError = error;`。
     - Step 内 `publish({ type: "agent/error", ... })` 时同步置 `turnErrorPublished = true`。
     - Step 内 `finally` 提交 `step/end` 失败时：
       ```ts
       continued = false;
       terminalFaultError ??= new TerminalCommitError("step/end", error);
       if (!errorPublished) {
         storageFailure(error);
         turnReason = {
           kind: "error",
           error: { code: storageCode, message: "本轮执行失败" },
         };
         errorPublished = true;
         turnErrorPublished = true;
         publish({ type: "agent/error", turn, message: "本轮执行失败" });
       }
       ```
     - 外层 `finally`：
       ```ts
       } finally {
         if (terminalFaultError) {
           // step/end 或轮内 compaction/end 已提交失败时不得再提交 turn/end，避免瞬时恢复后产生缺少子终态的永久损坏日志。
           if (!turnErrorPublished) {
             turnErrorPublished = true;
             publish({ type: "agent/error", turn, message: "本轮执行失败" });
           }
           throw terminalFaultError;
         }
         try {
           await session.commit({ type: "turn/end", data: { turn, reason: turnReason } });
         } catch (error) {
           if (!turnErrorPublished) {
             turnErrorPublished = true;
             publish({ type: "agent/error", turn, message: "本轮执行失败" });
           }
           throw new TerminalCommitError("turn/end", error);
         }
       }
       ```

- [ ] **Step 4: 实现 `react-agent.ts`、`manager.ts` 与 `follow.ts`**

1. **`apps/server/src/agent/react-agent.ts`**：
   - 新增 `#stopped = false`、`#pendingTerminalFault = false`、`#fatalFault = false`、`readonly #fatalFaultListeners = new Set<() => void>()`。
   - 新增只读属性 `get stopped(): boolean { return this.#stopped; }` 与公开方法 `onFatalFault(listener: () => void): () => void`（维护中文 JSDoc）。
   - 在 `settleCompaction()` 中：捕获 `CompactionTerminalCommitError` 时置 `this.#pendingTerminalFault = true` 后 re-throw。
   - 在 `prompt()` 的 `runTurn` 链中：
     - 启动前重置 `this.#pendingTerminalFault = false`。
     - `.catch((error: unknown) => { if (error instanceof TerminalCommitError || error instanceof CompactionTerminalCommitError) { this.#pendingTerminalFault = true; } ... })`。
     - `.finally(() => { if (this.#pendingTerminalFault) { this.#fatalFault = true; this.beginStop(); } this.#controller = undefined; this.#turn = null; this.#setState("idle"); })`（确保 `beginStop()` 严格早于 `#setState("idle")`，彻底消除准入空窗）。
     - `.then(() => { const shouldEvict = this.#pendingTerminalFault; this.#pendingTerminalFault = false; finishRunning(); if (shouldEvict) this.#reportFatalFault(); })`（`finishRunning()` 严格早于 `#reportFatalFault()`，防止死锁）。
   - 在 `runMaintenance()` 中：
     - 启动前重置 `this.#pendingTerminalFault = false`。
     - `.catch((error: unknown) => { if (error instanceof CompactionTerminalCommitError) { this.#pendingTerminalFault = true; } throw error; })`。
     - `.finally(() => { if (this.#pendingTerminalFault) { this.#fatalFault = true; this.beginStop(); } this.#controller = undefined; this.#setState("idle"); })`。
     - `void task.then(() => { const shouldEvict = this.#pendingTerminalFault; this.#pendingTerminalFault = false; finishRunning(); if (shouldEvict) this.#reportFatalFault(); }, () => { const shouldEvict = this.#pendingTerminalFault; this.#pendingTerminalFault = false; finishRunning(); if (shouldEvict) this.#reportFatalFault(); });`。
   - 在 `recordBusyCommand()` 中：在 `await Promise.all([this.#running, previousBusyWrites]);` 之后增加 `if (this.#fatalFault) throw new AgentError("agent_closed");`，避免在终态故障待驱逐期间向未闭合前缀继续追加 busy 命令。
   - 在 `stop()` 的 `finally` 中置 `this.#stopped = true`，通知 `#stopListeners`，并清空 `#fatalFaultListeners`。
2. **`apps/server/src/agent/manager.ts`**：
   - 新增 `readonly #evicting = new Map<string, Promise<void>>();`。
   - 新增公开方法 `evict(sessionId: string, agent: ReActAgent): Promise<void>`（维护中文 JSDoc）：
     - 若 `this.#closing` 已开始，直接返回 `this.#evicting.get(sessionId) ?? Promise.resolve()`（由 `#close()` 统一停止、关闭句柄并汇总 `AggregateError`）。
     - 若 `this.#entries.get(sessionId)?.agent !== agent`，返回 `this.#evicting.get(sessionId) ?? Promise.resolve()`（幂等）。
     - 同步 `this.#entries.delete(sessionId)`（新 `follow` 立即命中冷只读配平缓存）。
     - 登记 `#evicting` 异步依次 `try { await entry.agent.stop(); } finally { await entry.handle.close(); }`，捕获诊断日志并在 `finally` 中 `this.#sessions.release(entry.agent.session)` 与清理 `#evicting`。
   - 在 `#initializeFork()` 和 `#load()` 装配 `agent` 后注册 `agent.onFatalFault(() => { void this.evict(sessionId, agent); })`。
   - 在 `#load(sessionId)` 开头等待在途驱逐释放写句柄（若 `#closing` 拒绝 `agent_closed`）。
   - 在 `#close()` 中于 `await loading` 与 `await stopping` 之后等待 `await Promise.allSettled([...this.#evicting.values()])`。
3. **`apps/server/src/session/follow.ts`**：
   - 新增 `let stopped = false;` 与 `let offStopped: (() => void) | undefined;`。
   - 在 `connect(next)` 中：
     ```ts
     if (next.stopped) {
       stopped = true;
       notify();
     } else {
       offStopped = next.onStopped(() => {
         stopped = true;
         notify();
       });
     }
     ```
   - 主循环 `while (!signal.aborted)` 在 `if (frames.length === 0)` 内先判断 `if (stopped) return;`。
   - `finally` 中调用 `offStopped?.();`。

- [ ] **Step 5: 运行 Task 3.1 测试验证通过**

Run: `pnpm --filter @mharness/server exec node --import tsx --test src/session/follow.test.ts src/agent/manager.test.ts src/session/terminal-eviction-acceptance.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交 Task 3.1**

```powershell
git add docs/superpowers/plans/2026-11-30-session-commit-before-publish-b2.md apps/server
git commit -m "feat(server): 实现终态提交失败自动驱逐与 follow 主动收敛"
```

---

### Task 4.1: 全量联合验收与 Web 零回归检查

- [ ] **Step 1: 运行全套 B2 验收检查命令**

在 `.worktrees/session-commit-before-publish-b2` 执行：
1. `pnpm typecheck`
2. `node --experimental-transform-types --test "packages/session/src/*.test.ts"`
3. `pnpm --filter @mharness/session-sqlite test`
4. `pnpm --filter @mharness/server test`
5. `pnpm --filter @mharness/web test`
6. `pnpm --filter @mharness/web build`

在主仓库执行：
7. `openspec validate session-commit-before-publish --type change --strict`

Expected: 全部 PASS，exit 0，Web 零改动且零回归，OpenSpec 严格校验通过。
