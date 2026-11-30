# Session Commit-Before-Publish (Batch B1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:test-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将已绑定写句柄的 `Session` 在线写入切换为会话级异步串行 **Commit-Before-Publish**（移除 `SessionWriter` 200ms 写缓冲与 `Session.flush()`），并把 `ReActAgent.prompt()`、`AssistantStreamAttempt`、`model-turn`、工具执行/审批及压缩链路全部迁移到 `await session.commit()` / `await session.commitBatch()`，消除内存未落盘脏状态。

**Architecture:** 在 `packages/session/src/session.ts` 新增会话级串行 `commit()` / `commitBatch()` 与 `bindCommitter()`，已绑定写句柄时先经底层 `appendCommitted()` 原子落盘确认再安装进内存并同步发布 `session/event`；目录投影 `SessionProjectionCoordinator.recordCommitted(events)` 在 `ManagedSessionHandle.#commitFromSession()` 的在途 Promise 内紧随落盘确认触发，使 `close()` 排空 `#activeCommits` 后无竞态地冲刷关闭投影；未绑定纯内存会话保留同步 `append()` / `appendBatch()` 供只读配平、分支准备与隔离测试使用。在 `apps/server` 将 `ReActAgent.prompt()` 改为异步原子提交 `[turn/start, user/message]` 并以 `#pendingPrompt` 合并并发同 `requestId`；`AssistantStreamAttempt.commit()` 改为异步等待结算事件落盘后再发 `end: committed`；模型驱动、工具批次、审批服务与压缩链路全面切换为异步提交并删除冗余 `session.flush()` 检查点。

**Tech Stack:** TypeScript (strict, 禁止 `any`), Node.js 24 `node:test` (`--experimental-transform-types` / `--import tsx`), `node:sqlite` (WAL), pnpm monorepo (`@mharness/session`, `@mharness/session-sqlite`, `@mharness/server`).

**Batch Scope & Tracking:**
- **Batch ID:** B1 (`1.1`, `1.2`, `2.1`, `2.2` in `openspec/changes/session-commit-before-publish/tasks.md`)
- **Branch:** `feat/session-commit-before-publish-b1`
- **Base Commit:** `11e4989`
- **Worktree:** `.worktrees/session-commit-before-publish-b1`
- **B1/B2 Boundary:** B1 完成在线写入 Commit-Before-Publish 与全部调用链迁移；`turn/end` / `compaction/end` 终态提交失败时 B1 不向内存伪造终态并原样传播错误，自动驱逐 `ReActAgent` 与主动断开 `follow` 连接留待 B2（Task 3.1）落地。
- **Acceptance Checks:**
  - `pnpm typecheck`
  - `pnpm --filter @mharness/session-sqlite test`
  - `pnpm --filter @mharness/server test`

---

## File Map

