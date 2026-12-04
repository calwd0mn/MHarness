import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Session, readPersistedSessionHistory, type SessionAppendInput } from "@mharness/session/server";
import { followFrameSchema, rawSessionEventFrameSchema, rawSessionHistorySchema } from "@mharness/session/contracts";
import { runCompactionAttempt, type CompactionAttemptContext, type CompactionAttemptIdentity } from "./compaction-lifecycle.ts";
import type { StreamChunk } from "../model/adapter.ts";
import { LlmRuntime } from "../model/runtime.ts";
import { AgentManager } from "./manager.ts";
import { createModelTurnDriver } from "./model-turn.ts";
import { followSession } from "../session/follow.ts";
import { type RunTurn } from "./react-agent.ts";
import { openTestSqlite } from "../test-support/sqlite.ts";

const summaryInput = { systemPrompt: "摘要", messages: [], tools: [] } as const;
function summaryModel(onCall: () => void = () => {}) {
  return new LlmRuntime({ mock: { async *generate() { onCall(); yield { type: "finish", reason: { kind: "stop" } }; } } }).prepare({ provider: "mock", model: "m" });
}

function prompt(requestId: string) {
  return { requestId, content: [{ type: "text" as const, text: requestId }] };
}

function deferred<TResult>() {
  let resolve!: (value: TResult) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<TResult>((accept, rejectPromise) => {
    resolve = accept;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

test("底层提交失败时 compaction/start 返回 start-not-confirmed、内存零污染且不调用模型", async () => {
  const session = new Session({ sessionId: "start-fail", createdAt: 1 });
  const fault = new Error("commit failed");
  let calls = 0;
  session.bindCommitter({
    async commit() {
      throw fault;
    },
  });
  const result = await runCompactionAttempt(
    { session, turn: null, signal: new AbortController().signal },
    () => ({ kind: "ready", input: summaryInput, model: summaryModel(() => { calls++; }) }),
  );
  assert.equal(result.status, "start-not-confirmed");
  assert.equal(result.error, fault);
  assert.equal(calls, 0);
  assert.equal(session.seq, 0);
  assert.deepEqual(session.snapshot().events, []);
});

async function persistedAgent(testContext: TestContext, runTurn: RunTurn) {
  const dir = await mkdtemp(join(tmpdir(), "compact-agent-"));
  const path = join(dir, "db.sqlite");
  const sqlite = await openTestSqlite(path);
  const store = sqlite.persistence;
  const manager = new AgentManager(store, runTurn);
  testContext.after(async () => {
    try { await manager.close(); } finally { await sqlite.close(); await rm(dir, { recursive: true, force: true }); }
  });
  const header = { sessionId: "s", createdAt: 1 };
  const seed = new Session(header);
  seed.append({ type: "turn/start", data: { turn: 1 } });
  seed.append({ type: "user/message", surfaceOp: "append", data: {
    ...prompt("old"), id: "old", turn: 1, role: "user", source: { kind: "user" },
  } });
  seed.append({ type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
  const handle = await store.create(header);
  try { await handle.append(seed.snapshot().events); } finally { await handle.close(); }
  const agent = await manager.load("s");
  const read = () => readPersistedSessionHistory(store, "s");
  return { path, manager, agent, read };
}

function followFrame(frame: IteratorResult<string>) {
  assert.ok(!frame.done);
  return followFrameSchema.parse(JSON.parse(frame.value.slice("data: ".length)));
}

for (const scope of ["独立维护", "Turn 内"] as const) {
  for (const outcome of ["成功", "取消"] as const) {
    test(`${scope}摘要在 start 后生成，${outcome}终态确认后才退出原占用`, { timeout: 8000 }, async (testContext) => {
      const inTurn = scope === "Turn 内";
      const cancel = outcome === "取消";
      const entered = deferred<AbortSignal>();
      const abort = deferred<void>();
      const modelGate = deferred<void>();
      const cleaning = deferred<void>();
      const cleanupGate = deferred<void>();
      const settlementEntered = deferred<void>();
      const settlementGate = deferred<void>();
      let summaryCalls = 0;
      let businessCalls = 0;
      let hookSignal: AbortSignal | undefined;
      let committedAtBusiness: string[] | undefined;
      const runtime = new LlmRuntime({
        summary: {
          async *generate(_request, signal) {
            summaryCalls++;
            const onAbort = () => abort.resolve();
            signal.addEventListener("abort", onAbort);
            entered.resolve(signal);
            try {
              await modelGate.promise;
              signal.throwIfAborted();
              yield { type: "finish", reason: { kind: "stop" } };
            } finally {
              signal.removeEventListener("abort", onAbort);
              cleaning.resolve();
              await cleanupGate.promise;
            }
          },
        },
        business: {
          async *generate() {
            businessCalls++;
            committedAtBusiness = (await read())?.records.map(({ event }) => event.type);
            yield { type: "block-start", index: 0, blockType: "text" };
            yield { type: "text-delta", index: 0, text: "业务回复" };
            yield { type: "block-end", index: 0, block: { type: "text", text: "业务回复" } };
            yield { type: "finish", reason: { kind: "stop" } };
          },
        },
      });
      const summary = runtime.prepare({ provider: "summary", model: "m" });
      const summarize = async (context: CompactionAttemptContext) => {
        hookSignal = context.signal;
        const result = await runCompactionAttempt(context,
          () => ({ kind: "ready", input: summaryInput, model: summary }));
        settlementEntered.resolve();
        await settlementGate.promise;
        if (cancel) {
          assert.equal(result.status, "generation-failed");
          assert.equal(result.error, context.signal.reason);
        } else {
          assert.equal(result.status, "generated");
          assert.deepEqual(result.value.finishReason, { kind: "stop" });
        }
        await context.session.commitBatch((firstSeq) => cancel
          ? [{ type: "compaction/end", data: { ...result.attempt, status: "cancelled", reason: "user" } }]
          : batch(firstSeq, result.attempt, { start: 1, end: 1 }));
      };
      const { path, manager, agent, read } = await persistedAgent(testContext, createModelTurnDriver({
        runtime, config: () => ({ provider: "business", model: "m" }), systemPrompt: () => "业务",
        preStep: summarize,
      }));
      const reader = new DatabaseSync(path, { readOnly: true });
      const readCount = () => reader.prepare("SELECT COUNT(*) AS count FROM mh_events WHERE session_id = 's'").get()?.count;
      const observed: string[] = [];
      const off = agent.onObservation((notice) => observed.push(notice.type === "event" ? notice.event.type : notice.type));
      const follow = followSession(manager, read, "s", new AbortController().signal);
      const request = prompt("new");
      const expectedStart = inTurn ? 7 : 3;
      let startCommitChecked = false;
      const exec = DatabaseSync.prototype.exec;
      const monitor = testContext.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
        if (sql === "COMMIT" && this.isTransaction && readCount() === expectedStart) {
          startCommitChecked = true;
          assert.equal(agent.session.seq, expectedStart);
          assert.equal(summaryCalls, 0);
        }
        exec.call(this, sql);
      });
      let operation: Promise<void> | undefined;
      try {
        assert.equal(followFrame(await follow.next()).type, "snapshot");
        if (inTurn) {
          await agent.prompt(request);
          operation = agent.waitForIdle();
        } else {
          operation = agent.runMaintenance((signal) => summarize({
            session: agent.session, turn: null, signal,
          }));
        }
        const signal = await Promise.race([
          entered.promise,
          operation.then(() => assert.fail("原占用在摘要启动前退出")),
        ]);
        monitor.mock.restore();
        assert.equal(startCommitChecked, true);
        assert.equal(signal, hookSignal);
        assert.equal(agent.state, inTurn ? "running" : "maintenance");
        const before = (await read())?.records.map(({ event }) => event);
        const start = before?.at(-1);
        assert.equal(start?.type, "compaction/start");
        assert.equal(start.seq, expectedStart);
        assert.equal(start.data.turn, inTurn ? 2 : null);
        if (inTurn) assert.deepEqual(before?.slice(3).map(({ type }) => type), ["agent/inbox/spliced", "turn/start", "agent/inbox/spliced", "user/message", "compaction/start"]);
        for (let seq = 3; seq <= expectedStart; seq++) {
          const frame = followFrame(await follow.next());
          assert.deepEqual(frame, { type: "event", event: before?.[seq] });
        }
        const reconnect = followSession(manager, read, "s", new AbortController().signal);
        try {
          const frame = followFrame(await reconnect.next());
          assert.equal(frame.type, "snapshot");
          assert.deepEqual(frame.records.map(({ event }) => event), before);
          assert.deepEqual(frame.assistantStream, { revision: 0 });
        } finally { await reconnect.return(undefined); }
        await follow.return(undefined);
        assert.equal(signal.aborted, false);
        assert.deepEqual(await agent.prompt(inTurn ? request : prompt("old")), { accepted: true });
        await assert.rejects(agent.runMaintenance(async () => {}), { code: "agent_busy" });
        if (cancel) { agent.cancel(); await abort.promise; }
        modelGate.resolve();
        await cleaning.promise;
        assert.equal(agent.state, inTurn ? "running" : "maintenance");
        cleanupGate.resolve();
        await settlementEntered.promise;
        assert.equal(agent.state, inTurn ? "running" : "maintenance");
        assert.equal((await read())?.records.at(-1)?.event.type, "compaction/start");
        assert.equal(businessCalls, 0);
        settlementGate.resolve();
        await operation;
        assert.equal(agent.state, "idle");
        assert.equal(summaryCalls, 1);
        const events = (await read())?.records.map(({ event }) => event);
        assert.ok(events);
        const end = events.find((event) => event.type === "compaction/end");
        assert.deepEqual(end?.data, cancel ? { ...start.data, status: "cancelled", reason: "user" } : { ...start.data, status: "succeeded" });
        assert.deepEqual(events.slice(expectedStart + 1).map(({ type }) => type), [
          ...(cancel ? [] : ["compaction/summary", "user/message"]), "compaction/end",
          ...(inTurn ? cancel ? ["turn/end"] : ["step/start", "request/header", "assistant/message", "step/end", "turn/end"] : []),
        ]);
        assert.equal(businessCalls, inTurn && !cancel ? 1 : 0);
        if (inTurn && !cancel) assert.ok(committedAtBusiness?.includes("compaction/end"));
        if (inTurn && cancel) assert.deepEqual(events.at(-1)?.data, { turn: 2, reason: { kind: "aborted", reason: "user" } });
      } finally {
        monitor.mock.restore();
        modelGate.resolve();
        cleanupGate.resolve();
        settlementGate.resolve();
        await operation?.catch(() => {});
        await follow.return(undefined);
        off();
        reader.close();
      }
    });
  }
}

test("同步捕获后提交 start，确认后 Adapter 仅使用已捕获值", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const commit = deferred<void>();
  session.bindCommitter({ async commit() { await commit.promise; } });
  let system = "captured";
  let captures = 0;
  let atCaptureMicrotask: number | undefined;
  const sent: string[] = [];
  const prepared = new LlmRuntime({ mock: {
    async *generate(request) {
      sent.push(request.systemPrompt);
      yield { type: "finish", reason: { kind: "stop" } };
    },
  } }).prepare({ provider: "mock", model: "m" });
  const operation = runCompactionAttempt(
    { session, turn: null, signal: new AbortController().signal },
    () => {
      captures++;
      queueMicrotask(() => {
        atCaptureMicrotask = session.seq;
        system = "changed";
      });
      return { kind: "ready", input: Object.freeze({ systemPrompt: system, messages: [], tools: [] }), model: prepared };
    },
  );
  try {
    await Promise.resolve();
    assert.equal(system, "changed");
    // Commit-Before-Publish：落盘确认前 session.seq 仍为 0
    assert.equal(atCaptureMicrotask, 0);
    assert.deepEqual(sent, []);
  } finally { commit.resolve(); }
  const result = await operation;
  assert.equal(result.status, "generated");
  assert.deepEqual(result.value.finishReason, { kind: "stop" });
  assert.equal(captures, 1);
  assert.deepEqual(sent, ["captured"]);
  const events = session.snapshot().events;
  assert.deepEqual(events.map((event) => event.type), ["compaction/start"]);
  assert.deepEqual(events[0]?.data, result.attempt);
});

test("无范围、捕获异常和预先取消都不提交 start", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const controller = new AbortController();
  let captures = 0;
  let commits = 0;
  const failure = new Error("capture failed");
  const context = { session, turn: null, signal: controller.signal };
  const capture = () => {
    captures++;
    return { kind: "no-range" } as const;
  };
  session.bindCommitter({ async commit() { commits++; } });
  assert.deepEqual(await runCompactionAttempt(context, capture), { status: "no-range" });
  await assert.rejects(runCompactionAttempt(context, () => { throw failure; }), (error) => error === failure);
  controller.abort(failure);
  await assert.rejects(runCompactionAttempt(context, capture), (error) => error === failure);
  assert.deepEqual({ captures, commits, events: session.seq }, { captures: 1, commits: 0, events: 0 });
});

test("摘要入口组装模型输出及用量", async () => {
  const session = new Session({ sessionId: "summary-output", createdAt: 1 });
  let calls = 0;
  const prepared = new LlmRuntime({ mock: { async *generate() {
    calls++;
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: "摘要" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "摘要" } };
    yield { type: "usage", usage: { inputTokens: 10, outputTokens: 2 } };
    yield { type: "finish", reason: { kind: "stop" } };
  } } }).prepare({ provider: "mock", model: "m" });
  const result = await runCompactionAttempt(
    { session, turn: null, signal: new AbortController().signal },
    () => ({ kind: "ready", input: summaryInput, model: prepared }),
  );
  assert.equal(result.status, "generated");
  assert.equal(calls, 1);
  assert.deepEqual(result.value, { blocks: [{ type: "text", text: "摘要" }], finishReason: { kind: "stop" }, usage: { inputTokens: 10, outputTokens: 2 } });
});

