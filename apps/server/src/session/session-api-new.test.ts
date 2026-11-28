import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import {
  createPersistedSession,
  readPersistedSessionHistory,
  Session,
  type SessionHandle,
  type SessionPersistence,
  type SessionProjectionStore,
} from "@mharness/session/server";
import {
  rawSessionHistorySchema,
  rawSessionEventFrameSchema,
  promptRequestSchema,
  promptResponseSchema,
} from "@mharness/session/contracts";
import { AgentManager } from "../agent/manager.ts";
import { openTestSqlite } from "../test-support/sqlite.ts";
import { SessionDirectory } from "./directory.ts";
import { registerSessionRoutes } from "./routes.ts";

test("创建仅提交空头，历史读取已提交前缀且不排空", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const first = session.append({ type: "turn/start", time: 123, data: { turn: 1 } });
  session.append({ type: "step/start", time: 124, data: { turn: 1, step: 1 } });
  let flushed = 0; let closed = 0;
  const handle = {
    id: "s", header: session.header, access: "write", inheritedEventCount: 0,
    bind: () => {},
    read: async () => [first], append: async () => { throw new Error("unexpected append"); },
    flush: async () => { flushed++; }, close: async () => { closed++; },
  } satisfies SessionHandle;
  const persistence = { create: async () => handle, open: async () => handle } as unknown as SessionPersistence;
  await createPersistedSession(persistence, session.header);
  assert.equal(flushed, 1); assert.equal(closed, 1);
  const history = await readPersistedSessionHistory(persistence, "s");
  assert.deepEqual(history, { sessionId: "s", inheritedEventCount: 0, cursor: 0, records: [{ type: "event", event: first }] });
  assert.equal(flushed, 1); assert.equal(closed, 2);
  assert.deepEqual(rawSessionHistorySchema.parse(history), history);
  assert.deepEqual(rawSessionEventFrameSchema.parse(history?.records[0]), history?.records[0]);
  assert.deepEqual(promptRequestSchema.parse({ requestId: "r", content: [{ type: "text", text: "hello" }] }), { requestId: "r", content: [{ type: "text", text: "hello" }] });
  assert.deepEqual(promptResponseSchema.parse({ accepted: true }), { accepted: true });
});

test("空历史与缺失会话可区分，读取异常仍关闭句柄", async () => {
  let closed = 0;
  const handle = {
    id: "s", header: { sessionId: "s", createdAt: 1 }, access: "read", inheritedEventCount: 0,
    bind: () => {},
    read: async () => [], append: async () => {}, flush: async () => {}, close: async () => { closed++; },
  } satisfies SessionHandle;
  const persistence = { open: async (id: string) => id === "s" ? handle : undefined } as unknown as SessionPersistence;
  assert.deepEqual(await readPersistedSessionHistory(persistence, "s"), { sessionId: "s", inheritedEventCount: 0, cursor: -1, records: [] });
  assert.equal(await readPersistedSessionHistory(persistence, "missing"), undefined);
  assert.equal(closed, 1);
  const failed = { ...handle, read: async () => { throw new Error("read failed"); } };
  const failingPersistence = { open: async () => failed } as unknown as SessionPersistence;
  await assert.rejects(readPersistedSessionHistory(failingPersistence, "s"), /read failed/);
  assert.equal(closed, 2);
});

test("原始封装保留请求头、继承标记和替换的引用与时间", () => {
  const parent = new Session({ sessionId: "p", createdAt: 1 });
  parent.append({ type: "request/header", time: 1700000000000, data: { reason: "initial", header: { config: { provider: "p", model: "m" } } } });
  parent.append({ type: "user/message", time: 1700000000001, surfaceOp: "append", data: { id: "u", role: "user", source: { kind: "user" }, turn: 1, requestId: "r", content: [{ type: "text", text: "x" }] } });
  const child = new Session({ sessionId: "c", createdAt: 1700000000002, isSeeded: true, parentSession: "p" }, { seed: { kind: "fork", events: parent.snapshot().events } });
  child.append({ type: "user/message", time: 1700000000003, surfaceOp: { op: "replace", start: 1, end: 1 }, sourceEventSeqs: [1], data: { id: "summary", role: "user", source: { kind: "compact", compactionId: "c" }, content: [{ type: "text", text: "summary" }] } });
  const records = child.snapshot().events.map((event) => ({ type: "event" as const, event }));
  const history = { sessionId: "c", inheritedEventCount: child.inheritedEventCount, cursor: 3, records };
  assert.deepEqual(rawSessionHistorySchema.parse(history), history);
  assert.equal(records[0]?.event.time, 1700000000000);
  assert.equal(records[2]?.event.type, "session/end-seed");
  assert.deepEqual(rawSessionEventFrameSchema.parse(records[3]), records[3]);
  assert.equal(rawSessionHistorySchema.safeParse({ ...history, cursor: 2 }).success, false);
});

