import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentManager } from "../agent/manager.ts";
import { LlmRuntime } from "../model/runtime.ts";
import { CompactionCheckpointError } from "../agent/compaction-lifecycle.ts";
import { injectCompactionSqliteFault } from "./compaction-settlement-sqlite-fixture.ts";
import { openTestSqlite } from "../test-support/sqlite.ts";

test("start 事务回滚时追加失败闭合 end 且不调用模型，恢复后按原 seq 自愈落盘", { timeout: 8000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "compaction-start-recovery-"));
  const path = join(dir, "session.sqlite");
  const sqlite = await openTestSqlite(path);
  const store = sqlite.persistence;
  const initial = await store.create({ sessionId: "s", createdAt: 1 });
  await initial.flush(); await initial.close();
  const manager = new AgentManager(store, async () => {});
  const observerSqlite = await openTestSqlite(path, { readOnly: true });
  const reader = await observerSqlite.persistence.open("s", "read"); assert.ok(reader);
  const agent = await manager.load("s");
  const session = agent.session;
  session.append({ type: "command/run", data: { commandId: "cmd", name: "compact", source: { kind: "user" } } });
  for (const [id, text] of [["old", "旧内容".repeat(2000)], ["tail", "尾部"]] as const) {
    session.append({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  }
  await session.flush();
  const before = session.snapshot();
  const published: string[] = [];
  session.on("session/event", event => published.push(event.type));
  let calls = 0;
  const runtime = new LlmRuntime({ mock: { async *generate() { calls++; yield { type: "finish", reason: { kind: "stop" } }; } } });
  const fault = injectCompactionSqliteFault(t, { path, sessionId: "s", compactionId: "c", kind: "start", firstSeq: 3, mode: "rolled-back" });
  try {
    await assert.rejects(
      agent.runMaintenance(signal => agent.settleCompaction(
        { session, signal, turn: null, identity: { compactionId: "c", sourceCommandId: "cmd" } },
        { runtime, businessModel: runtime.prepare({ provider: "mock", model: "m" }), businessTools: [], retainTokens: 0 },
      )),
      (error: unknown) => error instanceof CompactionCheckpointError && error.cause === fault.failure,
    );
    const durable = await reader.read();
    assert.equal(durable.filter(event => event.type === "compaction/start").length, 0);
    assert.deepEqual(session.snapshot().events.slice(0, before.events.length), before.events);
    assert.deepEqual(session.snapshot().events.slice(before.events.length).map(e => e.type), ["compaction/start", "compaction/end"]);
    assert.deepEqual(published, ["compaction/start", "compaction/end"]);
    assert.equal(calls, 0);
    fault.release();
    await session.flush();
    const events = await reader.read();
    assert.deepEqual(events, session.snapshot().events);
    const starts = events.filter(event => event.type === "compaction/start");
    const ends = events.filter(event => event.type === "compaction/end");
    assert.equal(starts.length, 1);
    assert.equal(ends.length, 1);
    assert.equal(ends[0]?.data.status, "failed");
    assert.ok(starts[0]!.seq < ends[0]!.seq);
    assert.equal(events.filter(event => event.type === "compaction/summary").length, 0);
    assert.equal(fault.targetCommits, 2);
    assert.equal(calls, 0);
  } finally {
    fault.restore(); await reader.close(); await observerSqlite.close(); await manager.close(); await sqlite.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("取消终态回滚后保留已发布终态，底层恢复后按原 seq 自愈落盘", { timeout: 8000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "compaction-cancel-recovery-"));
  const path = join(dir, "session.sqlite");
  const sqlite = await openTestSqlite(path);
  const store = sqlite.persistence;
  const initial = await store.create({ sessionId: "s", createdAt: 1 }); await initial.flush(); await initial.close();
  const manager = new AgentManager(store, async () => {});
  const observerSqlite = await openTestSqlite(path, { readOnly: true });
  const reader = await observerSqlite.persistence.open("s", "read"); assert.ok(reader);
  const agent = await manager.load("s"); const session = agent.session;
  session.append({ type: "command/run", data: { commandId: "cmd", name: "compact", source: { kind: "user" } } });
  for (const [id, text] of [["old", "旧内容".repeat(2000)], ["tail", "尾部"]] as const) {
    session.append({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  }
  await session.flush();
  let calls = 0;
  const runtime = new LlmRuntime({ mock: { async *generate() { calls++; yield { type: "finish", reason: { kind: "stop" } }; } } });
  const published: string[] = [];
  session.on("session/event", event => published.push(event.type));
  const fault = injectCompactionSqliteFault(t, { path, sessionId: "s", compactionId: "c", kind: "end", firstSeq: 4, mode: "rolled-back" });
  try {
    await assert.rejects(
      agent.runMaintenance(signal => {
        session.on("session/event", event => { if (event.type === "compaction/start") agent.cancel(); });
        return agent.settleCompaction(
          { session, signal, turn: null, identity: { compactionId: "c", sourceCommandId: "cmd" } },
          { runtime, businessModel: runtime.prepare({ provider: "mock", model: "m" }), businessTools: [], retainTokens: 0 },
        );
      }),
      (error: unknown) => error instanceof CompactionCheckpointError && error.cause === fault.failure,
    );
    assert.equal((await reader.read()).filter(event => event.type === "compaction/end").length, 0);
    const accepted = session.snapshot().events.at(-1);
    assert.ok(accepted?.type === "compaction/end" && accepted.data.status === "cancelled");
    fault.release();
    await session.flush();
    const events = await reader.read();
    const ends = events.filter(event => event.type === "compaction/end");
    assert.equal(ends.length, 1); assert.equal(ends[0]?.data.status, "cancelled");
    assert.deepEqual(ends, [accepted]);
    assert.equal(events.filter(event => event.type === "compaction/summary").length, 0);
    assert.equal(published.filter(type => type === "compaction/end").length, 1);
    assert.equal(fault.targetCommits, 2); assert.equal(calls, 0);
  } finally {
    fault.restore(); await reader.close(); await observerSqlite.close(); await manager.close(); await sqlite.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("失败终态回滚后按原 seq 自愈落盘，重启加载补写 command/done 且不重复追加 compaction/end", { timeout: 8000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "compaction-recovery-"));
  const path = join(dir, "session.sqlite");
  const sqlite = await openTestSqlite(path);
  const store = sqlite.persistence;
  const initial = await store.create({ sessionId: "s", createdAt: 1 });
  await initial.flush(); await initial.close();
  const manager = new AgentManager(store, async () => {});
  const observerSqlite = await openTestSqlite(path, { readOnly: true });
  const reader = await observerSqlite.persistence.open("s", "read"); assert.ok(reader);
  const agent = await manager.load("s");
  const session = agent.session;
  session.append({ type: "command/run", data: { commandId: "cmd", name: "compact", source: { kind: "user" } } });
  for (const [id, text] of [["old", "旧内容".repeat(2000)], ["tail", "尾部"]] as const) {
    session.append({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  }
  await session.flush();
  let calls = 0;
  const runtime = new LlmRuntime({ mock: { async *generate() { calls++; throw new Error("模型失败"); } } });
  const fault = injectCompactionSqliteFault(t, { path, sessionId: "s", compactionId: "c", kind: "end", firstSeq: 4, mode: "rolled-back" });
  try {
    await assert.rejects(
      agent.runMaintenance((signal) => agent.settleCompaction(
        { session, signal, turn: null, identity: { compactionId: "c", sourceCommandId: "cmd" } },
        { runtime, businessModel: runtime.prepare({ provider: "mock", model: "m" }), businessTools: [], retainTokens: 0 },
      )),
      (error: unknown) => error instanceof CompactionCheckpointError && error.cause === fault.failure,
    );
    const accepted = session.snapshot().events.at(-1);
    assert.ok(accepted?.type === "compaction/end" && accepted.data.status === "failed");
    fault.release();
    await session.flush();
    assert.equal(fault.targetCommits, 2);
    assert.equal(calls, 1);
    await manager.close();
    const reopened = new AgentManager(store, async () => {});
    try {
      await reopened.load("s");
      const events = await reader.read();
      const ends = events.filter(e => e.type === "compaction/end");
      assert.equal(ends.length, 1);
      assert.deepEqual(ends, [accepted]);
      assert.equal(events.filter(e => e.type === "command/done" && e.data.kind === "error").length, 1);
    } finally { await reopened.close(); }
  } finally {
    fault.restore(); await reader.close(); await observerSqlite.close(); await manager.close(); await sqlite.close();
    await rm(dir, { recursive: true, force: true });
  }
});