| Task | Action | File | Responsibility |
| --- | --- | --- | --- |
| 1.1 | Modify | `packages/session/src/session.ts` | 新增 `SessionCommitter`、`bindCommitter()`、异步串行 `commit()` / `commitBatch(build, options?)`（支持 `onPrepared`）；移除 `bindCheckpoint()` 与 `flush()`；已绑定写句柄时同步 `append()` / `appendBatch()` 立即抛错拒绝；安装与发布期间保持 `#appending = true` 防重入；同步维护中文 JSDoc |
| 1.1 | Modify | `packages/session/src/server.ts` | 导出 `type SessionCommitter` |
| 1.1 | Create | `packages/session/src/session-commit.test.ts` | 单元测试：`commit()` / `commitBatch()` 正常提交、并发串行排序、失败回滚零污染、`onPrepared` 时序、纯内存无句柄兼容、绑定后拒绝同步 `append()` / `appendBatch()`、监听器抛错不回滚与发布期防重入 |
| 1.1 | Modify | `packages/session/src/compaction-end-uniqueness.test.ts` | 移除过时的 `bindCheckpoint` 测试辅助，适配新契约 |
| 1.2 | Delete | `packages/session/src/writer.ts` | 移除 200ms 写缓冲、定时窗口、暂停与队首滞留重放 |
| 1.2 | Modify | `packages/session/src/persistence.ts` | 移除 `SessionHandleBindOptions` 的 `writeWindowMs` 与 `onError`，更新中文 JSDoc |
| 1.2 | Modify | `packages/session/src/handle-binding.ts` | `ManagedSessionHandle.bind()` 改为绑定 Commit-Before-Publish 提交器，在 `#commitFromSession()` 内先 `await appendCommitted(events)` 再 `coordinator?.recordCommitted(events)`；跟踪 `#activeCommits` 支持 `flush()` / `close()` 无竞态排空在途提交并在关闭时拒绝新提交、释放写入权 |
| 1.2 | Modify | `packages/session/src/handle-binding.test.ts` | 移除 200ms 写缓冲与队首滞留测试，重写为 Commit-Before-Publish、在途排空、关闭拒绝新提交并无竞态冲刷目录投影、释放写入权测试 |
| 1.2 | Modify | `packages/session/src/memory-persistence.test.ts` | 移除 `writeWindowMs` 与“未刷盘”旧断言，迁移为 Commit-Before-Publish 契约验证 |
| 1.2 | Modify | `packages/session/src/testing/persistence-conformance.ts` | 迁移契约测试：移除 `writeWindowMs` 和 `session.flush()`，验证 `commit()` / `commitBatch()` 提交即持久、`handle.read()` 与在线内存一致、`persistence.flush()` 等待在途提交 |
| 1.2 | Modify | `packages/session-sqlite/src/sqlite-persistence.test.ts` | 迁移 SQLite 回滚确认、写连接退役及持久化测试为 `commit()` / `commitBatch()`，验证回滚后内存零污染且可从原 `seq` 继续提交、写连接退役后 fail-closed 拒绝 |
| 2.1 | Modify | `apps/server/src/agent/react-agent.ts` | `prompt()` 改为异步原子 `commitBatch(() => [turn/start, user/message])`，以 `#pendingPrompt` 合并并发同 `requestId`、不同 `requestId` 仍返 `409 agent_busy`、失败清除占用且不污染内存；`recordBusyCommand()` 分步等待 `#pendingPrompt` 后再等 `#running` 与 `#busyWrites` 并以 `commitBatch()` 落盘；更新 `waitForIdle()` 与中文 JSDoc |
| 2.1 | Modify | `apps/server/src/agent/manager.ts` | 移除 `#bindWriter` 中已废弃的 `onError` 选项 |
| 2.1 | Modify | `apps/server/src/commands.ts` | `#compact()` 改为 `await session.commit()`，移除 `session.flush()`；核对 `prompt()` 与 JSDoc |
| 2.1 | Modify | `apps/server/src/agent/react-agent.test.ts` (及相关路由/命令测试) | 迁移同步 `agent.prompt()` 调用为 `await agent.prompt()`，新增原子提交、并发同 `requestId` 合并、提交失败不占编号、busy 命令在途 prompt 后等待新 Turn 退出再原子提交测试 |
| 2.2 | Modify | `apps/server/src/agent/assistant-stream.ts` | `AssistantStreamAttempt.commit(persist)` 改为异步等待 `await persist()` 完成后发 `end: committed`，失败保持 `#ended = false` 交由 `abandon()` 发 `end: abandoned` |
| 2.2 | Modify | `apps/server/src/agent/request-context.ts` | `createRequestPreparer` 返回异步 `prepare`，通过 `await session.commit({ type: "request/header", ... })` 落盘后再更新 `seen` 缓存 |
| 2.2 | Modify | `apps/server/src/tools/result-event.ts` | `appendToolResult` 改为 `async`，经 `await session.commit()` 落盘 |
| 2.2 | Modify | `apps/server/src/tools/operation.ts` | `prepareToolOperation` 改为 `async`，经 `await session.commit()` / `await appendToolResult()` 落盘 |
| 2.2 | Modify | `apps/server/src/approval/service.ts` | 移除 `flush()`，新增按 `(sessionId, operationId)` 键控的在途创建表防止并发重复 `approval/asked`；通过 `await session.commit()` 落盘 `approval/asked` 与 `approval/decided`；`asked` 落盘期间取消则短路跳过审批渠道并直接走 `#settle(pending, "cancelled")` |
| 2.2 | Modify | `apps/server/src/tools/batch.ts` | 移除 `checkpoint` 参数，所有工具调度/操作/审批/结果均通过 `await session.commit()` / 异步工具 helper 落盘；提交失败调用 `onStorageFailure` 并立即中止派发；非存储渠道异常后的清理写入也保护存储错误上报 |
| 2.2 | Modify | `apps/server/src/agent/compaction-lifecycle.ts` | `compaction/start` 改为 `await context.session.commit()`，失败返回 `start-not-confirmed` 且不污染内存 |
| 2.2 | Modify | `apps/server/src/agent/commit-tool-result-pruning.ts` | 改为 `await context.session.commitBatch(..., { onPrepared })`，移除 `session.flush()`，精确区分取消/本地构建校验失败与存储提交失败 |
| 2.2 | Modify | `apps/server/src/agent/commit-compaction-summary.ts` | 成功三连批次改为 `await context.session.commitBatch(..., { onPrepared })`，精确区分选区变化/取消/本地校验失败与存储提交失败 |
| 2.2 | Modify | `apps/server/src/agent/settle-compaction-summary.ts` | `start` 提交失败不再补写 `compaction/end`；`success` 提交失败尝试提交失败 `compaction/end` 后抛 `CompactionCheckpointError`；普通失败/取消终态改为 `await context.session.commit()`；同步修订中文 JSDoc |
| 2.2 | Modify | `apps/server/src/agent/model-turn.ts` | 全部结构化事件（含 `prepareRequest` 与 `!canDispatch` 的 `appendToolResult`）均纳入 `storageFailure` 守卫并迁移为 `await session.commit()`；移除所有 `session.flush()` 检查点；`step/end` 提交失败仅在 `!storageFailed` 时更新 `turnReason` 并发布一次 `agent/error` |
| 2.2 | Modify | `apps/server/src/**/*.test.ts` | 迁移受影响的测试（移除 `bindCheckpoint` / `session.flush()`，适配异步 `prompt` / `prepareToolOperation` / `appendToolResult` / `prepareRequest` / `attempt.commit` / `runToolBatch`），补充提交失败阻止下游、无内存脏状态与 `end: abandoned` 断言 |

---

### Task 1.1: `Session` 异步串行 `commit()` / `commitBatch()` 与绑定后禁止同步追加

**Files:**
- Modify: `packages/session/src/session.ts`
- Modify: `packages/session/src/server.ts`
- Create: `packages/session/src/session-commit.test.ts`
- Modify: `packages/session/src/compaction-end-uniqueness.test.ts`

- [ ] **Step 1: 编写失败单元测试 `packages/session/src/session-commit.test.ts`**

