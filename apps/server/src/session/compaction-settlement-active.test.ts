import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AgentManager } from "../agent/manager.ts";
import { LlmRuntime } from "../model/runtime.ts";
import { createModelTurnDriver } from "../agent/model-turn.ts";
import { CompactionCheckpointError } from "../agent/compaction-lifecycle.ts";
import { openTestSqlite } from "../test-support/sqlite.ts";

test("成功批次确认回滚后保留已接受终态不补写第二个 end，底层恢复后按原 seq 自愈落盘", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "active-settlement-"));
  const path = join(dir, "session.sqlite");
  const sqlite = await openTestSqlite(path);
  const store = sqlite.persistence;
  const initial = await store.create({ sessionId: "s", createdAt: 1 }); await initial.flush(); await initial.close();
  const manager = new AgentManager(store, async () => {});
  const agent = await manager.load("s"); const session = agent.session;
  session.append({ type: "command/run", data: { commandId: "cmd", name: "compact", source: { kind: "user" } } });
  for (const [id, text] of [["old", "旧内容".repeat(2000)], ["tail", "尾部"]] as const) session.append({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  await session.flush();
  const before = session.deriveSurfaceNodes();
  const runtime = new LlmRuntime({ mock: { async *generate() { yield { type: "block-start", index: 0, blockType: "text" }; yield { type: "block-end", index: 0, block: { type: "text", text: "摘要" } }; yield { type: "finish", reason: { kind: "stop" } }; } } });
  const failure = new Error("模拟提交失败");
  const exec = DatabaseSync.prototype.exec; const prepare = DatabaseSync.prototype.prepare;
  let hits = 0;
  const mock = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && this.isTransaction && hits === 0) {
      const rows = prepare.call(this, "SELECT event_json FROM mh_events WHERE session_id=? AND seq>=? ORDER BY seq").all("s", 4);
      if (rows.length === 3 && rows.some(row => String(row.event_json).includes('"compaction/summary"'))) { hits++; throw failure; }
    }
    return exec.call(this, sql);
  });
  try {
    await assert.rejects(
      agent.runMaintenance(async signal => {
        await agent.settleCompaction(
          { session, signal, turn: null, identity: { compactionId: "c", sourceCommandId: "cmd" } },
          { runtime, businessModel: runtime.prepare({ provider: "mock", model: "m" }), businessTools: [], retainTokens: 0 },
        );
      }),
      (error: unknown) => error instanceof CompactionCheckpointError && error.cause === failure,
    );
    assert.equal(hits, 1);
    assert.notDeepEqual(session.deriveSurfaceNodes(), before);
    const readStore = await openTestSqlite(path, { readOnly: true });
    const reader = await readStore.persistence.open("s", "read"); assert.ok(reader);
    try {
      assert.equal((await reader.read()).filter(e => e.type === "compaction/end").length, 0);
    } finally { await reader.close(); await readStore.close(); }
    const accepted = session.snapshot().events.at(-1);
    assert.ok(accepted?.type === "compaction/end" && accepted.data.status === "succeeded");
    assert.equal(session.snapshot().events.filter(e => e.type === "compaction/end").length, 1);
    await session.flush();
    const persisted = await store.open("s", "read");
    assert.ok(persisted);
    try {
      const events = await persisted.read();
      assert.deepEqual(events.filter(e => e.type === "compaction/end"), [accepted]);
      assert.deepEqual(events, session.snapshot().events);
    } finally { await persisted.close(); }
    assert.equal(hits, 1);
  } finally { mock.mock.restore(); await manager.close(); await sqlite.close(); await rm(dir, { recursive: true, force: true }); }
});

test("真实 Turn 中摘要检查点回滚阻止业务模型调用，恢复后队首与 turn/end 按原 seq 落盘", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "active-storage-fault-"));
  const path = join(dir, "session.sqlite");
  const sqlite = await openTestSqlite(path);
  const store = sqlite.persistence;
  const initial = await store.create({ sessionId: "s", createdAt: 1 });
  await initial.flush();
  await initial.close();
  let businessCalls = 0;
  const summary = new LlmRuntime({ mock: { async *generate() {
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "摘要" } };
    yield { type: "finish", reason: { kind: "stop" } };
  } } });
  const business = new LlmRuntime({ mock: { async *generate() {
    businessCalls++;
    yield { type: "finish", reason: { kind: "stop" } };
  } } });
  const driver = createModelTurnDriver({
    runtime: business,
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "",
    preStep: async context => {
      const agent = manager.get("s");
      assert.ok(agent);
      await agent.settleCompaction(context, {
        runtime: summary, businessModel: summary.prepare({ provider: "mock", model: "m" }),
        businessTools: [], retainTokens: 0,
      });
    },
  });
  const manager = new AgentManager(store, driver);
  const exec = DatabaseSync.prototype.exec; const prepare = DatabaseSync.prototype.prepare;
  let hits = 0;
  const mock = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && this.isTransaction && hits === 0) {
      const rows = prepare.call(this, "SELECT event_json FROM mh_events WHERE session_id=?").all("s");
      if (rows.some(row => String(row.event_json).includes('"compaction/summary"'))) { hits++; throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }); }
    }
    return exec.call(this, sql);
  });
  try {
    const agent = await manager.load("s");
    agent.session.append({ type: "user/message", surfaceOp: "append", data: { id: "old", role: "user", source: { kind: "user" }, turn: 77, requestId: "old", content: [{ type: "text", text: "旧内容".repeat(2000) }] } });
    await agent.session.flush();
    agent.prompt({ requestId: "r", content: [{ type: "text", text: "尾部" }] });
    await agent.waitForIdle();
    assert.equal(hits, 1);
    assert.equal(businessCalls, 0);
    const events = agent.session.snapshot().events;
    assert.equal(events.filter(e => e.type === "turn/end").length, 1);
    assert.equal(events.filter(e => e.type === "compaction/end").length, 1);
    await agent.session.flush();
    const persisted = await store.open("s", "read"); assert.ok(persisted);
    try {
      assert.deepEqual(await persisted.read(), events);
    } finally { await persisted.close(); }
  } finally {
    mock.mock.restore(); await manager.close(); await sqlite.close(); await rm(dir, { recursive: true, force: true });
  }
});
