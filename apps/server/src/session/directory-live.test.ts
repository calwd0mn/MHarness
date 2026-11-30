import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentManager } from "../agent/manager.ts";
import { createModelTurnDriver } from "../agent/model-turn.ts";
import { LlmRuntime } from "../model/runtime.ts";
import { openTestSqlite } from "../test-support/sqlite.ts";
import { SessionDirectory } from "./directory.ts";

test("真实 Agent 在首次 Turn 和收尾时同步更新目录", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-live-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  let finish!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const manager = new AgentManager(storage, async () => { entered(); await gate; }, { projectionStore: db.projectionStore });
  t.after(async () => { finish(); await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  const writer = await storage.create({ sessionId: "live", createdAt: 1 });
  await writer.flush();
  await writer.close();
  await db.projectionStore.put({ sessionId: "live", eventCount: 0, inheritedEventCount: 0, metadata: { blank: true, lastPromptAt: null } });
  const directory = await SessionDirectory.restore(storage, db.projectionStore);
  const notices: unknown[] = [];
  directory.onObservation(notice => notices.push(notice));
  manager.onLoaded(agent => directory.observeAgent(agent));
  const agent = await manager.load("live");
  await agent.prompt({ requestId: "r1", content: [{ type: "text", text: "hello" }] });
  await reached;
  const events = agent.session.snapshot().events;
  const enqueuedAt = events[0]!.time;
  const recordedAt = events.find((event) => event.type === "user/message")!.time;
  const expectedPrefix = [
    { type: "api-session/updated", sessionId: "live", blank: false, seq: 0, revision: 1 },
    { type: "api-session/activity", sessionId: "live", updatedAt: enqueuedAt, revision: 2 },
    ...(recordedAt > enqueuedAt ? [{ type: "api-session/activity", sessionId: "live", updatedAt: recordedAt, revision: 3 }] : []),
    { type: "api-session/status", sessionId: "live", running: true, revision: recordedAt > enqueuedAt ? 4 : 3 },
  ];
  assert.deepEqual(notices.slice(0, expectedPrefix.length), expectedPrefix);
  assert.equal((await storage.stat("live"))?.eventCount, 4);
  assert.equal(directory.snapshot().sessions[0]?.blank, false);
  const before = directory.snapshot().revision;
  finish();
  await agent.waitForIdle();
  assert.deepEqual(notices.at(-1), { type: "api-session/status", sessionId: "live", running: false, revision: before + 1 });
});

test("批次逐条发布首次 Turn 与真实用户活动并忽略不推进时间的事件", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-batch-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  const manager = new AgentManager(storage, async () => {}, { projectionStore: db.projectionStore });
  t.after(async () => { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  const writer = await storage.create({ sessionId: "batch", createdAt: 100 });
  await writer.flush(); await writer.close();
  await db.projectionStore.put({ sessionId: "batch", eventCount: 0, inheritedEventCount: 0, metadata: { blank: true, lastPromptAt: null } });
  const directory = await SessionDirectory.restore(storage, db.projectionStore);
  manager.onLoaded(agent => directory.observeAgent(agent));
  const agent = await manager.load("batch");
  const observed: { notice: unknown; updatedAt: number | undefined }[] = [];
  directory.onObservation(notice => observed.push({ notice, updatedAt: directory.snapshot().sessions[0]?.updatedAt }));
  await agent.session.commitBatch(() => [
    { type: "turn/start", time: 110, data: { turn: 1 } },
    { type: "user/message", time: 120, surfaceOp: "append", data: { turn: 1, requestId: "a", id: "a", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "a" }] } },
    { type: "user/message", time: 119, surfaceOp: "append", data: { turn: 1, requestId: "b", id: "b", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "b" }] } },
    { type: "user/message", time: 120, surfaceOp: "append", data: { turn: 1, requestId: "c", id: "c", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "c" }] } },
    { type: "turn/start", time: 130, data: { turn: 2 } },
  ]);
  assert.deepEqual(observed, [
    { notice: { type: "api-session/updated", sessionId: "batch", blank: false, seq: 0, revision: 1 }, updatedAt: 100 },
    { notice: { type: "api-session/activity", sessionId: "batch", updatedAt: 120, revision: 2 }, updatedAt: 120 },
  ]);
  assert.equal((await directory.query(storage, db.projectionStore, id => manager.get(id))).revision, 2);
});

