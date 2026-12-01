import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  createSessionResponseSchema,
  followFrameSchema,
  rawSessionEventFrameSchema,
  rawSessionHistorySchema,
  type FollowFrame,
  type RawSessionEventFrame,
} from "@mharness/session/contracts";
import { Session } from "@mharness/session/server";
import { AgentManager } from "./agent/manager.ts";
import { createEventSessionApp } from "./app.ts";
import { openTestSqlite } from "./test-support/sqlite.ts";
import { makeCompactionRecoveryFixtures } from "../../../packages/session/src/compaction-recovery-fixtures.ts";

async function openFollow(origin: string, url: string, signal: AbortSignal) {
  const response = await fetch(`${origin}${url}/follow`, { signal });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return {
    reader,
    async next(): Promise<FollowFrame> {
      for (;;) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary >= 0) {
          const item = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (item.startsWith("data: ")) return followFrameSchema.parse(JSON.parse(item.slice(6)) as unknown);
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error("SSE 提前关闭");
        buffer += chunk.value;
      }
    },
  };
}

test("启动不写库，冷 follow 投影且按需加载恢复真实压缩夹具并保持幂等", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-compaction-startup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "events.sqlite");
  const fixture = makeCompactionRecoveryFixtures().independentInterrupted;
  const db = await openTestSqlite(path);
  try {
    const handle = await db.persistence.create(fixture.header, { inheritedEventCount: fixture.inheritedEventCount });
    await handle.append(fixture.events);
    await handle.close();
  } finally { await db.close(); }

  let turns = 0;
  // 1. O(1) 启动不修改数据库，GET 返回物理前缀，冷 follow 返回确定性闭合投影且零写库
  const app = await createEventSessionApp(path, false, async () => { turns++; });
  const followAbort = new AbortController();
  let projectedEvents: RawSessionEventFrame["event"][];
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const rawResponse = await app.inject({ method: "GET", url: `/api/sessions/${fixture.header.sessionId}` });
    const rawHistory = rawSessionHistorySchema.parse(rawResponse.json());
    assert.deepEqual(rawHistory.records.map(record => record.event), fixture.events);

    const sub = await openFollow(origin, `/api/sessions/${fixture.header.sessionId}`, followAbort.signal);
    const snapshot = await sub.next();
    assert.equal(snapshot.type, "snapshot");
    projectedEvents = snapshot.records.map(record => record.event);
    assert.deepEqual(projectedEvents.slice(0, fixture.events.length), fixture.events);
    assert.deepEqual(projectedEvents.slice(fixture.events.length).map(event => event.type), ["compaction/end", "command/done"]);
    assert.deepEqual(projectedEvents.at(-2)?.data, { compactionId: "I1", turn: null, sourceCommandId: "I", status: "interrupted", reason: { kind: "process_interrupted" } });
    await sub.reader.cancel();

    // 冷 follow 后物理前缀依然未被写入
    const afterFollow = rawSessionHistorySchema.parse((await app.inject({ method: "GET", url: `/api/sessions/${fixture.header.sessionId}` })).json());
    assert.equal(afterFollow.records.length, fixture.events.length);
    assert.equal(turns, 0);
  } finally {
    followAbort.abort();
    await app.close();
  }

  // 2. 按需加载落盘与冷 follow 逐字节一致的收尾事件，重开再次加载保持幂等
  for (let i = 0; i < 2; i++) {
    const reopened = await openTestSqlite(path);
    const manager = new AgentManager(reopened.persistence, async () => { turns++; });
    try {
      const agent = await manager.load(fixture.header.sessionId);
      assert.deepEqual(agent.session.snapshot().events, projectedEvents);
      const reader = await reopened.persistence.open(fixture.header.sessionId, "read");
      assert.ok(reader);
      assert.deepEqual(await reader.read(), projectedEvents);
      await reader.close();
      assert.equal(turns, 0);
    } finally {
      await manager.close();
      await reopened.close();
    }
  }
});