test("等待确认期间取消，保留提交的 start 且不启动生成", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const controller = new AbortController();
  const commit = deferred<void>();
  const started = deferred<void>();
  let calls = 0;
  session.bindCommitter({ async commit() { started.resolve(); await commit.promise; } });
  const operation = runCompactionAttempt(
    { session, turn: null, signal: controller.signal },
    () => ({ kind: "ready", input: summaryInput, model: summaryModel(() => { calls++; }) }),
  );
  try {
    await started.promise;
    assert.equal(session.seq, 0);
    controller.abort();
  } finally { commit.resolve(); }
  const result = await operation;
  assert.equal(result.status, "generation-failed");
  assert.equal(result.error, controller.signal.reason);
  assert.equal(calls, 0);
  const events = session.snapshot().events;
  assert.deepEqual(events.map(({ type }) => type), ["compaction/start"]);
  assert.deepEqual(events[0]?.data, result.attempt);
});

test("SQLite start 事务回滚时内存零污染、不生成摘要，故障恢复后可正常重试", async (testContext) => {
  const { path, agent, read } = await persistedAgent(testContext, async () => {});
  const prefix = await read();
  const observe: string[] = [];
  const off = agent.onObservation((notice) => { if (notice.type === "event") observe.push(notice.event.type); });
  testContext.after(off);
  const db = new DatabaseSync(path);
  db.exec("CREATE TRIGGER fail_start BEFORE INSERT ON mh_events WHEN NEW.seq = 3 BEGIN SELECT RAISE(ABORT, 'start failure'); END");
  let calls = 0;
  try {
    const result = await agent.runMaintenance((signal) => runCompactionAttempt(
      { session: agent.session, turn: null, signal },
      () => ({ kind: "ready", input: summaryInput, model: summaryModel(() => { calls++; }) }),
    ));
    assert.equal(result.status, "start-not-confirmed");
    assert.equal(agent.state, "idle");
    assert.equal(calls, 0);
    assert.deepEqual(await read(), prefix);
    assert.deepEqual(observe, []);
    assert.equal(agent.snapshot().records.length, prefix?.records.length ?? 0);
    db.exec("DROP TRIGGER fail_start");
    const retry = await agent.runMaintenance((signal) => runCompactionAttempt(
      { session: agent.session, turn: null, signal },
      () => ({ kind: "ready", input: summaryInput, model: summaryModel(() => { calls++; }) }),
    ));
    assert.equal(retry.status, "generated");
    assert.equal(calls, 1);
    assert.deepEqual(agent.snapshot().records, (await read())?.records);
  } finally {
    db.exec("DROP TRIGGER IF EXISTS fail_start");
    db.close();
  }
});