创建 `packages/session/src/session-commit.test.ts`，覆盖以下场景：
1. 已绑定提交器时，`commit()` 与 `commitBatch()` 先调用 `committer.commit(events)` 等待落盘确认，再安装进内存、`surface`、`listMetadata` 并按 `seq` 同步发布 `session/event`（在 `committer.commit` 未 resolve 前，`session.seq`、`session.snapshot()`、监听器均未看到新事件）。
2. `commitBatch(build, { onPrepared })` 在 `#prepareBatch` 全部校验通过后、`committer.commit(events)` 前触发 `onPrepared`；若 `build` 或 `#prepareBatch` 校验抛错，不触发 `onPrepared` 且不调用 `committer.commit`。
3. 并发调用多个 `commit()` / `commitBatch()` 按调用顺序严格串行执行，后一次 `build(firstSeq)` 看到前一次已提交后的 `seq`。
4. 底层 `committer.commit` 抛错时，调用拒绝并原样抛出存储错误，内存 `seq`、`snapshot()`、`deriveSurfaceNodes()`、`listMetadata` 不变，不发布 `session/event`；后续提交可从原 `seq` 正常继续。
5. 已绑定提交器后调用同步 `append()` 或 `appendBatch()` 立即抛错拒绝，不修改内存也不调用 `committer.commit`。
6. 未绑定提交器的纯内存 `Session` 同时支持同步 `append()` / `appendBatch()` 与异步 `commit()` / `commitBatch()`；且 `Session.prototype` 不再存在 `flush` 与 `bindCheckpoint`；纯内存 `commitBatch()` 发布多事件期间若监听器同步重入 `append()` 会抛错拒绝。
7. `session/event` 监听器抛错时由 `reportError` 报告，其余监听器仍收到通知，已提交事件不回滚。
8. 单条 `commit()` 拒绝 `session/end-seed`、`compaction/prune` 及重复 `compaction/end`；校验失败时不调用 `committer.commit`，且不破坏后续串行队列。

- [ ] **Step 2: 运行单元测试确认失败**

Run: `node --experimental-transform-types --test packages/session/src/session-commit.test.ts`
Expected: FAIL（`session.bindCommitter is not a function` / `session.commit is not a function`）。

- [ ] **Step 3: 实现 `packages/session/src/session.ts` 与导出**

在 `packages/session/src/session.ts` 中：
1. 定义并导出 `SessionCommitter` 与 `SessionCommitBatchOptions` 接口：
   ```ts
   /** 在线会话绑定的底层提交器；commit 确认落盘后 Session 才安装进内存并发布事件。 */
   export interface SessionCommitter {
     /** 原子持久化连续事件批次；失败时必须拒绝且不产生部分写入。 */
     readonly commit: (events: readonly SessionEvent[]) => Promise<void>;
   }

   /** 批量提交的可选生命周期钩子。 */
   export interface SessionCommitBatchOptions {
     /** 整批本地构建与全部校验通过、即将进入底层提交前同步触发，用于区分本地校验失败与存储提交失败。 */
     readonly onPrepared?: () => void;
   }
   ```
2. 在 `Session` 类中：
   - 将 `#checkpoint` 替换为 `#committer?: SessionCommitter` 与 `#commitTail: Promise<void> = Promise.resolve()`。
   - `append()` 与 `appendBatch()` 入口先校验：
     ```ts
     if (this.#committer) throw new Error("已绑定写句柄的会话禁止同步追加，请使用 commit() 或 commitBatch()");
     ```
   - 新增 `#serializeCommit<T>(operation: () => Promise<T>): Promise<T>`：
     ```ts
     #serializeCommit<T>(operation: () => Promise<T>): Promise<T> {
       const result = this.#commitTail.then(operation);
       this.#commitTail = result.then(() => {}, () => {});
       return result;
     }
     ```
   - 新增 `commit<const Input extends SessionAppendInput>(candidate: Input & ([UnexpectedAppendFields<NoInfer<Input>>] extends [never] ? unknown : never)): Promise<AppendedEvent<Input>>`：
     - 在 `#serializeCommit` 内：
       1. 在 `#appending = true` 保护下校验禁止 `compaction/prune`，并调用 `#prepareBatch(() => [candidate])` 构建单条不可变批次（自动校验 `session/end-seed`、重复 `compaction/end`、工具配对、命令关联等），退出 `try/finally` 恢复 `#appending = false`。
       2. 若 `const committer = this.#committer` 存在，执行 `await committer.commit(events)`；失败直接抛出，不修改内存、不发布 `session/event`。
       3. 在 `#appending = true` 保护下同步调用 `#installBatch(draft, events)` 并发布 `this.#notifications["session/event"].emit(events[0]!)`，`finally` 恢复 `#appending = false`，返回 `events[0] as AppendedEvent<Input>`。
   - 新增 `commitBatch(build: (firstSeq: number) => readonly SessionAppendInput[], options?: SessionCommitBatchOptions): Promise<readonly SessionEvent[]>`：
     - 在 `#serializeCommit` 内：
       1. 在 `#appending = true` 保护下调用 `this.#prepareBatch(build)`，`finally` 恢复 `#appending = false`。
       2. 同步调用 `options?.onPrepared?.()`。
       3. 若 `const committer = this.#committer` 存在，执行 `await committer.commit(events)`。
       4. 在 `#appending = true` 保护下同步调用 `#installBatch(draft, events)` 并按序 `this.#notifications["session/event"].emit(event)`，`finally` 恢复 `#appending = false`，返回 `events`。
   - 新增 `bindCommitter(committer: SessionCommitter): () => void`（已有绑定时抛 `Error("会话已绑定持久化提交器")`）。
   - 移除 `bindCheckpoint()` 与 `flush()`。
   - 更新相关中文 JSDoc。