test("按需加载与冷 follow 只关闭压缩和实际打开的范围，并保留已确认的替换", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-compaction-turn-startup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "events.sqlite");
  const fixtures = makeCompactionRecoveryFixtures();
  const cases = [
    { fixture: fixtures.preStepInterrupted, compactionId: "P1", step: undefined, surface: [1, 4, 8], generation: 0 },
    { fixture: fixtures.prunedInterrupted, compactionId: "R1", step: 2, surface: [1, 4, 8, 10, 18], generation: 1 },
    { fixture: fixtures.secondSummaryInterrupted, compactionId: "S2", step: undefined, surface: [11, 8], generation: 1 },
  ] as const;
  const db = await openTestSqlite(path);
  try {
    for (const { fixture } of cases) {
      const handle = await db.persistence.create(fixture.header);
      try {
        await handle.append(fixture.events);
      } finally {
        await handle.close();
      }
    }
  } finally {
    await db.close();
  }

  let turns = 0;
  const runTurn = async () => { turns++; assert.fail("恢复不应执行 Turn"); };
  const confirmed = new Map<string, RawSessionEventFrame["event"][]>();

  // 启动后冷 follow 验证只读确定性配平且不写库
  const coldApp = await createEventSessionApp(path, false, runTurn);
  const followAbort = new AbortController();
  try {
    const origin = await coldApp.listen({ host: "127.0.0.1", port: 0 });
    for (const { fixture, compactionId, step, surface, generation } of cases) {
      const { sessionId } = fixture.header;
      const rawHistory = rawSessionHistorySchema.parse((await coldApp.inject({ method: "GET", url: `/api/sessions/${sessionId}` })).json());
      assert.equal(rawHistory.records.length, fixture.events.length, sessionId);

      const sub = await openFollow(origin, `/api/sessions/${sessionId}`, followAbort.signal);
      const snapshot = await sub.next();
      assert.equal(snapshot.type, "snapshot");
      await sub.reader.cancel();
      const events = snapshot.records.map(record => record.event);
      assert.deepEqual(events.slice(0, fixture.events.length), fixture.events, sessionId);
      const repaired = events.slice(fixture.events.length).map(({ type, data }) => ({ type, data }));
      assert.deepEqual(repaired, [
        { type: "compaction/end", data: { compactionId, turn: 2, status: "interrupted", reason: { kind: "process_interrupted" } } },
        ...(step === undefined ? [] : [{ type: "step/end", data: { turn: 2, step } }]),
        { type: "turn/end", data: { turn: 2, reason: { kind: "interrupted" } } },
      ], sessionId);
      confirmed.set(sessionId, events);

      const expectedMessages = surface.map(seq => {
        const event = fixture.events[seq];
        assert.ok(event?.type === "user/message" || event?.type === "assistant/message" || event?.type === "tool/result");
        return event.type === "user/message" ? event.data : event.data.message;
      });
      const session = new Session(fixture.header, {
        seed: { kind: "restore", events, inheritedEventCount: snapshot.inheritedEventCount },
      });
      assert.deepEqual(session.deriveSurfaceNodes().map(node => node.seq), surface, sessionId);
      assert.deepEqual(session.deriveMessages(), expectedMessages, sessionId);
      assert.equal(session.replaceGeneration, generation, sessionId);
    }
  } finally {
    followAbort.abort();
    await coldApp.close();
  }

  // 两次按需加载落盘均与冷 follow 逐字节一致
  for (let attempt = 0; attempt < 2; attempt++) {
    const sqlite = await openTestSqlite(path);
    const manager = new AgentManager(sqlite.persistence, runTurn);
    try {
      for (const { fixture } of cases) {
        const { sessionId } = fixture.header;
        const agent = await manager.load(sessionId);
        assert.deepEqual(agent.session.snapshot().events, confirmed.get(sessionId), sessionId);
      }
    } finally {
      await manager.close();
      await sqlite.close();
    }
  }
  assert.equal(turns, 0);
});