test("维护压缩各自分配身份并在原占用封口", async (testContext) => {
  const { agent, read } = await persistedAgent(testContext, async () => {});
  const identities = [];
  for (const range of [{ start: 1, end: 1 }, { start: 5, end: 5 }]) {
    const identity = await agent.runMaintenance(async (signal) => {
      const context = { session: agent.session, turn: null, signal };
      const result = await runCompactionAttempt(context, () => ({ kind: "ready", input: summaryInput, model: summaryModel() }));
      assert.equal(result.status, "generated");
      assert.equal(agent.state, "maintenance");
      await agent.session.commitBatch((seq) => batch(seq, result.attempt, range));
      return result.attempt;
    });
    assert.ok(identity.compactionId);
    identities.push(identity);
  }
  assert.notEqual(identities[0]?.compactionId, identities[1]?.compactionId);
  const ends = (await read())?.records.flatMap(({ event }) => event.type === "compaction/end" ? [event.data] : []);
  assert.deepEqual(ends, identities.map((identity) => ({ ...identity, status: "succeeded" })));
});

test("摘要生成拒绝保留原始错误和已确认身份", async (testContext) => {
  const { agent, read } = await persistedAgent(testContext, async () => {});
  const failure = new Error("summary failed");
  const result = await agent.runMaintenance((signal) => runCompactionAttempt(
    { session: agent.session, turn: null, signal },
    () => ({ kind: "ready", input: summaryInput, model: { ...summaryModel(), async *generate() { throw failure; } } }),
  ));
  assert.equal(result.status, "generation-failed");
  assert.equal(result.error, failure);
  const records = (await read())?.records.slice(3);
  assert.equal(records?.length, 1);
  assert.equal(records[0]?.event.type, "compaction/start");
  assert.deepEqual(records[0]?.event.data, result.attempt);
});