3. 在 `packages/session/src/server.ts` 导出 `type SessionCommitter, type SessionCommitBatchOptions`。
4. 更新 `packages/session/src/compaction-end-uniqueness.test.ts`（移除 `bindCheckpoint` 调用，保留纯内存测试并补充 `commit()` / `commitBatch()` 唯一性测试）。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --experimental-transform-types --test packages/session/src/session-commit.test.ts packages/session/src/compaction-end-uniqueness.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交 Task 1.1**

```powershell
git add packages/session/src/session.ts packages/session/src/server.ts packages/session/src/session-commit.test.ts packages/session/src/compaction-end-uniqueness.test.ts
git commit -m "feat(session): 实现会话级异步串行 Commit-Before-Publish 提交"
```

---

### Task 1.2: 改造 `ManagedSessionHandle`、移除 `SessionWriter` 并更新契约与 SQLite 测试

**Files:**
- Delete: `packages/session/src/writer.ts`
- Modify: `packages/session/src/persistence.ts`
- Modify: `packages/session/src/handle-binding.ts`
- Modify: `packages/session/src/handle-binding.test.ts`
- Modify: `packages/session/src/memory-persistence.test.ts`
- Modify: `packages/session/src/testing/persistence-conformance.ts`
- Modify: `packages/session-sqlite/src/sqlite-persistence.test.ts`

- [ ] **Step 1: 编写/更新失败测试**

1. 在 `packages/session/src/handle-binding.test.ts` 中：
   - 移除依赖 `writeWindowMs`、后台定时排空、队首滞留重放与 `session.flush()` 的旧用例。
   - 新增/更新以下测试：
     - `handle.bind(session)` 后，`session.commit()` / `session.commitBatch()` 落盘确认后再进入内存并推进目录投影 `SessionProjectionCoordinator`；`compaction/prune` 与 `tool/result` 成对提交原子落盘。
     - 底层 `appendCommitted` 失败时，内存零污染、目录投影不推进，后续 `commit()` 可从原 `seq` 正常继续。
     - `handle.flush()` 等待当前在途 `commit()` 完成后再调用 `flushCommitted()`。
     - `handle.close()` 立即拒绝新 `commit()`、等待在途 `commit()` 完成并将该笔在途提交的目录投影完整冲刷后关闭 `SessionProjectionCoordinator`、调用 `closeUnderlying()`；在途提交失败时仍释放底层句柄并上报错误；重复 `close()` 幂等；关闭后 `session.append()` 与 `session.commit()` 均拒绝。
     - `bind()` 对只读句柄、已关闭句柄、重复绑定、身份或继承计数不匹配抛错拒绝。
2. 在 `packages/session/src/memory-persistence.test.ts` 中：
   - 移除 `writeWindowMs: 5_000` 和同步 `append()`，改用 `await session.commit()` 验证 `persistence.flush()` 汇总失败与健康会话持久化语义。
3. 在 `packages/session/src/testing/persistence-conformance.ts` 中：
   - 移除 `writeWindowMs` 与 `session.flush()`，改为 `await session.commit()` / `await session.commitBatch()`。
   - 验证 Commit-Before-Publish 语义：`commit()` 完成后 `handle.read()` 与独立只读句柄立即可见；`persistence.flush()` 等待活跃绑定句柄的在途提交且不提交准备中句柄。