test("启动不扫描损坏会话，冷 follow 与按需加载遇到压缩关联冲突时拒绝并保留原前缀", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-compaction-invalid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "events.sqlite");
  const fixture = makeCompactionRecoveryFixtures().settledWithoutDone.succeeded;
  const events = fixture.events.map(event => event.type === "compaction/end" ? { ...event, data: { ...event.data, turn: 1 } } : event);
  const seedDb = await openTestSqlite(path);
  try {
    const handle = await seedDb.persistence.create(fixture.header);
    await handle.append(events);
    await handle.close();
  } finally { await seedDb.close(); }

  const app = await createEventSessionApp(path);
  const followAbort = new AbortController();
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    // 冷 follow 返回安全终止错误帧
    const sub = await openFollow(origin, `/api/sessions/${fixture.header.sessionId}`, followAbort.signal);
    const errFrame = await sub.next();
    assert.equal(errFrame.type, "error");
    await sub.reader.cancel();
    // 尝试发送消息触发按需加载时失败并拒绝加载
    const commands = app.getDecorator<{ prompt: (req: unknown) => Promise<unknown> }>("sessionCommands");
    await assert.rejects(
      () => commands.prompt({ sessionId: fixture.header.sessionId, requestId: "r1", content: [{ type: "text", text: "hi" }] }),
      /K1-succeeded/,
    );
  } finally {
    followAbort.abort();
    await app.close();
  }

  const observer = await openTestSqlite(path, { readOnly: true });
  try {
    const reader = await observer.persistence.open(fixture.header.sessionId, "read");
    assert.ok(reader);
    assert.deepEqual(await reader.read(), events);
    await reader.close();
  } finally { await observer.close(); }
});

test("按需加载修复事务回滚后释放写入权，故障解除后只修复一次", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-startup-rollback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "events.sqlite");
  const fixture = makeCompactionRecoveryFixtures().independentInterrupted;
  const seedDb = await openTestSqlite(path);
  try {
    const handle = await seedDb.persistence.create(fixture.header);
    await handle.append(fixture.events);
    await handle.close();
  } finally { await seedDb.close(); }

  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TRIGGER reject_startup BEFORE INSERT ON mh_events WHEN NEW.seq = ${fixture.events.length + 1} BEGIN SELECT RAISE(ABORT, 'startup failure'); END`);
    let turns = 0;
    // O(1) 启动不受损坏/故障写入触发器阻塞
    const app = await createEventSessionApp(path, false, async () => { turns++; });
    try {
      await app.ready();
      const commands = app.getDecorator<{ prompt: (req: unknown) => Promise<unknown> }>("sessionCommands");
      await assert.rejects(
        () => commands.prompt({ sessionId: fixture.header.sessionId, requestId: "r-fail", content: [{ type: "text", text: "hi" }] }),
        /startup failure/,
      );
    } finally { await app.close(); }

    const observer = await openTestSqlite(path, { readOnly: true });
    try {
      const reader = await observer.persistence.open(fixture.header.sessionId, "read");
      assert.ok(reader);
      assert.deepEqual(await reader.read(), fixture.events);
      await reader.close();
    } finally { await observer.close(); }

    db.exec("DROP TRIGGER reject_startup");
    for (let i = 0; i < 2; i++) {
      const reopened = await openTestSqlite(path);
      const manager = new AgentManager(reopened.persistence, async () => { turns++; });
      try {
        const agent = await manager.load(fixture.header.sessionId);
        const events = agent.session.snapshot().events;
        assert.deepEqual(events.slice(0, fixture.events.length), fixture.events);
        assert.deepEqual(events.slice(fixture.events.length).map(event => event.type), ["compaction/end", "command/done"]);
        assert.equal(turns, 0);
      } finally {
        await manager.close();
        await reopened.close();
      }
    }
  } finally { db.close(); }
});

test("新版 HTTP 创建提交空 header，启动零写库且冷 follow 投影中断收尾", async (t) => {
  const load = t.mock.method(AgentManager.prototype, "load");
  const dir = await mkdtemp(join(tmpdir(), "mharness-online-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "events.sqlite");
  const seed = await openTestSqlite(path);
  try {
    const handle = await seed.persistence.create({ sessionId: "interrupted", createdAt: 0 });
    await handle.append([{ type: "turn/start", seq: 0, time: 10, data: { turn: 1 } }]);
    await handle.close();
  } finally {
    await seed.close();
  }

  const app = await createEventSessionApp(path);
  const followAbort = new AbortController();
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    assert.equal(load.mock.callCount(), 0);
    // GET /:sessionId 严格返回真实物理已提交前缀
    const history = await app.inject({ method: "GET", url: "/api/sessions/interrupted" });
    assert.equal(history.statusCode, 200);
    const physical = rawSessionHistorySchema.parse(history.json());
    assert.equal(physical.cursor, 0);
    assert.deepEqual(physical.records[0]?.event, { type: "turn/start", seq: 0, time: 10, data: { turn: 1 } });

    // 冷 follow 返回带确定性中断收尾的闭合快照，不写库且不加载 Agent
    const sub = await openFollow(origin, "/api/sessions/interrupted", followAbort.signal);
    const snapshot = await sub.next();
    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.cursor, 1);
    assert.deepEqual(snapshot.records[0]?.event, { type: "turn/start", seq: 0, time: 10, data: { turn: 1 } });
    assert.deepEqual(snapshot.records[1]?.event.data, { turn: 1, reason: { kind: "interrupted" } });
    await sub.reader.cancel();
    assert.equal(load.mock.callCount(), 0);

    const cancelled = await app.inject({ method: "POST", url: "/api/sessions/interrupted/cancel" });
    assert.equal(cancelled.statusCode, 404);
    assert.deepEqual(cancelled.json(), { code: "session/not-found" });
    assert.equal(load.mock.callCount(), 0);

    const creation = await app.inject({ method: "POST", url: "/api/sessions" });
    assert.equal(creation.statusCode, 201);
    const { sessionId } = createSessionResponseSchema.parse(creation.json());
    const observer = await openTestSqlite(path, { readOnly: true });
    try {
      assert.equal((await observer.persistence.stat(sessionId))?.eventCount, 0);
      assert.equal((await observer.persistence.stat("interrupted"))?.eventCount, 1);
    } finally {
      await observer.close();
    }
    const empty = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` });
    assert.deepEqual(rawSessionHistorySchema.parse(empty.json()), { sessionId, inheritedEventCount: 0, cursor: -1, records: [] });
    await assert.rejects(createEventSessionApp(path), { name: "OwnershipConflictError" });
  } finally {
    followAbort.abort();
    await app.close();
  }

  const reopened = await createEventSessionApp(path);
  try {
    const history = await reopened.inject({ method: "GET", url: "/api/sessions/interrupted" });
    assert.equal(rawSessionHistorySchema.parse(history.json()).cursor, 0);
  } finally {
    await reopened.close();
  }
});