function prefix(session: Session): void {
  for (const turn of [1, 2]) session.append({ type: "user/message", surfaceOp: "append", data: {
    id: `u${turn}`, role: "user", turn, requestId: `r${turn}`, source: { kind: "user" }, content: [{ type: "text", text: `消息${turn}` }],
  } });
  session.append({ type: "compaction/start", data: { compactionId: "c", turn: null } });
}

function batch(firstSeq: number, attempt: CompactionAttemptIdentity = { compactionId: "c", turn: null }, range = { start: 0, end: 1 }, messageId = "summary"): readonly SessionAppendInput[] {
  const { start, end } = range;
  const shadowedSeqs = start === end ? [start] : [start, end];
  return [
    { type: "compaction/summary", data: { compactionId: attempt.compactionId, ...(attempt.sourceCommandId === undefined ? {} : { sourceCommandId: attempt.sourceCommandId }), summary: "摘要", shadowedRange: range, shadowedSeqs, route: { provider: "p", model: "m" } } },
    { type: "user/message", surfaceOp: { op: "replace", ...range }, sourceEventSeqs: [firstSeq, ...shadowedSeqs], data: {
      id: messageId, role: "user", source: { kind: "compact", compactionId: attempt.compactionId }, ...(attempt.sourceCommandId === undefined ? {} : { sourceCommandId: attempt.sourceCommandId }), content: [{ type: "text", text: "摘要" }],
    } },
    { type: "compaction/end", data: { ...attempt, status: "succeeded" } },
  ];
}