4. 在 `packages/session-sqlite/src/sqlite-persistence.test.ts` 中：
   - 迁移所有绑定后的 `session.append()` / `session.flush()` 为 `await session.commit()` / `await session.commitBatch()`。
   - 验证 SQLite 事务失败且确认回滚（显式 `ROLLBACK` 或 SQLite 自动回滚）后，内存零污染且后续提交可从原 `seq` 继续；验证显式 `ROLLBACK` 失败导致写连接退役后，后续 `commit()` 直接 fail-closed 拒绝，独立只读连接仍可读取已提交前缀。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --experimental-transform-types --test packages/session/src/handle-binding.test.ts`
Expected: FAIL（`ManagedSessionHandle` 仍使用 `SessionWriter` / `bindCheckpoint`）。

- [ ] **Step 3: 删除 `writer.ts` 并实现 `handle-binding.ts` 与 `persistence.ts`**

1. 删除 `packages/session/src/writer.ts`。
2. 更新 `packages/session/src/persistence.ts`：
   - 从 `SessionHandleBindOptions` 移除 `writeWindowMs` 与 `onError`，保留 `projectionStore`、`onProjectionError`、`initialCommit`、`projectionEventThreshold`、`projectionTimeThresholdMs`。
   - 更新 `SessionHandle`、`SessionHandleBindOptions`、`SessionPersistence` 的中文 JSDoc（去除 200ms 写缓冲描述，准确描述 Commit-Before-Publish 与在途提交排空）。
3. 更新 `packages/session/src/handle-binding.ts`：
   - 移除 `SessionWriter` 引用。
   - 维护 `#bound = false`、`#coordinator?: SessionProjectionCoordinator`、`#onProjectionError?: (error: unknown) => void`、`#activeCommits = new Set<Promise<void>>()`、`#closing?: Promise<void>`、`#closed = false`。
   - `protected get isBound(): boolean { return this.#bound && !this.#closed; }`
   - `bind(session, options)`：
     - 校验 `access === "write"`、`!this.#closed && !this.#closing`、`!this.#bound`、身份与 `inheritedEventCount` 匹配。
     - 装配可选 `SessionProjectionCoordinator`。
     - 调用 `session.bindCommitter({ commit: (events) => this.#commitFromSession(events) })`（若抛错则不置位 `#bound` / `#coordinator`）。
     - 设置 `this.#bound = true`、`this.#coordinator = coordinator`、`this.#onProjectionError = options?.onProjectionError`。
     - 若 `coordinator && options?.initialCommit === true`，调用 `coordinator.recordInitialCommit(session.seq, session.listMetadata)`。
   - `#commitFromSession(events: readonly SessionEvent[]): Promise<void>`（在 `#activeCommits` 内覆盖落盘与投影登记，彻底消除与 `#performClose()` 的微任务竞态）：
     ```ts
     #commitFromSession(events: readonly SessionEvent[]): Promise<void> {
       if (this.#closed || this.#closing) {
         return Promise.reject(new Error("会话句柄已关闭"));
       }
       const coordinator = this.#coordinator;
       const pending = (async () => {
         await this.appendCommitted(events);
         if (coordinator) {
           try {
             coordinator.recordCommitted(events);
           } catch (error) {
             this.#onProjectionError?.(error);
           }
         }
       })();
       this.#activeCommits.add(pending);
       void pending.finally(() => { this.#activeCommits.delete(pending); }).catch(() => {});
       return pending;
     }
     ```
   - `append(events)`：已绑定时拒绝 `new Error("已绑定的会话句柄请通过 Session 提交事件")`。
   - `flush()`：
     ```ts
     async flush(): Promise<void> {
       if (this.#closed) {
         throw new Error("会话句柄已关闭");
       }
       if (this.access !== "write") {
         throw new Error("只读会话句柄不能刷盘");
       }
       if (this.#bound) {
         while (this.#activeCommits.size > 0) {
           await Promise.allSettled([...this.#activeCommits]);
         }
         if (this.#closed) {
           throw new Error("会话句柄已关闭");
         }
       }
       await this.flushCommitted();
     }
     ```
   - `#performClose()`：
     ```ts
     async #performClose(): Promise<void> {
       const coordinator = this.#coordinator;
       this.#coordinator = undefined;
       this.#bound = false;
       this.#closed = true;

       let drainError: unknown;
       let hasDrainError = false;
       try {
         if (this.#activeCommits.size > 0) {
           const results = await Promise.allSettled([...this.#activeCommits]);
           for (const result of results) {
             if (result.status === "rejected" && !hasDrainError) {
               drainError = result.reason;
               hasDrainError = true;
             }
           }
         }
         if (coordinator) {
           await coordinator.flushAndClose();
         }
       } finally {
         await this.closeUnderlying();
       }
       if (hasDrainError) {
         throw drainError;
       }
     }
     ```
     注意：不解除 `Session` 的 `#committer` 绑定，使关闭后 `session.commit()` 继续走 `#commitFromSession` 被 fail-closed 拒绝、`session.append()` 继续被拒绝。

- [ ] **Step 4: 运行 `packages/session` 与 `packages/session-sqlite` 全量测试**

Run:
- `node --experimental-transform-types --test "packages/session/src/*.test.ts"`
- `pnpm --filter @mharness/session-sqlite test`
Expected: PASS。

- [ ] **Step 5: 提交 Task 1.2**

```powershell
git add -A packages/session packages/session-sqlite
git commit -m "feat(session): 移除 SessionWriter 并将 ManagedSessionHandle 切换为 Commit-Before-Publish"
```

---

### Task 2.1: `ReActAgent.prompt()` 异步原子受理、同 `requestId` 在途合并与 `recordBusyCommand` / `commands.ts` 迁移

**Files:**
- Modify: `apps/server/src/agent/react-agent.ts`
- Modify: `apps/server/src/agent/manager.ts`
- Modify: `apps/server/src/commands.ts`
- Modify: `apps/server/src/agent/react-agent.test.ts` (以及调用 `agent.prompt` / `commands.compact` 的测试)

- [ ] **Step 1: 编写/更新失败测试**

在 `apps/server/src/agent/react-agent.test.ts` 中覆盖：
1. `await agent.prompt(request)` 通过单次 `commitBatch` 原子落盘 `[turn/start, user/message]` 后才启动 `runTurn` 并返回 `{ accepted: true }`。
2. 并发两个相同 `requestId` 在 `commitBatch` 尚未落盘前同时调用 `agent.prompt()`：
   - 底层仅发生一次 `commitBatch`、只启动一次 `runTurn`；
   - 落盘成功时两者同返 `{ accepted: true }`；
   - 落盘失败时两者均以存储错误拒绝，内存无 `turn/start` 或 `user/message`，且该 `requestId` 未被占用，存储恢复后同 `requestId` 可正常重试成功。
3. `commitBatch` 在途期间收到不同 `requestId` 的 `prompt()` 或 `runMaintenance()`：立即返回 `AgentError("agent_busy")`（`409 agent_busy`）。
4. `recordBusyCommand()` 在 `prompt()` 落盘在途期间调用时，等待新启动的 Turn 退出后再通过 `session.commitBatch()` 原子落盘 `[command/run, command/done]`，不在 Turn 执行中途插入。
5. `beginStop()` 在 `prompt()` 落盘在途时触发：若落盘成功，立即中止新启动的 Turn 使其以取消收尾，且 `stop()` 等待其退出。

- [ ] **Step 2: 运行目标测试确认失败**