test("冷 follow 观察未闭合审批崩溃会话后提交新消息，按需恢复并无缝衔接到实时事件", async (t) => {
  const load = t.mock.method(AgentManager.prototype, "load");
  const dir = await mkdtemp(join(tmpdir(), "mharness-cold-to-hot-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "events.sqlite");

  const seed = await openTestSqlite(path);
  try {
    const session = new Session({ sessionId: "crashed", createdAt: 1 });
    const handle = await seed.persistence.create(session.header);
    await handle.flush();
    handle.bind(session);
    await session.commit({ type: "turn/start", data: { turn: 1 } });
    await session.commit({ type: "step/start", data: { turn: 1, step: 1 } });
    await session.commit({
      type: "assistant/message", surfaceOp: "append", data: {
        turn: 1, step: 1, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true,
        message: { id: "a1", role: "assistant", source: { provider: "mock", model: "m" }, content: [{ type: "tool-call", id: "call-1", name: "edit", arguments: "{}" }] },
      },
    });
    await session.commit({ type: "tool/call", data: { turn: 1, step: 1, callId: "call-1", name: "edit", arguments: "{}" } });
    await session.commit({ type: "tool/operation", data: { turn: 1, step: 1, callId: "call-1", operationId: "op-1", toolName: "edit", toolVersion: "1", validatedArgs: {} } });
    await session.commit({ type: "approval/asked", data: { id: "apr-1", operationId: "op-1", toolName: "edit", callId: "call-1", reason: "confirm" } });
    await handle.close();
  } finally {
    await seed.close();
  }

  const app = await createEventSessionApp(path, false, async ({ session, turn, step }) => {
    await session.commit({ type: "step/start", data: { turn, step } });
    await session.commit({ type: "step/end", data: { turn, step } });
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  });
  const followAbort = new AbortController();
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    assert.equal(load.mock.callCount(), 0);

    // 1. GET /:sessionId 返回真实物理前缀（6 条，无闭合事件）
    const physicalBefore = rawSessionHistorySchema.parse((await app.inject({ method: "GET", url: "/api/sessions/crashed" })).json());
    assert.equal(physicalBefore.cursor, 5);
    assert.equal(physicalBefore.records.at(-1)?.event.type, "approval/asked");

    // 2. 冷 follow 返回包含确定性收尾（seq 6, 7, 8）的闭合快照，0 DB writes，未加载 Agent
    const sub = await openFollow(origin, "/api/sessions/crashed", followAbort.signal);
    const snapshot = await sub.next();
    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.cursor, 8);
    assert.deepEqual(snapshot.records.slice(6).map((r) => r.event.type), ["tool/result", "step/end", "turn/end"]);
    assert.equal(load.mock.callCount(), 0);
    const physicalAfterColdFollow = rawSessionHistorySchema.parse((await app.inject({ method: "GET", url: "/api/sessions/crashed" })).json());
    assert.equal(physicalAfterColdFollow.cursor, 5);

    // 3. 发送新消息触发 AgentManager.load() -> 落盘完全一致的 seq 6..8 + 启动 Turn 2 (seq 9+)
    const sent = await app.inject({
      method: "POST",
      url: "/api/sessions/crashed/messages",
      payload: { requestId: "req-2", content: [{ type: "text", text: "continue" }] },
    });
    assert.equal(sent.statusCode, 202);
    assert.equal(load.mock.callCount(), 1);

    // 4. 已打开的冷 follow 连接无缝收到 seq=9..turn/end，无重复帧、无缺号错误
    const liveEvents: { seq: number; type: string }[] = [];
    for (;;) {
      const frame = await sub.next();
      assert.notEqual(frame.type, "error");
      if (frame.type === "event") {
        liveEvents.push({ seq: frame.event.seq, type: frame.event.type });
        if (frame.event.type === "turn/end") break;
      }
    }
    assert.equal(liveEvents[0]?.seq, 9);
    assert.equal(liveEvents[0]?.type, "agent/inbox/spliced");
    assert.equal(liveEvents[1]?.type, "turn/start");
    for (let i = 1; i < liveEvents.length; i++) {
      assert.equal(liveEvents[i]?.seq, liveEvents[i - 1]!.seq + 1);
    }
    await sub.reader.cancel();

    // 5. 物理历史现已包含完整修复事件 + Turn 2 事件
    const physicalAfterHot = rawSessionHistorySchema.parse((await app.inject({ method: "GET", url: "/api/sessions/crashed" })).json());
    assert.deepEqual(physicalAfterHot.records.slice(0, 9), snapshot.records);
    assert.equal(physicalAfterHot.cursor, liveEvents.at(-1)?.seq);
  } finally {
    followAbort.abort();
    await app.close();
  }
});