test("手动身份贯穿真实 SQLite 的开始、摘要、checkpoint 和终态", async (testContext) => {
  const { agent, read } = await persistedAgent(testContext, async () => {});
  const identity = { compactionId: "fixed-compaction", sourceCommandId: "command-1" };
  let persistedBeforeGeneration = false;
  const result = await agent.runMaintenance(async (signal) => {
    const context = { session: agent.session, turn: null, signal, identity };
    const model = new LlmRuntime({ mock: { async *generate() {
      const start = (await read())?.records.at(-1)?.event;
      assert.equal(start?.type, "compaction/start");
      assert.deepEqual(start.data, { ...identity, turn: null });
      persistedBeforeGeneration = true;
      yield { type: "finish", reason: { kind: "stop" } };
    } } }).prepare({ provider: "mock", model: "m" });
    const attempt = await runCompactionAttempt(context, () => ({ kind: "ready", input: summaryInput, model }));
    assert.equal(attempt.status, "generated");
    assert.equal(persistedBeforeGeneration, true);
    assert.deepEqual(attempt.attempt, { ...identity, turn: null });
    assert.ok(Object.isFrozen(attempt.attempt));
    await agent.session.commitBatch((firstSeq) => batch(firstSeq, attempt.attempt, { start: 1, end: 1 }));
    return attempt;
  });
  const history = await read();
  assert.ok(history);
  const records = history.records.slice(3).map(({ event }) => event);
  assert.deepEqual(records.map((event) => event.type), ["compaction/start", "compaction/summary", "user/message", "compaction/end"]);
  for (const event of records) {
    assert.ok(event.type === "compaction/start" || event.type === "compaction/summary" || event.type === "user/message" || event.type === "compaction/end");
    if (event.type === "user/message") {
      assert.ok(event.data.source.kind === "compact");
      assert.ok("sourceCommandId" in event.data);
      assert.equal(event.data.sourceCommandId, identity.sourceCommandId);
      assert.equal(event.data.source.compactionId, result.attempt.compactionId);
    } else {
      assert.equal(event.data.sourceCommandId, identity.sourceCommandId);
      assert.equal(event.data.compactionId, result.attempt.compactionId);
    }
  }
  const restored = new Session(agent.session.header, { seed: { kind: "restore", inheritedEventCount: 0, events: history.records.map(({ event }) => event) } });
  assert.deepEqual(restored.snapshot().events, agent.session.snapshot().events);
});