Run: `pnpm --filter @mharness/server exec node --import tsx --test src/agent/react-agent.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `react-agent.ts`、`manager.ts` 与 `commands.ts`**

1. 在 `apps/server/src/agent/react-agent.ts`：
   - 新增 `#pendingPrompt?: { readonly requestId: string; readonly promise: Promise<{ accepted: true }> };`
   - `get busy(): boolean` 改为：
     ```ts
     get busy(): boolean {
       return this.#state !== "idle" || this.#publishingIdle || this.#pendingPrompt !== undefined || this.#pendingBusyWrites > 0;
     }
     ```
   - `prompt(request: PromptRequest): Promise<{ accepted: true }>` 改为异步（先用 `Promise.resolve().then(...)` 构造 `promise` 并同步赋值 `#pendingPrompt`，彻底杜绝同步异常早于赋值清理的竞态）：
     ```ts
     prompt(request: PromptRequest): Promise<{ accepted: true }> {
       const events = this.session.snapshot().events;
       if (events.some((event) => event.seq >= this.session.inheritedEventCount && event.type === "user/message"
         && event.data.source.kind === "user" && "requestId" in event.data && event.data.requestId === request.requestId)) {
         return Promise.resolve({ accepted: true });
       }
       if (this.#pendingPrompt?.requestId === request.requestId) {
         return this.#pendingPrompt.promise;
       }
       try {
         this.#assertAdmission();
       } catch (error) {
         return Promise.reject(error);
       }
       const turn = events.reduce((max, event) => event.type === "turn/start" ? Math.max(max, event.data.turn) : max, 0) + 1;
       const entry: { readonly requestId: string; promise: Promise<{ accepted: true }> } = {
         requestId: request.requestId,
         promise: undefined as unknown as Promise<{ accepted: true }>,
       };
       const promise = Promise.resolve().then(async (): Promise<{ accepted: true }> => {
         try {
           await this.session.commitBatch(() => [
             { type: "turn/start", data: { turn } },
             {
               type: "user/message",
               surfaceOp: "append",
               data: {
                 turn,
                 requestId: request.requestId,
                 id: randomUUID(),
                 role: "user",
                 source: { kind: "user" },
                 content: request.content,
               },
             },
           ]);
         } catch (error) {
           if (this.#pendingPrompt === entry) this.#pendingPrompt = undefined;
           throw error;
         }
         this.#turn = turn;
         this.#controller = new AbortController();
         let finishRunning!: () => void;
         this.#running = new Promise<void>((resolve) => { finishRunning = resolve; });
         this.#setState("running");
         // 先切入 running 再清除 pendingPrompt，避免 busy 出现短暂空窗。
         if (this.#pendingPrompt === entry) this.#pendingPrompt = undefined;
         if (this.#closing) this.#controller.abort();
         const signal = this.#controller.signal;
         void Promise.resolve().then(() => this.runTurn({
           session: this.session, turn, step: 1, signal,
           publish: (notice) => this.#publish(notice),
           settleCompaction: (context, options) => this.settleCompaction(context, options),
         }))
           .catch((error: unknown) => {
             console.error("Turn 驱动失败", error);
             if (!signal.aborted && !(error instanceof Error && error.name === "AbortError")) this.#reportDirectoryError(turn);
           })
           .finally(() => { this.#controller = undefined; this.#turn = null; this.#setState("idle"); })
           .then(finishRunning, finishRunning);
         return { accepted: true };
       });
       entry.promise = promise;
       this.#pendingPrompt = entry;
       return promise;
     }
     ```
   - `recordBusyCommand` 改为分步等待（先等 `#pendingPrompt`，再等最新的 `#running` 与先前的 `#busyWrites`），然后 `await this.session.commitBatch(...)`，移除 `await this.session.flush()`：
     ```ts
     async recordBusyCommand(run: Extract<Event, { type: "command/run" }>["data"], text: string): Promise<void> {
       if (this.#closing) throw new AgentError("agent_closed");
       this.#pendingBusyWrites++;
       const previousBusyWrites = this.#busyWrites;
       const work = (async () => {
         try {
           await this.#pendingPrompt?.promise.catch(() => {});
           await Promise.all([this.#running, previousBusyWrites]);
           await this.session.commitBatch(() => [
             { type: "command/run", data: run },
             { type: "command/done", data: { commandId: run.commandId, kind: "error", text } },
           ]);
         } finally {
           this.#pendingBusyWrites--;
         }
       })();
       this.#busyWrites = work.then(() => {}, () => {});
       await work;
     }
     ```
   - `waitForIdle()`：先 `await this.#pendingPrompt?.promise.catch(() => {})`，再 `await this.#running; await this.#busyWrites;`。
   - 更新中文 JSDoc。
2. 在 `apps/server/src/agent/manager.ts`：
   - `#bindWriter` 中移除已删除的 `onError` 字段。
3. 在 `apps/server/src/commands.ts`：
   - `#compact()` 中 `writeDone` 改为 `await session.commit({ type: "command/done", data: { commandId, ...result } })`（移除 `session.flush()`）；`session.append({ type: "command/run", data: run })` 改为 `await session.commit({ type: "command/run", data: run })`。
   - 更新 JSDoc。

- [ ] **Step 4: 运行目标测试验证通过**