test("首次自有入队立即公布可见性与活动时间，移除末项不退回空会话", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-inbox-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  const manager = new AgentManager(storage, async () => {}, { projectionStore: db.projectionStore });
  t.after(async () => { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  const writer = await storage.create({ sessionId: "inbox", createdAt: 100 });
  await writer.flush();
  await writer.close();
  await db.projectionStore.put({ sessionId: "inbox", eventCount: 0, inheritedEventCount: 0, metadata: { blank: true, lastPromptAt: null } });
  const directory = await SessionDirectory.restore(storage, db.projectionStore);
  const notices: unknown[] = [];
  directory.onObservation((notice) => notices.push(notice));
  manager.onLoaded((agent) => directory.observeAgent(agent));
  const agent = await manager.load("inbox");
  const item = { id: "item", requestId: "input", content: [{ type: "text" as const, text: "排队消息" }] };

  await agent.session.commit({ type: "agent/inbox/spliced", time: 120, data: { kind: "enqueue", item } });
  await agent.session.commit({ type: "agent/inbox/spliced", time: 130, data: { kind: "remove", operationId: "remove", itemId: item.id } });

  assert.deepEqual(notices, [
    { type: "api-session/updated", sessionId: "inbox", blank: false, seq: 0, revision: 1 },
    { type: "api-session/activity", sessionId: "inbox", updatedAt: 120, revision: 2 },
  ]);
  assert.deepEqual((await directory.query(storage, db.projectionStore, (id) => manager.get(id))).sessions[0], {
    sessionId: "inbox", createdAt: 100, updatedAt: 120, blank: false, running: false,
  });
});

test("公开错误先于退出运行，维护和停止保持目录状态准确", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-error-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  let finish!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const manager = new AgentManager(storage, async context => { context.publish({ type: "agent/error", turn: context.turn, message: "公开错误" }); entered(); await gate; });
  t.after(async () => { finish(); await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  const writer = await storage.create({ sessionId: "error", createdAt: 1 });
  await writer.flush(); await writer.close();
  const directory = await SessionDirectory.restore(storage, db.projectionStore);
  manager.onLoaded(agent => directory.observeAgent(agent));
  const agent = await manager.load("error");
  const notices: unknown[] = [];
  directory.onObservation(notice => notices.push(notice));
  await agent.runMaintenance(async () => {});
  assert.equal(directory.snapshot().revision, 0);
  await agent.prompt({ requestId: "r", content: [{ type: "text", text: "hello" }] });
  await reached;
  const before = directory.snapshot().revision;
  assert.deepEqual(notices.at(-1), { type: "api-session/error", sessionId: "error", message: "公开错误" });
  assert.equal(directory.snapshot().sessions[0]?.running, true);
  const stopping = manager.close();
  finish(); await stopping;
  assert.deepEqual(notices.at(-1), { type: "api-session/status", sessionId: "error", running: false, revision: before + 1 });
});

test("运行状态监听器同步停止时等待驱动退出", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-reentrant-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  let finish!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  let signal: AbortSignal | undefined;
  const manager = new AgentManager(storage, async context => { signal = context.signal; entered(); await gate; });
  t.after(async () => { finish(); await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  const writer = await storage.create({ sessionId: "stop", createdAt: 1 });
  await writer.flush(); await writer.close();
  const agent = await manager.load("stop");
  let stopped = false;
  let stopping: Promise<void> | undefined;
  agent.onStateChange(state => { if (state === "running") stopping = agent.stop().then(() => { stopped = true; }); });
  await agent.prompt({ requestId: "r", content: [{ type: "text", text: "hello" }] });
  await reached;
  assert.equal(signal?.aborted, true);
  assert.equal(stopped, false);
  finish(); await stopping;
  assert.equal(stopped, true);
});

test("目录状态通知重入提交时仍保持监听器版本顺序", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-order-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  const manager = new AgentManager(storage, async () => {});
  t.after(async () => { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  for (const sessionId of ["a", "b"]) { const writer = await storage.create({ sessionId, createdAt: 1 }); await writer.flush(); await writer.close(); }
  const directory = await SessionDirectory.restore(storage, db.projectionStore);
  const a = await manager.load("a");
  const b = await manager.load("b");
  let reentrant: ReturnType<typeof a.prompt> | undefined;
  a.onStateChange(state => {
    if (state === "idle" && !reentrant) {
      reentrant = a.prompt({ requestId: "again", content: [{ type: "text", text: "x" }] });
    }
  });
  directory.observeAgent(a); directory.observeAgent(b);
  let triggered = false;
  directory.onObservation(frame => { if (!triggered && frame.type === "api-session/status" && frame.sessionId === "a" && frame.running) { triggered = true; void b.prompt({ requestId: "b", content: [{ type: "text", text: "b" }] }); } });
  const revisions: number[] = [];
  directory.onObservation(frame => { if ("revision" in frame) revisions.push(frame.revision); });
  await a.prompt({ requestId: "a", content: [{ type: "text", text: "a" }] });
  await Promise.all([a.waitForIdle(), b.waitForIdle()]);
  assert.deepEqual(await reentrant, { accepted: true });
  await a.waitForIdle();
  assert.deepEqual(revisions, [...revisions].sort((x, y) => x - y));
});

test("失败终态和驱动拒绝只发送目录错误，不改变聊天错误通知", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-failure-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  const manager = new AgentManager(storage, async context => {
    if (context.session.header.sessionId === "reject") throw new Error("secret");
    await context.session.commit({ type: "turn/end", data: { turn: context.turn, reason: { kind: "error", error: { code: "UNKNOWN", message: "secret" } } } });
  });
  t.after(async () => { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  for (const sessionId of ["end", "reject"]) { const writer = await storage.create({ sessionId, createdAt: 1 }); await writer.flush(); await writer.close(); }
  const directory = await SessionDirectory.restore(storage, db.projectionStore);
  manager.onLoaded(agent => directory.observeAgent(agent));
  const notices: { type: string; sessionId?: string; message?: string }[] = [];
  directory.onObservation(frame => notices.push(frame));
  for (const sessionId of ["end", "reject"]) {
    const agent = await manager.load(sessionId);
    const chat: string[] = [];
    agent.onObservation(frame => { if (frame.type === "agent/error") chat.push(frame.message); });
    await agent.prompt({ requestId: "r", content: [{ type: "text", text: "x" }] });
    await agent.waitForIdle();
    assert.deepEqual(chat, []);
    const errors = notices.filter(frame => frame.type === "api-session/error" && frame.sessionId === sessionId);
    assert.deepEqual(errors, [{ type: "api-session/error", sessionId, message: "本轮执行失败" }]);
    assert.equal(notices.at(-1)?.type, "api-session/status");
  }
});

test("清单读取期间通知后 Agent 释放则重读清单", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-query-release-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  const manager = new AgentManager(storage, async context => { await context.session.commit({ type: "turn/end", data: { turn: context.turn, reason: { kind: "completed" } } }); }, { projectionStore: db.projectionStore });
  t.after(async () => { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  const writer = await storage.create({ sessionId: "query", createdAt: 1 }); await writer.flush(); await writer.close();
  const directory = await SessionDirectory.restore(storage, db.projectionStore);
  manager.onLoaded(agent => directory.observeAgent(agent));
  const agent = await manager.load("query");
  let release!: () => void; let captured!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { captured = resolve; });
  let calls = 0; let online = true;
  const query = directory.query(
    { list: async () => { calls++; const records = await storage.list(); if (calls === 1) { captured(); await gate; } return records; } },
    db.projectionStore,
    id => online ? manager.get(id) : undefined,
  );
  await reached;
  await agent.prompt({ requestId: "r", content: [{ type: "text", text: "x" }] });
  await agent.waitForIdle(); await manager.close(); online = false; release();
  const snapshot = await query;
  assert.equal(calls, 2);
  assert.equal(snapshot.sessions[0]?.blank, false);
  assert.equal(snapshot.revision, directory.snapshot().revision);
});

test("真实模型流缺少 finish 只产生一次目录错误，成功不产生错误", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-model-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  const runtime = new LlmRuntime({ mock: { async *generate(request) {
    if (request.route.model === "success") {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: "ok" };
      yield { type: "block-end", index: 0, block: { type: "text", text: "ok" } };
      yield { type: "finish", reason: { kind: "stop" } };
    }
  } } });
  let model = "missing";
  const manager = new AgentManager(storage, createModelTurnDriver({ runtime, config: () => ({ provider: "mock", model }), systemPrompt: () => "" }));
  t.after(async () => { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  const writer = await storage.create({ sessionId: "model", createdAt: 1 }); await writer.flush(); await writer.close();
  const directory = await SessionDirectory.restore(storage, db.projectionStore);
  manager.onLoaded(agent => directory.observeAgent(agent));
  const agent = await manager.load("model");
  const notices: string[] = [];
  const chat: string[] = [];
  directory.onObservation(frame => { if (frame.type === "api-session/error") notices.push(frame.message); });
  agent.onObservation(frame => { if (frame.type === "agent/error") chat.push(frame.message); });
  await agent.prompt({ requestId: "missing", content: [{ type: "text", text: "x" }] });
  await agent.waitForIdle();
  assert.deepEqual(notices, ["本轮执行失败"]);
  assert.deepEqual(chat, []);
  model = "success";
  await agent.prompt({ requestId: "success", content: [{ type: "text", text: "x" }] });
  await agent.waitForIdle();
  assert.deepEqual(notices, ["本轮执行失败"]);
});

test("取消驱动不产生目录错误", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-cancel-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  let entered!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const manager = new AgentManager(storage, async context => {
    await new Promise<void>(resolve => {
      context.signal.addEventListener("abort", () => resolve(), { once: true });
      entered();
    });
    throw new DOMException("cancelled", "AbortError");
  });
  t.after(async () => { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  const writer = await storage.create({ sessionId: "cancel", createdAt: 1 }); await writer.flush(); await writer.close();
  const directory = await SessionDirectory.restore(storage, db.projectionStore);
  manager.onLoaded(agent => directory.observeAgent(agent));
  const agent = await manager.load("cancel");
  const errors: unknown[] = [];
  directory.onObservation(frame => { if (frame.type === "api-session/error") errors.push(frame); });
  await agent.prompt({ requestId: "r", content: [{ type: "text", text: "x" }] });
  await reached;
  agent.cancel(); await agent.waitForIdle();
  assert.deepEqual(errors, []);
});

test("第二次清单读取期间再次离线变化时有界合并", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-query-twice-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  const manager = new AgentManager(storage, async context => { await context.session.commit({ type: "turn/end", data: { turn: context.turn, reason: { kind: "completed" } } }); });
  t.after(async () => { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  for (const sessionId of ["first", "second"]) { const writer = await storage.create({ sessionId, createdAt: 1 }); await writer.flush(); await writer.close(); }
  const directory = await SessionDirectory.restore(storage, db.projectionStore);
  manager.onLoaded(agent => directory.observeAgent(agent));
  const first = await manager.load("first"); const second = await manager.load("second");
  let releaseFirst!: () => void; let releaseSecond!: () => void;
  let enteredFirst!: () => void; let enteredSecond!: () => void;
  const gates = [new Promise<void>(resolve => { releaseFirst = resolve; }), new Promise<void>(resolve => { releaseSecond = resolve; })];
  const reached = [new Promise<void>(resolve => { enteredFirst = resolve; }), new Promise<void>(resolve => { enteredSecond = resolve; })];
  const online = new Set(["first", "second"]); let calls = 0;
  const query = directory.query(
    { list: async () => {
      const index = calls++; const records = await storage.list();
      if (index === 0) enteredFirst(); else if (index === 1) enteredSecond();
      if (index < gates.length) await gates[index];
      return records;
    } },
    db.projectionStore,
    id => online.has(id) ? manager.get(id) : undefined,
  );
  await reached[0];
  await first.prompt({ requestId: "a", content: [{ type: "text", text: "a" }] }); await first.waitForIdle(); await first.stop(); online.delete("first"); releaseFirst();
  await reached[1];
  await second.prompt({ requestId: "b", content: [{ type: "text", text: "b" }] }); await second.waitForIdle(); await second.stop(); online.delete("second"); releaseSecond();
  const result = await query;
  assert.equal(calls, 2);
  assert.equal(result.revision, directory.snapshot().revision);
  assert.deepEqual(result.sessions.map(item => item.blank), [false, false]);
});

test("重读检查点落后时保留首读期间已观察活动", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-v2-stale-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  // 不给 AgentManager 注入 projectionStore，使检查点保持在 eventCount=0 的落后状态。
  const manager = new AgentManager(storage, async () => {});
  t.after(async () => { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  const writer = await storage.create({ sessionId: "stale", createdAt: 1 }); await writer.flush(); await writer.close();
  await db.projectionStore.put({ sessionId: "stale", eventCount: 0, inheritedEventCount: 0, metadata: { blank: true, lastPromptAt: null } });
  const initial = (await storage.list())[0];
  assert.equal(initial?.eventCount, 0); assert.equal((await db.projectionStore.get("stale"))?.metadata.blank, true);
  const directory = await SessionDirectory.restore(storage, db.projectionStore); manager.onLoaded(agent => directory.observeAgent(agent));
  const agent = await manager.load("stale");
  let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); const reached = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0; let online = true; const notices: unknown[] = [];
  directory.onObservation(frame => notices.push(frame));
  const query = directory.query(
    { list: async () => { const result = await storage.list(); if (++calls === 1) { entered(); await gate; } return result; } },
    db.projectionStore,
    id => online ? manager.get(id) : undefined,
  );
  await reached;
  await agent.prompt({ requestId: "r", content: [{ type: "text", text: "x" }] }); await agent.waitForIdle();
  await agent.stop(); online = false;
  const record = (await storage.list())[0]; assert.equal(record?.eventCount, 4); assert.equal((await db.projectionStore.get("stale"))?.eventCount, 0);
  const notificationsBeforeRead = notices.length;
  release(); const result = await query;
  assert.equal(calls, 2); assert.equal(notices.length, notificationsBeforeRead);
  assert.equal(result.sessions[0]?.blank, false); assert.ok((result.sessions[0]?.updatedAt ?? 0) > 1);
  assert.equal(result.revision, directory.snapshot().revision);
});

test("仅被 GET 发现的分支在第二次读取期间变化并离线", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-v2-fork-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  const manager = new AgentManager(storage, async () => {}, { projectionStore: db.projectionStore });
  t.after(async () => { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  const writer = await storage.create({ sessionId: "first", createdAt: 1 }); await writer.flush(); await writer.close();
  const directory = await SessionDirectory.restore(storage, db.projectionStore); manager.onLoaded(agent => directory.observeAgent(agent));
  const first = await manager.load("first");
  let releaseFirst!: () => void; let releaseSecond!: () => void; let enteredFirst!: () => void; let enteredSecond!: () => void;
  const gates = [new Promise<void>(resolve => { releaseFirst = resolve; }), new Promise<void>(resolve => { releaseSecond = resolve; })];
  const reached = [new Promise<void>(resolve => { enteredFirst = resolve; }), new Promise<void>(resolve => { enteredSecond = resolve; })];
  const online = new Set(["first", "fork"]); let calls = 0;
  const query = directory.query(
    { list: async () => { const index = calls++; const records = await storage.list(); if (index === 0) enteredFirst(); if (index === 1) enteredSecond(); if (index < 2) await gates[index]; return records; } },
    db.projectionStore,
    id => online.has(id) ? manager.get(id) : undefined,
  );
  await reached[0];
  const branch = await manager.initializeFork({ sessionId: "fork", createdAt: 1, isSeeded: true, parentSession: "first" }, async () => []);
  await first.prompt({ requestId: "a", content: [{ type: "text", text: "a" }] }); await first.waitForIdle(); await first.stop(); online.delete("first"); releaseFirst();
  await reached[1];
  await branch.prompt({ requestId: "b", content: [{ type: "text", text: "b" }] }); await branch.waitForIdle(); await branch.stop(); online.delete("fork"); releaseSecond();
  const result = await query; const fork = result.sessions.find(item => item.sessionId === "fork");
  assert.equal(calls, 2); assert.ok(fork); assert.equal(fork.blank, false); assert.ok(fork.updatedAt > 1);
  assert.equal(result.revision, directory.snapshot().revision);
});

test("真实 Agent 的全部业务监听按领域参数交付", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-business-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const storage = db.persistence;
  let finish!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; }); const reached = new Promise<void>(resolve => { entered = resolve; });
  const manager = new AgentManager(storage, async context => { context.publish({ type: "agent/error", turn: context.turn, message: "公开错误" }); entered(); await gate; });
  t.after(async () => { finish(); await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });
  const writer = await storage.create({ sessionId: "business", createdAt: 1 }); await writer.flush(); await writer.close();
  await db.projectionStore.put({ sessionId: "business", eventCount: 0, inheritedEventCount: 0, metadata: { blank: true, lastPromptAt: null } });
  const directory = await SessionDirectory.restore(storage, db.projectionStore); manager.onLoaded(agent => directory.observeAgent(agent));
  const business: unknown[] = [];
  directory.on("api-session/status", (id, running) => business.push(["status", id, running]));
  directory.on("api-session/updated", (id, blank, seq) => business.push(["updated", id, blank, seq]));
  directory.on("api-session/activity", (id, time) => business.push(["activity", id, time]));
  directory.on("api-session/error", (id, message) => business.push(["error", id, message]));
  const agent = await manager.load("business"); await agent.prompt({ requestId: "r", content: [{ type: "text", text: "hello" }] });
  await reached; const revision = directory.snapshot().revision; finish(); await agent.waitForIdle();
  const events = agent.session.snapshot().events;
  const enqueuedAt = events[0]!.time;
  const recordedAt = events.find((event) => event.type === "user/message")!.time;
  assert.deepEqual(business, [
    ["updated", "business", false, 0],
    ["activity", "business", enqueuedAt],
    ...(recordedAt > enqueuedAt ? [["activity", "business", recordedAt]] : []),
    ["status", "business", true],
    ["error", "business", "公开错误"],
    ["status", "business", false],
  ]);
  assert.equal(directory.snapshot().revision, revision + 1);
});