test("手动生成失败保留身份，自动生成省略命令关联，旧日志可重放", async () => {
  const session = new Session({ sessionId: "identity", createdAt: 1 });
  const controller = new AbortController();
  const signal = controller.signal;
  const context = { session, turn: null, signal };
  const error = new Error("generation failed");
  const model = new LlmRuntime({ mock: { async *generate() { controller.abort(error); yield { type: "finish", reason: { kind: "stop" } }; } } }).prepare({ provider: "mock", model: "m" });
  const failed = await runCompactionAttempt({ ...context, identity: { compactionId: "fixed", sourceCommandId: "cmd" } }, () => ({ kind: "ready", input: summaryInput, model }));
  assert.equal(failed.status, "generation-failed");
  assert.equal(failed.error, error);
  assert.deepEqual(failed.attempt, { compactionId: "fixed", sourceCommandId: "cmd", turn: null });
  const automatic = await runCompactionAttempt({ ...context, signal: new AbortController().signal }, () => ({ kind: "ready", input: summaryInput, model: summaryModel() }));
  assert.equal(automatic.status, "generated");
  assert.notEqual(automatic.attempt.compactionId, "fixed");
  assert.equal(Object.hasOwn(automatic.attempt, "sourceCommandId"), false);
  const old = new Session({ sessionId: "old", createdAt: 1 });
  prefix(old);
  await old.commitBatch(batch);
  const restored = new Session(old.header, { seed: { kind: "restore", inheritedEventCount: 0, events: old.snapshot().events } });
  assert.deepEqual(restored.snapshot().events, old.snapshot().events);
});