test("SQLite、HTTP 与浏览器契约保留事件的原始 JSON 键", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-wire-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "events.sqlite");
  const db = await openTestSqlite(path);
  const session = new Session({ sessionId: "会话🧪", createdAt: 0 });
  const validatedArgs = { nested: { ["__proto__"]: { kept: true }, constructor: 42 } };
  let operation: Extract<RawSessionEventFrame["event"], { type: "tool/operation" }>;
  try {
    const handle = await db.persistence.create(session.header);
    await handle.flush();
    handle.bind(session);
    await session.commit({ type: "turn/start", data: { turn: 1 } });
    await session.commit({ type: "step/start", data: { turn: 1, step: 1 } });
    await session.commit({
      type: "assistant/message", surfaceOp: "append", data: {
        turn: 1, step: 1, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true,
        message: { id: "a", role: "assistant", source: { provider: "p", model: "m" }, content: [
          { type: "tool-call", id: "call", name: "read", arguments: JSON.stringify(validatedArgs) },
        ] },
      },
    });
    await session.commit({ type: "tool/call", data: {
      turn: 1, step: 1, callId: "call", name: "read", arguments: JSON.stringify(validatedArgs),
    } });
    operation = await session.commit({ type: "tool/operation", data: {
      turn: 1, step: 1, callId: "call", operationId: "op", toolName: "read", toolVersion: "1", validatedArgs,
    } });
    assert.deepEqual((await handle.read(operation.seq, 1))[0], operation);
  } finally {
    await db.close();
  }

  const app = await createEventSessionApp(path);
  const followAbort = new AbortController();
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const encoded = encodeURIComponent(session.header.sessionId);
    const response = await app.inject({ method: "GET", url: `/api/sessions/${encoded}` });
    assert.equal(response.statusCode, 200);
    const raw: { records: unknown[] } = response.json();
    assert.deepEqual(raw.records[operation.seq], { type: "event", event: operation });
    const history = rawSessionHistorySchema.parse(raw);
    assert.equal(history.cursor, 4);
    assert.deepEqual(history.records[operation.seq]?.event, operation);
    assert.deepEqual(rawSessionEventFrameSchema.parse(raw.records[operation.seq]).event, operation);

    const sub = await openFollow(origin, `/api/sessions/${encoded}`, followAbort.signal);
    const snapshot = await sub.next();
    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.cursor, 7);
    assert.deepEqual(snapshot.records[operation.seq]?.event, operation);
    assert.deepEqual(snapshot.records.at(-1)?.event.data, { turn: 1, reason: { kind: "interrupted" } });
    await sub.reader.cancel();

    const invalid = await app.inject({ method: "GET", url: "/api/sessions/bad%00id" });
    assert.equal(invalid.statusCode, 400);
  } finally {
    followAbort.abort();
    await app.close();
  }
});