Run: `pnpm --filter @mharness/server exec node --import tsx --test src/agent/react-agent.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交 Task 2.1**

```powershell
git add apps/server/src/agent/react-agent.ts apps/server/src/agent/manager.ts apps/server/src/commands.ts apps/server/src/agent/react-agent.test.ts
git commit -m "feat(server): 迁移 ReActAgent.prompt 与命令记录为异步原子提交"
```

---

### Task 2.2: 迁移 `AssistantStreamAttempt`、`model-turn`、工具/审批与压缩链路为 Commit-Before-Publish

**Files:**
- Modify: `apps/server/src/agent/assistant-stream.ts`
- Modify: `apps/server/src/agent/request-context.ts`
- Modify: `apps/server/src/tools/result-event.ts`
- Modify: `apps/server/src/tools/operation.ts`
- Modify: `apps/server/src/approval/service.ts`
- Modify: `apps/server/src/tools/batch.ts`
- Modify: `apps/server/src/agent/compaction-lifecycle.ts`
- Modify: `apps/server/src/agent/commit-tool-result-pruning.ts`
- Modify: `apps/server/src/agent/commit-compaction-summary.ts`
- Modify: `apps/server/src/agent/settle-compaction-summary.ts`
- Modify: `apps/server/src/agent/model-turn.ts`
- Modify: `apps/server/src/**/*.test.ts`（适配移除 `bindCheckpoint` / `session.flush()` 与异步 API）

- [ ] **Step 1: 编写/更新失败测试覆盖核心新语义**

在对应的测试文件中新增/更新用例：
1. `assistant-stream.test.ts`：`attempt.commit(persist)` 异步等待 `persist()` 完成后才发 `end: committed`；若 `persist()` 拒绝，`#ended` 未置位，随后 `attempt.abandon()` 发出 `end: abandoned`。
2. `request-context.test.ts`：`await prepare(session)` 在 `request/header` 提交失败时不更新内部 `seen` 状态且不污染内存。
3. `approval/service.test.ts`：`approval/asked` 提交失败抛 `ApprovalCheckpointError`、内存无 `approval/asked`、不调用审批渠道；并发同 `operation` 请求仅提交一次 `approval/asked`；`approval/asked` 落盘期间取消不调用审批渠道并结算为 `cancelled`；`approval/decided` 提交失败抛 `ApprovalCheckpointError`、内存无 `approval/decided`、不进入工具派发。
4. `tools/batch.test.ts` / `tools/operation.test.ts` / `tools/result-event.test.ts`：`tool/call` 或 `tool/operation` 提交失败阻止工具派发且无内存脏状态；等待 `tool/operation` 或 `approval/decided` 提交期间取消且提交随后成功时，工具不执行并提交 `ABORTED_BEFORE_DISPATCH`。
5. 压缩相关测试（`compaction-lifecycle.test.ts`、`commit-tool-result-pruning`、`commit-compaction-summary`、`settle-compaction-summary`、`tool-result-pruning-acceptance.test.ts`）：
   - `compaction/start` 提交失败时内存无 `compaction/start`、不调用摘要模型、不补写 `compaction/end`。
   - `commitToolResultPruning` 的 `commitBatch()` 失败时内存与 surface 无脏状态、抛出 `CompactionCheckpointError` 并阻止下游模型调用；本地校验失败不误报 `CompactionCheckpointError`。
   - `commitCompactionSummary` 的成功三连批次 `commitBatch()` 失败回滚时内存与 surface 不变、`settleCompactionSummary` 尝试提交失败 `compaction/end` 后抛出 `CompactionCheckpointError`；本地校验失败仍归类为 `success-commit-failed`。
6. `model-turn.test.ts`：`step/start` 或 `request/header` 提交失败阻止模型请求（Provider 调用次数 0），`assistant/message` 提交失败发 `end: abandoned` 并阻止工具派发；`!canDispatch` 下 `appendToolResult` 存储失败优先于同时取消；`step` 失败后 `step/end` 再次失败不重复发出 `agent/error`。

- [ ] **Step 2: 逐模块实现异步 Commit-Before-Publish 迁移**

1. **`apps/server/src/agent/assistant-stream.ts`**：
   - 将 `commit` 改为异步等待 `await persist()` 完成后置 `#ended = true` 并发布 `assistant/end (committed)`；失败时保持 `#ended = false` 交由 `abandon()` 发布 `assistant/end (abandoned)`。
2. **`apps/server/src/agent/request-context.ts`**：
   - `prepare` 改为 `async`：`const event = await session.commit({ type: "request/header", ... });`，提交成功后再 `seen.set(session, ...)`；更新 JSDoc。
3. **`apps/server/src/tools/result-event.ts`**：
   - `appendToolResult` 改为 `async`，内部使用 `return session.commit({ type: "tool/result", ... })`；更新 JSDoc。
4. **`apps/server/src/tools/operation.ts`**：
   - `prepareToolOperation` 改为 `async`，所有 `appendToolResult` 与 `tool/operation` 均 `await session.commit(...)`；更新 JSDoc。
5. **`apps/server/src/approval/service.ts`**：
   - 移除 `flush(session)`；新增 `commitApproval(session, candidate)` 包装 `await session.commit(candidate)`，失败抛出 `new ApprovalCheckpointError(error)`。
   - 新增 `#creating = new Map<string, Promise<ApprovalOutcome>>()`（键为 `JSON.stringify([sessionId, operationId])`）：
     - `request()` 入口同步检查归属、`operationClosed`、已有 `#creating.get(opKey)`（命中直接复用）、已有 `approval/asked` + `#pending.get(key)` + 已有 `approval/decided`（已落盘直接返回 `decision.data.outcome`）。
     - 若需新建 `approval/asked`，同步在 `#creating` 占位，异步 `await commitApproval(session, { type: "approval/asked", ... })` 落盘后再登记 `#pending` 并从 `#creating` 清理（提交失败也在 `finally` 清理 `#creating` 并传播 `ApprovalCheckpointError`，不调审批渠道）。
     - `Pending` 移除 `ready` 字段；登记 `#pending` 后，若 `signal.aborted` 已为 `true`，直接走 `this.#settle(pending, "cancelled")`（短路跳过 `this.channel`，且 `#settle` 异常经 `pending.reject` 传播）。
     - `#settle()` 经 `await commitApproval(...)` 落盘 `approval/decided` 后 resolve。
     - `respond()` 命中已存在 `decided` 时直接返回，无需 `flush`。