test("单轨批次提交后同步发布完整事件，协议保留原始事件", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  prefix(session);
  let commits = 0;
  session.bindCommitter({ async commit() { commits++; } });
  const observed: number[] = [];
  session.on("session/event", (event) => {
    observed.push(event.seq);
    assert.equal(session.seq, 6);
    assert.equal(session.deriveMessages().length, 1);
    assert.equal(session.replaceGeneration, 1);
  });
  await session.commitBatch(batch);
  assert.deepEqual(observed, [3, 4, 5]);
  assert.equal(commits, 1);
  const records = session.snapshot().events.map((event) => ({ type: "event" as const, event }));
  for (const frame of records) {
    assert.deepEqual(rawSessionEventFrameSchema.parse(frame), frame);
    assert.deepEqual(followFrameSchema.parse(frame), frame);
  }
  assert.deepEqual(rawSessionHistorySchema.parse({ sessionId: "s", inheritedEventCount: 0, cursor: 5, records }).records, records);
  for (const invalid of [
    { type: "compaction/start", data: { compactionId: "c" } },
    { type: "compaction/start", data: { compactionId: "c", turn: 0 } },
    { type: "compaction/end", data: { compactionId: "c", turn: null, status: "failed" } },
    { type: "compaction/end", data: { compactionId: "c", turn: null, status: "succeeded", reason: "bad" } },
    { type: "compaction/end", data: { compactionId: "c", sourceCommandId: "", turn: null, status: "failed", reason: "bad" } },
  ]) assert.equal(rawSessionEventFrameSchema.safeParse({ type: "event", event: { ...invalid, seq: 0, time: 1 } }).success, false);
  for (const event of [
    { type: "compaction/start", data: { compactionId: "d", turn: 2 } },
    { type: "compaction/end", data: { compactionId: "d", turn: 2, status: "cancelled", reason: "cancelled" } },
    { type: "compaction/end", data: { compactionId: "d", sourceCommandId: "cmd", turn: null, status: "failed", reason: "failed" } },
  ]) assert.equal(rawSessionEventFrameSchema.safeParse({ type: "event", event: { ...event, seq: 0, time: 1 } }).success, true);
});

test("真实 SQLite 单轨批次在失败时整批回滚且内存零污染，恢复后按原 seq 完整落盘", async (testContext) => {
  const dir = await mkdtemp(join(tmpdir(), "compact-sqlite-"));
  const path = join(dir, "db.sqlite");
  const sqlite = await openTestSqlite(path);
  const store = sqlite.persistence;
  const injection = new DatabaseSync(path);
  testContext.after(async () => { injection.close(); await sqlite.close(); await rm(dir, { recursive: true, force: true }); });
  for (const id of ["success", "rollback"]) {
    const header = { sessionId: id, createdAt: 1 };
    const handle = await store.create(header);
    await handle.flush();
    const session = new Session(header);
    handle.bind(session);
    for (const turn of [1, 2]) {
      await session.commit({ type: "user/message", surfaceOp: "append", data: {
        id: `u${turn}`, role: "user", turn, requestId: `r${turn}`, source: { kind: "user" }, content: [{ type: "text", text: `消息${turn}` }],
      } });
    }
    await session.commit({ type: "compaction/start", data: { compactionId: "c", turn: null } });
    if (id === "rollback") injection.exec("CREATE TRIGGER fail_compact BEFORE INSERT ON mh_events WHEN NEW.session_id = 'rollback' AND NEW.seq = 4 BEGIN SELECT RAISE(ABORT, 'failure'); END");
    if (id === "rollback") {
      await assert.rejects(session.commitBatch(batch));
      const duringFailure = await readPersistedSessionHistory(store, id);
      assert.equal(duringFailure?.records.length, 3);
      assert.equal(session.seq, 3);
      assert.equal(session.replaceGeneration, 0);
      injection.exec("DROP TRIGGER fail_compact");
      await session.commitBatch(batch);
    } else {
      await session.commitBatch(batch);
    }
    await store.flush();
    const history = await readPersistedSessionHistory(store, id);
    assert.ok(history);
    assert.deepEqual(history.records.map((record) => record.event), session.snapshot().events);
    assert.equal(history.records.length, 6);
    assert.equal(session.replaceGeneration, 1);
    await handle.close();
  }
});

