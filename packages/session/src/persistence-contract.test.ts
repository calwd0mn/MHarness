import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  OwnershipConflictError,
  SessionPersistence,
  SessionProjectionStore,
  createPersistedSession,
  type SessionHandle,
  type SessionPersistenceSnapshot,
  type SessionProjectionRecord,
} from "./server.ts";

test("核心入口不包含 node:sqlite 或 legacy storage 依赖", async () => {
  const serverSource = await readFile(new URL("./server.ts", import.meta.url), "utf8");
  const persistenceSource = await readFile(new URL("./persistence.ts", import.meta.url), "utf8");
  const projectionSource = await readFile(new URL("./projection.ts", import.meta.url), "utf8");
  for (const source of [serverSource, persistenceSource, projectionSource]) {
    assert.doesNotMatch(source, /node:sqlite/);
    assert.doesNotMatch(source, /\.\/storage\//);
  }
  assert.equal(typeof SessionPersistence, "function");
  assert.equal(typeof SessionProjectionStore, "function");
});

test("OwnershipConflictError 区分实例与会话范围", () => {
  const instanceErr = new OwnershipConflictError("instance");
  assert.equal(instanceErr.name, "OwnershipConflictError");
  assert.equal(instanceErr.scope, "instance");
  assert.equal(instanceErr.sessionId, undefined);

  const sessionErr = new OwnershipConflictError("session", "s-1");
  assert.equal(sessionErr.name, "OwnershipConflictError");
  assert.equal(sessionErr.scope, "session");
  assert.equal(sessionErr.sessionId, "s-1");
});

test("SessionPersistenceSnapshot 包含确定性 revision 且不含 listMetadata", () => {
  const snapshot: SessionPersistenceSnapshot = {
    header: { sessionId: "s-1", createdAt: 100 },
    inheritedEventCount: 0,
    eventCount: 0,
    revision: "1:0",
  };
  assert.equal(snapshot.revision, "1:0");
  assert.equal("listMetadata" in snapshot, false);
});

test("SessionProjectionRecord 独立承载目录元数据", () => {
  const record: SessionProjectionRecord = {
    sessionId: "s-1",
    eventCount: 0,
    inheritedEventCount: 0,
    metadata: { blank: true, lastPromptAt: null },
  };
  assert.deepEqual(record.metadata, { blank: true, lastPromptAt: null });
});

test("createPersistedSession 以空会话头提交为成功边界且隔离关闭错误", async () => {
  let closed = 0;
  const closeError = new Error("close failed");
  const reported: unknown[] = [];
  const makeHandle = (options: { flushError?: Error; closeErr?: Error }): SessionHandle => ({
    id: "s-1",
    header: { sessionId: "s-1", createdAt: 10 },
    access: "write",
    inheritedEventCount: 0,
    bind() {},
    async read() { return []; },
    async append() {},
    async flush() { if (options.flushError) throw options.flushError; },
    async close() { closed++; if (options.closeErr) throw options.closeErr; },
  });

  const okPersistence = {
    async create() { return makeHandle({ closeErr: closeError }); },
  } as unknown as SessionPersistence;
  const okResult = await createPersistedSession(
    okPersistence,
    { sessionId: "s-1", createdAt: 10 },
    (err) => { reported.push(err); },
  );
  assert.deepEqual(okResult, { status: "committed" });
  assert.equal(closed, 1);
  assert.deepEqual(reported, [closeError]);

  const flushError = new Error("disk full");
  const failPersistence = {
    async create() { return makeHandle({ flushError }); },
  } as unknown as SessionPersistence;
  const failResult = await createPersistedSession(failPersistence, { sessionId: "s-1", createdAt: 10 });
  assert.equal(failResult.status, "failed");
  if (failResult.status === "failed") assert.equal(failResult.error, flushError);
  assert.equal(closed, 2);
});

test("createPersistedSession 提交成功后尽力写入初始目录投影且隔离投影错误", async () => {
  const written: SessionProjectionRecord[] = [];
  const projectionErrors: unknown[] = [];
  const closeErrors: unknown[] = [];
  const projectionFailure = new Error("projection store unavailable");
  const makeHandle = (flushError?: Error): SessionHandle => ({
    id: "s-2",
    header: { sessionId: "s-2", createdAt: 20 },
    access: "write",
    inheritedEventCount: 0,
    bind() {},
    async read() { return []; },
    async append() {},
    async flush() { if (flushError) throw flushError; },
    async close() {},
  });

  const okStore: SessionProjectionStore = new (class extends SessionProjectionStore {
    async get() { return undefined; }
    async list() { return new Map<string, SessionProjectionRecord>(); }
    async put(record: SessionProjectionRecord) { written.push(record); }
  })();

  const okPersistence = {
    async create() { return makeHandle(); },
  } as unknown as SessionPersistence;

  const okResult = await createPersistedSession(
    okPersistence,
    { sessionId: "s-2", createdAt: 20 },
    {
      projectionStore: okStore,
      onProjectionError: (err) => { projectionErrors.push(err); },
      reportCloseError: (err) => { closeErrors.push(err); },
    },
  );
  assert.deepEqual(okResult, { status: "committed" });
  assert.deepEqual(written, [{
    sessionId: "s-2",
    eventCount: 0,
    inheritedEventCount: 0,
    metadata: { blank: true, lastPromptAt: null },
  }]);
  assert.equal(projectionErrors.length, 0);
  assert.equal(closeErrors.length, 0);

  const failingStore: SessionProjectionStore = new (class extends SessionProjectionStore {
    async get() { return undefined; }
    async list() { return new Map<string, SessionProjectionRecord>(); }
    async put() { throw projectionFailure; }
  })();

  const resilientResult = await createPersistedSession(
    okPersistence,
    { sessionId: "s-2", createdAt: 20 },
    {
      projectionStore: failingStore,
      onProjectionError: (err) => { projectionErrors.push(err); },
    },
  );
  assert.deepEqual(resilientResult, { status: "committed" });
  assert.deepEqual(projectionErrors, [projectionFailure]);

  const flushError = new Error("commit failed");
  const failPersistence = {
    async create() { return makeHandle(flushError); },
  } as unknown as SessionPersistence;
  const failResult = await createPersistedSession(
    failPersistence,
    { sessionId: "s-2", createdAt: 20 },
    { projectionStore: okStore },
  );
  assert.equal(failResult.status, "failed");
  if (failResult.status === "failed") assert.equal(failResult.error, flushError);
  assert.equal(written.length, 1);

  // onProjectionError 与 reportCloseError 同步抛错时，已提交的会话创建仍返回 committed
  const throwingClosePersistence = {
    async create() {
      return {
        ...makeHandle(),
        async close() { throw new Error("close failed"); },
      };
    },
  } as unknown as SessionPersistence;
  const callbackThrowResult = await createPersistedSession(
    throwingClosePersistence,
    { sessionId: "s-2", createdAt: 20 },
    {
      projectionStore: failingStore,
      onProjectionError: () => { throw new Error("onProjectionError exploded"); },
      reportCloseError: () => { throw new Error("reportCloseError exploded"); },
    },
  );
  assert.deepEqual(callbackThrowResult, { status: "committed" });
});