6. **`apps/server/src/tools/batch.ts`**：
   - 移除 `checkpoint` 参数。
   - `tool/call` 经 `await session.commit(...)`，`prepareToolOperation` / `approvals.request` / `appendToolResult` 全部 `await`。
   - 对 `session.commit`、`prepareToolOperation`、`appendToolResult` 的存储失败调用 `onStorageFailure?.(error)` 后直接 re-throw；对 `approvals.request` 抛出的 `ApprovalCheckpointError` 调用 `onStorageFailure?.(error.cause)` 后直接 re-throw；对渠道非存储异常尽力 `try { await appendToolResult(..., "TOOL_NOT_STARTED"); } catch (storageError) { onStorageFailure?.(storageError); }` 后 re-throw 原渠道错误（若清理时存储失败则已上报 `onStorageFailure`）。
   - `gate.dispatch` 前已有 `if (signal.aborted) cancel();`，确保在等待 `tool/operation` / `approval/decided` 落盘期间发生的取消直接结算为 `ABORTED_BEFORE_DISPATCH` 而不执行工具正文。
7. **`apps/server/src/agent/compaction-lifecycle.ts`**：
   - `runCompactionAttempt` 中 `compaction/start` 改为 `try { await context.session.commit({ type: "compaction/start", data: attempt }); } catch (error) { return { status: "start-not-confirmed", attempt, error }; }`。
8. **`apps/server/src/agent/commit-tool-result-pruning.ts`**：
   - 改为 `let prepared = false; await context.session.commitBatch(() => { ... }, { onPrepared: () => { prepared = true; } })`；捕获异常时仅当 `prepared` 为 `true` 才包装为 `new CompactionCheckpointError(error)`，否则（取消或本地构建/校验错误）原样透传。
9. **`apps/server/src/agent/commit-compaction-summary.ts`**：
   - 用 `let prepared = false;` 配合 `{ onPrepared: () => { prepared = true; } }`：
     - `error === conflict` -> `return { status: "selection-changed", attempt }`
     - `!prepared` -> `return { status: "success-commit-failed", attempt, error, ...(cancelled ? { cancelled: true } : {}) }`
     - `prepared` -> `return { status: "commit-checkpoint-failed", side: "success", attempt, error }`
10. **`apps/server/src/agent/settle-compaction-summary.ts`**：
    - `source.status === "commit-checkpoint-failed"` 时：
      - `source.side === "start"`：`compaction/start` 未入内存未落盘，直接 `throw new CompactionCheckpointError(source.error)`，不补写 `compaction/end`。
      - `source.side === "success"`：尝试 `await context.session.commit({ type: "compaction/end", data: { ...source.attempt, status: "failed", reason: JSON.stringify({ status: "failed", code: "success-checkpoint-failed", message: "摘要成功批次提交失败" }) } })`（若该终态提交也失败，B1 仍抛 `CompactionCheckpointError(source.error)`，B2 接入自动驱逐）。
    - 其余失败/取消终态改为 `await context.session.commit({ type: "compaction/end", ... })`，失败抛 `CompactionCheckpointError(error)`。
    - 同步更新 `@apps/server/src/agent/settle-compaction-summary.ts` 的中文 JSDoc，准确说明 `start` 失败不补写 `end`、`success` 失败尝试补写失败 `end`。
11. **`apps/server/src/agent/model-turn.ts`**：
    - 封装 `commitEvent`（`try { return await session.commit(...); } catch (error) { storageFailure(error); throw error; }`），全部 `session.append(...)` 切换为 `await commitEvent(...)`。
    - `stepOpen = true` 仅在 `step/start` 提交成功后置位。
    - `await prepareRequest(session, false, fixed)` 纳入 `storageFailure(error)` 守卫（`fixed` 已在 `snapshot()` 完成配置与工具校验）。
    - `await attempt.commit(() => commitEvent(...))` 结算 `assistant/message` 与 `assistant/attempt`。
    - 移除 `recoverOverflow` 前、`runToolBatch` 前与 step 末尾的所有 `await session.flush()`。
    - `runToolBatch` 调用移除 `checkpoint` 实参。
    - `!canDispatch` 分支的 `await appendToolResult(...)` 纳入 `storageFailure(error)` 守卫，确保存储提交失败优先于同时发生的取消。
    - `step` `finally` 中 `attempt?.abandon()` 后若 `stepOpen` 为 true，尝试 `await session.commit({ type: "step/end", data: { turn, step } })`；若失败则 `continued = false`，且仅当 `!storageFailed` 时调用 `storageFailure(error)`、设置 `turnReason = { kind: "error", error: { code: storageCode, message: "本轮执行失败" } }` 并 `publish({ type: "agent/error", turn, message: "本轮执行失败" })`（避免重复发布 `agent/error`）。
    - 外层 `finally` 中 `await session.commit({ type: "turn/end", data: { turn, reason: turnReason } })`（B1 失败原样抛出不伪造终态；B2 落地自动驱逐与 `follow` 断连）。
12. 迁移 `apps/server/src/**/*.test.ts` 中所有过时的 `bindCheckpoint`、`session.flush()`、已绑定会话上的同步 `append` 和同步调用点。

- [ ] **Step 3: 运行全量 B1 验收检查**

Run:
- `pnpm typecheck`
- `pnpm --filter @mharness/session-sqlite test`
- `pnpm --filter @mharness/server test`
Expected: 全部 PASS，零类型错误、零失败测试。

- [ ] **Step 4: 提交 Task 2.2**

```powershell
git add apps/server
git commit -m "feat(server): 迁移模型驱动、工具审批与压缩链路为 Commit-Before-Publish"
```