test("同一 preStep 内压缩结算后仍允许再次压缩", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  session.append({ type: "turn/start", data: { turn: 1 } });
  session.append({ type: "user/message", surfaceOp: "append", data: { id: "u", role: "user", turn: 1, requestId: "r", source: { kind: "user" }, content: [{ type: "text", text: "消息" }] } });
  let commits = 0;
  let summaryCalls = 0;
  let surfaceSeq = 1;
  session.bindCommitter({ async commit() { commits++; } });
  const driver = createModelTurnDriver({
    runtime: new LlmRuntime({ mock: { async *generate() { yield { type: "finish", reason: { kind: "stop" } }; } } }),
    config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "",
    preStep: async (context) => {
      for (let index = 0; index < 2; index++) {
        const result = await runCompactionAttempt(context, () => ({ kind: "ready", input: summaryInput, model: summaryModel(() => { summaryCalls++; }) }));
        assert.equal(result.status, "generated");
        const range = { start: surfaceSeq, end: surfaceSeq };
        await context.session.commitBatch((seq) => {
          surfaceSeq = seq + 1;
          return batch(seq, result.attempt, range, `summary-${result.attempt.compactionId}`);
        });
      }
    },
  });
  await driver({ session, turn: 1, step: 1, signal: new AbortController().signal, publishStream: () => {}, reportError: () => {} });
  assert.ok(commits >= 4);
  assert.equal(summaryCalls, 2);
  const events = session.snapshot().events;
  const starts = events.flatMap((event) => event.type === "compaction/start" ? [event.data] : []);
  const ends = events.flatMap((event) => event.type === "compaction/end" ? [event.data] : []);
  assert.equal(starts.length, 2);
  assert.deepEqual(ends, starts.map((start) => ({ ...start, status: "succeeded" })));
});

test("摘要收到未开块增量时以协议错误失败结算", async () => {
  const session = new Session({ sessionId: "bad-summary-stream", createdAt: 1 });
  const model = new LlmRuntime({ mock: { async *generate() {
    yield { type: "text-delta" as const, index: 0, text: "非法摘要" };
    yield { type: "finish" as const, reason: { kind: "stop" as const } };
  } } }).prepare({ provider: "mock", model: "m" });
  const result = await runCompactionAttempt(
    { session, turn: null, signal: new AbortController().signal },
    () => ({ kind: "ready", input: summaryInput, model }),
  );
  assert.equal(result.status, "generation-failed");
  assert.ok(result.status === "generation-failed");
  assert.equal((result.error as { code?: string }).code, "PROTOCOL");
});

test("摘要保留失败终态模式不将非法失败载荷视作有效终态", async () => {
  const session = new Session({ sessionId: "bad-failure-terminal", createdAt: 1 });
  const model = new LlmRuntime({ mock: { async *generate() {
    yield { type: "finish", reason: { kind: "error" } } as unknown as StreamChunk;
  } } }).prepare({ provider: "mock", model: "m" });
  const result = await runCompactionAttempt(
    { session, turn: null, signal: new AbortController().signal },
    () => ({ kind: "ready", input: summaryInput, model }), { preserveFailureTerminal: true },
  );
  assert.equal(result.status, "generation-failed");
  assert.ok(result.status === "generation-failed");
  assert.equal((result.error as { code?: string }).code, "PROTOCOL");
});
