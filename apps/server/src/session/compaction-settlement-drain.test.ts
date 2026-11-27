import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Session } from "@mharness/session/server";
import { commitCompactionSummary } from "../agent/commit-compaction-summary.ts";
import { AgentManager } from "../agent/manager.ts";
import { LlmRuntime } from "../model/runtime.ts";
import { injectCompactionSqliteFault } from "./compaction-settlement-sqlite-fixture.ts";
import { openTestSqlite } from "../test-support/sqlite.ts";

async function cleanAll(cleanup: Array<() => Promise<unknown>>) {
  const errors: unknown[] = [];
  for (const close of cleanup.reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "测试资源清理失败");
}

test("start 已接受且事务回滚，故障解除后统一排空按原 seq 重试落盘", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "compaction-drain-"));
  const cleanup: Array<() => Promise<unknown>> = [() => rm(dir, { recursive: true, force: true })];
  t.after(() => cleanAll(cleanup));
  const path = join(dir, "session.sqlite");
  const sqlite = await openTestSqlite(path);
  const store = sqlite.persistence;
  cleanup.push(() => sqlite.close());
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const handle = await store.create(session.header);
  cleanup.push(() => handle.close());
  await handle.flush();
  handle.bind(session, { onError: () => {} });
  const observerSqlite = await openTestSqlite(path, { readOnly: true });
  cleanup.push(() => observerSqlite.close());
  const reader = await observerSqlite.persistence.open("s", "read");
  assert.ok(reader);
  cleanup.push(() => reader.close());
  for (const [id, text] of [["old", "旧内容".repeat(2000)], ["tail", "尾部"]] as const) {
    session.append({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  }
  await session.flush();
  const before = await reader.read();
  let calls = 0;
  const runtime = new LlmRuntime({ mock: { async *generate() { calls++; yield { type: "finish", reason: { kind: "stop" } }; } } });
  const fault = injectCompactionSqliteFault(t, { path, sessionId: "s", compactionId: "c", kind: "start", firstSeq: 2, mode: "rolled-back" });
  try {
    const result = await commitCompactionSummary(
      { session, signal: new AbortController().signal, turn: null, identity: { compactionId: "c", sourceCommandId: "cmd" } },
      { runtime, businessModel: runtime.prepare({ provider: "mock", model: "m" }), businessTools: [], retainTokens: 0 },
    );
    assert.equal(result.status, "commit-checkpoint-failed");
    assert.equal(result.side, "start");
    assert.equal(session.seq, 3);
    assert.deepEqual(await reader.read(), before);
    assert.equal(calls, 0);
    fault.release();
    await store.flush();
    assert.equal(fault.targetCommits, 2);
    assert.deepEqual(await reader.read(), session.snapshot().events);
  } finally {
    fault.restore();
  }
});

for (const scenario of ["session", "manager"] as const) test(`单轨摘要成功批次事务回滚经 ${scenario} 排空或关闭按序自愈`, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "compaction-drain-agent-"));
  const cleanup: Array<() => Promise<unknown>> = [() => rm(dir, { recursive: true, force: true })];
  t.after(() => cleanAll(cleanup));
  const path = join(dir, "session.sqlite");
  const sqlite = await openTestSqlite(path);
  const store = sqlite.persistence;
  cleanup.push(() => sqlite.close().catch(() => {}));
  const initial = await store.create({ sessionId: "s", createdAt: 1 });
  cleanup.push(() => initial.close().catch(() => {}));
  await initial.flush();
  await initial.close();
  const manager = new AgentManager(store, async () => {});
  cleanup.push(() => manager.close().catch(() => {}));
  const observerSqlite = await openTestSqlite(path, { readOnly: true });
  cleanup.push(() => observerSqlite.close());
  const reader = await observerSqlite.persistence.open("s", "read");
  assert.ok(reader);
  cleanup.push(() => reader.close());
  const agent = await manager.load("s");
  const session = agent.session;
  for (const [id, text] of [["old", "旧内容".repeat(2000)], ["tail", "尾部"]] as const) {
    session.append({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  }
  await session.flush();
  const published: string[] = [];
  session.on("session/event", (event) => published.push(event.type));
  let calls = 0;
  const runtime = new LlmRuntime({ mock: { async *generate() {
    calls++;
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "摘要" } };
    yield { type: "finish", reason: { kind: "stop" } };
  } } });
  const options = { runtime, businessModel: runtime.prepare({ provider: "mock", model: "m" }), businessTools: [], retainTokens: 0 };
  const fault = injectCompactionSqliteFault(t, { path, sessionId: "s", compactionId: "c", kind: "success", firstSeq: 3, mode: "rolled-back" });
  try {
    const result = await agent.runMaintenance((signal) => commitCompactionSummary(
      { session, signal, turn: null, identity: { compactionId: "c", sourceCommandId: "cmd" } },
      options,
    ));
    assert.equal(result.status, "commit-checkpoint-failed");
    assert.equal(result.side, "success");
    assert.equal(calls, 1);
    assert.equal(session.seq, 6);
    assert.deepEqual(published, ["compaction/start", "compaction/summary", "user/message", "compaction/end"]);
    assert.equal((await reader.read()).length, 3);
    fault.release();
    if (scenario === "session") {
      session.append({ type: "user/message", surfaceOp: "append", data: { id: "next", role: "user", source: { kind: "user" }, turn: 1, requestId: "next", content: [{ type: "text", text: "后续事件" }] } });
      await session.flush();
      assert.equal(session.seq, 7);
      assert.equal(session.replaceGeneration, 1);
      assert.deepEqual(await reader.read(), session.snapshot().events);
    } else {
      await manager.close();
      assert.equal(session.seq, 6);
      assert.equal(manager.get("s"), undefined);
      const write = await store.open("s", "write");
      assert.ok(write);
      assert.equal((await write.read()).filter((event) => event.type === "compaction/end").length, 1);
      await write.close();
    }
    assert.equal(fault.targetCommits, 2);
  } finally {
    fault.restore();
  }
});