test("不同端口的独立进程不能抢占在线库，持有者退出后可按需恢复遗留记录", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-instance-"));
  const path = join(dir, "events.sqlite");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const moduleUrl = new URL("./app.ts", import.meta.url).href;
  const script = `
    const [path, port, role] = process.argv.slice(1);
    const { createEventSessionApp } = await import(${JSON.stringify(moduleUrl)});
    const { SqliteSessionDatabase, SqliteSessionPersistence } = await import("@mharness/session-sqlite");
    try {
      if (role === "owner") {
        const db = await SqliteSessionDatabase.open(path);
        const storage = new SqliteSessionPersistence(db);
        const writer = await storage.create({ sessionId: "active", createdAt: 0 });
        await writer.append([{ type: "turn/start", seq: 0, time: 1, data: { turn: 1 } }]);
        await writer.close();
        await storage.close();
        await db.close();
      }
      const app = await createEventSessionApp(path);
      const url = await app.listen({ host: "127.0.0.1", port: Number(port) });
      process.send({ url });
    } catch (error) {
      process.send({ error: error.name }, () => process.exit(1));
    }
  `;
  const { fileURLToPath } = await import("node:url");
  const start = (port: number, role: string) => spawn(
    process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", script, path, String(port), role],
    { cwd: fileURLToPath(new URL("../", import.meta.url)), stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const owner = start(0, "owner");
  let competitor: ReturnType<typeof start> | undefined;
  const message = (child: ReturnType<typeof start>) => Promise.race([
    once(child, "message"),
    once(child, "exit").then(([code, signal]) => {
      throw new Error(`测试后端提前退出: ${code ?? signal}`);
    }),
  ]);
  try {
    const [ownerMessage]: unknown[] = await message(owner);
    assert.ok(ownerMessage && typeof ownerMessage === "object" && "url" in ownerMessage && typeof ownerMessage.url === "string");
    const ownerPort = Number(new URL(ownerMessage.url).port);
    competitor = start(ownerPort === 65535 ? 65534 : ownerPort + 1, "competitor");
    const competitorExit = once(competitor, "exit");
    const [competition]: unknown[] = await message(competitor);
    assert.deepEqual(competition, { error: "OwnershipConflictError" });
    assert.equal((await competitorExit)[0], 1);
    const observer = await openTestSqlite(path, { readOnly: true });
    try {
      const handle = await observer.persistence.open("active", "read");
      assert.deepEqual((await handle?.read())?.map(({ type }) => type), ["turn/start"]);
      await handle?.close();
    } finally {
      await observer.close();
    }

    const exited = once(owner, "exit");
    owner.kill();
    await exited;
    const replacement = await createEventSessionApp(path, false, async ({ session, turn }) => {
      await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
    });
    const followAbort = new AbortController();
    try {
      const origin = await replacement.listen({ host: "127.0.0.1", port: 0 });
      // 冷 follow 无需写库即可看到确定性中断收尾
      const sub = await openFollow(origin, "/api/sessions/active", followAbort.signal);
      const snapshot = await sub.next();
      assert.equal(snapshot.type, "snapshot");
      assert.deepEqual(snapshot.records.map(({ event }) => event.type), ["turn/start", "turn/end"]);
      assert.deepEqual(snapshot.records[1]?.event.data, { turn: 1, reason: { kind: "interrupted" } });
      await sub.reader.cancel();

      // 发送新消息触发按需写恢复落盘
      const sent = await replacement.inject({
        method: "POST",
        url: "/api/sessions/active/messages",
        payload: { requestId: "after-owner-exit", content: [{ type: "text", text: "hi" }] },
      });
      assert.equal(sent.statusCode, 202);
      let settled = false;
      for (let i = 0; i < 50; i++) {
        const response = await replacement.inject({ method: "GET", url: "/api/sessions/active" });
        const history = rawSessionHistorySchema.parse(response.json());
        if (history.records.filter(({ event }) => event.type === "turn/end").length === 2) {
          assert.deepEqual(history.records[1]?.event.data, { turn: 1, reason: { kind: "interrupted" } });
          settled = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(settled, true, "等待按需恢复与新 Turn 落盘超时");
    } finally {
      followAbort.abort();
      await replacement.close();
    }
  } finally {
    for (const child of [owner, competitor]) {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    }
  }
});

test("真实 HTTP 列表包含实时摘要及其版本", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-directory-http-"));
  let now = 1_700_000_000_000;
  t.mock.method(Date, "now", () => now);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const app = await createEventSessionApp(join(dir, "events.sqlite"), false, async () => { await gate; });
  t.after(async () => { finish(); await app.close(); await rm(dir, { recursive: true, force: true }); });
  await app.ready();
  const created = await app.inject({ method: "POST", url: "/api/sessions", payload: {} });
  const { sessionId } = createSessionResponseSchema.parse(created.json());
  const initial = (await app.inject({ method: "GET", url: "/api/sessions" })).json();
  assert.equal(initial.sessions[0].blank, true);
  now += 1_000;
  const sent = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/messages`, payload: { requestId: "r", content: [{ type: "text", text: "hello" }] } });
  assert.equal(sent.statusCode, 202);
  const snapshot = (await app.inject({ method: "GET", url: "/api/sessions" })).json();
  assert.equal(snapshot.revision, initial.revision + 3);
  assert.equal(snapshot.sessions[0].blank, false);
  assert.equal(snapshot.sessions[0].running, true);
  assert.ok(snapshot.sessions[0].updatedAt >= initial.sessions[0].createdAt);
});

test("子会话顶层目录隐藏且外部写入口 fail-closed 返回 409 subagent_read_only（未加载与已加载均生效），只读与审批入口放行", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-subagent-http-guard-"));
  const dbPath = join(dir, "events.sqlite");

  const subHeader = {
    sessionId: "sub-http-1",
    createdAt: 1_700_000_000_100,
    kind: "subagent" as const,
    parentSessionId: "root-http-1",
    parentCallId: "call-http-1",
    agentProfile: "explore" as const,
    title: "只读保护子会话",
    delegationDepth: 1,
  };

  // 先写入父会话与子会话到 SQLite，随后关闭以模拟冷子会话
  const seedDb = await openTestSqlite(dbPath);
  try {
    const rw = await seedDb.persistence.create({ sessionId: "root-http-1", createdAt: 1_700_000_000_000 });
    await rw.flush();
    await rw.close();

    const sw = await seedDb.persistence.create(subHeader);
    await sw.append([
      { type: "turn/start", seq: 0, time: 1_700_000_000_101, data: { turn: 1 } },
      { type: "turn/end", seq: 1, time: 1_700_000_000_102, data: { turn: 1, reason: { kind: "completed" } } },
    ]);
    await sw.close();
  } finally {
    await seedDb.close();
  }

  const app = await createEventSessionApp(dbPath, false, async ({ session, turn }) => {
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  await app.ready();

  // 1. 顶层目录隐藏子会话
  const listRes = await app.inject({ method: "GET", url: "/api/sessions" });
  assert.equal(listRes.statusCode, 200);
  const listedIds = (listRes.json() as { sessions: Array<{ sessionId: string }> }).sessions.map((s) => s.sessionId);
  assert.deepEqual(listedIds, ["root-http-1"]);

  // 2. 未加载子会话的 5 个外部写入口全部 fail-closed 返回 409 subagent_read_only
  const writeChecks = [
    await app.inject({
      method: "POST",
      url: `/api/sessions/${subHeader.sessionId}/messages`,
      payload: { requestId: "req-sub-1", content: [{ type: "text", text: "nope" }] },
    }),
    await app.inject({
      method: "POST",
      url: `/api/sessions/${subHeader.sessionId}/inbox/item-1/actions`,
      payload: { operationId: "op-1", action: "remove" },
    }),
    await app.inject({
      method: "POST",
      url: `/api/sessions/${subHeader.sessionId}/compact`,
      headers: { "content-type": "application/json" },
      payload: { compactionId: "11111111-1111-4111-8111-111111111111" },
    }),
    await app.inject({
      method: "POST",
      url: `/api/sessions/${subHeader.sessionId}/fork`,
      payload: {},
    }),
    await app.inject({
      method: "POST",
      url: `/api/sessions/${subHeader.sessionId}/cancel`,
    }),
  ];

  for (const res of writeChecks) {
    assert.equal(res.statusCode, 409, `期望 409，实际 ${res.statusCode}: ${res.body}`);
    assert.deepEqual(res.json(), { code: "subagent_read_only" });
  }

  // 3. 只读观察与导出接口正常放行，且子会话日志未被修改
  const historyRes = await app.inject({ method: "GET", url: `/api/sessions/${subHeader.sessionId}` });
  assert.equal(historyRes.statusCode, 200);
  const parsedHistory = rawSessionHistorySchema.parse(historyRes.json());
  assert.equal(parsedHistory.records.length, 2);

  const exportRes = await app.inject({ method: "GET", url: `/api/sessions/${subHeader.sessionId}/export` });
  assert.equal(exportRes.statusCode, 200);
  assert.ok(exportRes.body.includes(`"kind":"subagent"`));

  const approvalRes = await app.inject({
    method: "POST",
    url: `/api/sessions/${subHeader.sessionId}/approvals/missing-approval`,
    payload: { decision: "approve" },
  });
  // 审批路由放行子会话（不存在该 approvalId 时返回既有 404，绝非 409 subagent_read_only）
  assert.notEqual(approvalRes.statusCode, 409);

  // 4. 直接测试已加载子会话：通过 registerSessionRoutes + AgentManager 验证加载态同样 409 且不触发额外 load
  const { MemorySessionPersistence } = await import("@mharness/session/server");
  const { AgentManager } = await import("./agent/manager.ts");
  const { SessionCommandController } = await import("./commands.ts");
  const { registerSessionRoutes } = await import("./session/routes.ts");
  const { SessionDirectory } = await import("./session/directory.ts");
  const { default: Fastify } = await import("fastify");

  const mem = new MemorySessionPersistence();
  const h = await mem.create(subHeader);
  await h.flush();
  await h.close();

  const agents = new AgentManager(mem, async ({ session, turn }) => {
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  });
  const loadedSub = await agents.load(subHeader.sessionId);
  assert.ok(loadedSub);

  const miniApp = Fastify({ logger: false });
  const cmds = new SessionCommandController(agents);
  const miniDir = new SessionDirectory();
  registerSessionRoutes(miniApp, "/api/sessions", mem, cmds, agents, () => miniDir);
  t.after(async () => {
    await miniApp.close();
    await agents.close();
    await mem.close();
  });

  const loadedChecks = [
    await miniApp.inject({
      method: "POST",
      url: `/api/sessions/${subHeader.sessionId}/messages`,
      payload: { requestId: "req-loaded", content: [{ type: "text", text: "nope" }] },
    }),
    await miniApp.inject({
      method: "POST",
      url: `/api/sessions/${subHeader.sessionId}/inbox/item-1/actions`,
      payload: { operationId: "op-loaded", action: "remove" },
    }),
    await miniApp.inject({
      method: "POST",
      url: `/api/sessions/${subHeader.sessionId}/fork`,
      payload: {},
    }),
    await miniApp.inject({
      method: "POST",
      url: `/api/sessions/${subHeader.sessionId}/cancel`,
    }),
  ];
  for (const res of loadedChecks) {
    assert.equal(res.statusCode, 409, `已加载子会话期望 409，实际 ${res.statusCode}: ${res.body}`);
    assert.deepEqual(res.json(), { code: "subagent_read_only" });
  }
});
