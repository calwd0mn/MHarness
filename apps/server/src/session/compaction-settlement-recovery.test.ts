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

test("start 事务回滚时不补写 compaction/end、内存零污染且不调用模型，恢复后同 ID 可重试", { timeout: 8000 }, async (t) => {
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
  await session.commit({ type: "command/run", data: { commandId: "cmd", name: "compact", source: { kind: "user" } } });
  for (const [id, text] of [["old", "旧内容".repeat(2000)], ["tail", "尾部"]] as const) {
    await session.commit({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  }
  const before = session.snapshot();
  const published: string[] = [];
  session.on("session/event", event => published.push(event.type));
  let calls = 0;
  const runtime = new LlmRuntime({ mock: { async *generate() {
    calls++;
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "摘要" } };
    yield { type: "finish", reason: { kind: "stop" } };
  } } });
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
    assert.deepEqual(durable, before.events);
    assert.deepEqual(session.snapshot().events, before.events);
    assert.deepEqual(published, []);
    assert.equal(calls, 0);
    fault.release();
    const retry = await agent.runMaintenance(signal => agent.settleCompaction(
      { session, signal, turn: null, identity: { compactionId: "c", sourceCommandId: "cmd" } },
      { runtime, businessModel: runtime.prepare({ provider: "mock", model: "m" }), businessTools: [], retainTokens: 0 },
    ));
    assert.equal(retry.status, "settled");
    assert.equal(retry.outcome, "succeeded");
    assert.equal(calls, 1);
    assert.deepEqual(await reader.read(), session.snapshot().events);
  } finally {
    fault.restore(); await reader.close(); await observerSqlite.close(); await manager.close(); await sqlite.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("取消终态回滚时不向内存伪造 compaction/end，重启加载恢复闭合为 interrupted", { timeout: 8000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "compaction-cancel-recovery-"));
  const path = join(dir, "session.sqlite");
  const sqlite = await openTestSqlite(path);
  const store = sqlite.persistence;
  const initial = await store.create({ sessionId: "s", createdAt: 1 }); await initial.flush(); await initial.close();
  const manager = new AgentManager(store, async () => {});
  const observerSqlite = await openTestSqlite(path, { readOnly: true });
  const reader = await observerSqlite.persistence.open("s", "read"); assert.ok(reader);
  const agent = await manager.load("s"); const session = agent.session;
  await session.commit({ type: "command/run", data: { commandId: "cmd", name: "compact", source: { kind: "user" } } });
  for (const [id, text] of [["old", "旧内容".repeat(2000)], ["tail", "尾部"]] as const) {
    await session.commit({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  }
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
    assert.equal(session.snapshot().events.filter(event => event.type === "compaction/end").length, 0);
    assert.equal(published.filter(type => type === "compaction/end").length, 0);
    assert.equal(calls, 0);
    fault.release();
    await manager.close();
    const reopened = new AgentManager(store, async () => {});
    try {
      await reopened.load("s");
      const events = await reader.read();
      const ends = events.filter(event => event.type === "compaction/end");
      assert.equal(ends.length, 1);
      assert.equal(ends[0]?.data.status, "interrupted");
      assert.equal(events.filter(event => event.type === "command/done" && event.data.kind === "error").length, 1);
    } finally { await reopened.close(); }
  } finally {
    fault.restore(); await reader.close(); await observerSqlite.close(); await manager.close(); await sqlite.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("失败终态回滚时不向内存伪造 compaction/end，重启加载补写中断终态与 command/done", { timeout: 8000 }, async (t) => {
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
  await session.commit({ type: "command/run", data: { commandId: "cmd", name: "compact", source: { kind: "user" } } });
  for (const [id, text] of [["old", "旧内容".repeat(2000)], ["tail", "尾部"]] as const) {
    await session.commit({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  }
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
    assert.equal(session.snapshot().events.filter(e => e.type === "compaction/end").length, 0);
    assert.equal(calls, 1);
    fault.release();
    await manager.close();
    const reopened = new AgentManager(store, async () => {});
    try {
      await reopened.load("s");
      const events = await reader.read();
      const ends = events.filter(e => e.type === "compaction/end");
      assert.equal(ends.length, 1);
      assert.equal(ends[0]?.data.status, "interrupted");
      assert.equal(events.filter(e => e.type === "command/done" && e.data.kind === "error").length, 1);
    } finally { await reopened.close(); }
  } finally {
    fault.restore(); await reader.close(); await observerSqlite.close(); await manager.close(); await sqlite.close();
    await rm(dir, { recursive: true, force: true });
  }
});