test("POST /api/sessions 头提交失败直接返回 500，不污染目录且不广播 SSE", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-post-fail-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const manager = new AgentManager(db.persistence, async () => {}, { projectionStore: db.projectionStore });
  const directory = new SessionDirectory();
  manager.onSessionCreated((session) => directory.register(session));
  const frames: unknown[] = [];
  directory.onObservation((frame) => frames.push(frame));
  const app = Fastify();
  t.after(async () => { await app.close(); await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });

  const create = db.persistence.create.bind(db.persistence);
  t.mock.method(db.persistence, "create", async (...args: Parameters<typeof create>) => {
    const handle = await create(...args);
    t.mock.method(handle, "flush", async () => { throw new Error("header commit failed"); });
    return handle;
  });

  registerSessionRoutes(
    app,
    "/api/sessions",
    db.persistence,
    { prompt: async () => ({ accepted: true }), cancel: async () => ({ accept: true }) },
    manager,
    () => directory,
    { projectionStore: db.projectionStore },
  );

  const response = await app.inject({ method: "POST", url: "/api/sessions", payload: {} });
  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.json(), { code: "session_creation_failed" });
  assert.deepEqual(frames, []);
  assert.deepEqual(directory.snapshot(), { revision: 0, sessions: [] });
  assert.equal((await db.persistence.list()).length, 0);
});

test("POST /api/sessions 头提交成功后，投影写入或关闭句柄报错仍返回 201、广播新增并记录告警", async (t) => {
  for (const fault of ["projection", "close"] as const) {
    await t.test(`${fault} 报错不阻断 201 与广播`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), `mharness-post-${fault}-`));
      const db = await openTestSqlite(join(dir, "events.sqlite"));
      const projectionStore: SessionProjectionStore = fault === "projection"
        ? {
            get: (id) => db.projectionStore.get(id),
            list: () => db.projectionStore.list(),
            put: async () => { throw new Error("projection write failed"); },
          }
        : db.projectionStore;
      if (fault === "close") {
        const create = db.persistence.create.bind(db.persistence);
        t.mock.method(db.persistence, "create", async (...args: Parameters<typeof create>) => {
          const handle = await create(...args);
          const close = handle.close.bind(handle);
          t.mock.method(handle, "close", async () => {
            await close();
            throw new Error("handle close failed");
          });
          return handle;
        });
      }

      const manager = new AgentManager(db.persistence, async () => {}, { projectionStore });
      const directory = new SessionDirectory();
      manager.onSessionCreated((session) => directory.register(session));
      const frames: unknown[] = [];
      directory.onObservation((frame) => frames.push(frame));
      const app = Fastify();
      const warned = t.mock.method(app.log, "warn");
      t.after(async () => { await app.close(); await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });

      registerSessionRoutes(
        app,
        "/api/sessions",
        db.persistence,
        { prompt: async () => ({ accepted: true }), cancel: async () => ({ accept: true }) },
        manager,
        () => directory,
        { projectionStore },
      );

      const response = await app.inject({ method: "POST", url: "/api/sessions", payload: {} });
      assert.equal(response.statusCode, 201);
      const { sessionId } = response.json() as { sessionId: string };
      assert.equal(manager.get(sessionId), undefined);
      assert.equal(frames.length, 1);
      assert.deepEqual(frames[0], {
        type: "api-session/added",
        revision: 1,
        summary: directory.snapshot().sessions[0],
      });
      assert.equal(directory.snapshot().sessions[0]?.sessionId, sessionId);
      assert.equal(directory.snapshot().sessions[0]?.blank, true);
      assert.equal(warned.mock.calls.length >= 1, true);
    });
  }
});
