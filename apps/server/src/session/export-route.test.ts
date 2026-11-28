import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import {
  importSessionJsonl,
  MemorySessionPersistence,
  Session,
  type SessionAccess,
  type SessionEvent,
  type SessionHeader,
} from "@mharness/session/server";
import { AgentManager } from "../agent/manager.ts";
import { openTestSqlite } from "../test-support/sqlite.ts";
import { SessionDirectory } from "./directory.ts";
import { registerSessionRoutes } from "./routes.ts";

function buildForkedUnclosedSession(sessionId: string): {
  header: SessionHeader;
  inheritedEventCount: number;
  events: readonly SessionEvent[];
} {
  const parent = new Session({ sessionId: "parent-session", createdAt: 100 });
  parent.append({ type: "turn/start", time: 101, data: { turn: 1 } });
  parent.append({
    type: "user/message",
    time: 102,
    surfaceOp: "append",
    data: {
      id: "u-1",
      role: "user",
      content: [{ type: "text", text: "hello" }],
      source: { kind: "user" },
      turn: 1,
      requestId: "req-parent-1",
    },
  });
  parent.append({ type: "step/start", time: 103, data: { turn: 1, step: 1 } });
  parent.append({
    type: "assistant/message",
    time: 104,
    surfaceOp: "append",
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "a-1",
        role: "assistant",
        source: { provider: "mock", model: "mock-1" },
        content: [{ type: "tool-call", id: "call-1", name: "read_file", arguments: '{"path":"README.md"}' }],
      },
      finishReason: { kind: "tool_calls" },
      stream: [],
      includeInModelContext: true,
    },
  });
  const toolCallEvent = parent.append({
    type: "tool/call",
    time: 105,
    data: { turn: 1, step: 1, callId: "call-1", name: "read_file", arguments: '{"path":"README.md"}' },
  });
  parent.append({
    type: "tool/result",
    time: 106,
    surfaceOp: "append",
    sourceEventSeqs: [toolCallEvent.seq],
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "tr-1",
        role: "user",
        source: { kind: "tool", callId: "call-1" },
        content: [{ type: "tool-result", toolCallId: "call-1", isError: false, content: [{ type: "text", text: "ok" }] }],
      },
    },
  });
  parent.append({ type: "step/end", time: 107, data: { turn: 1, step: 1 } });
  parent.append({ type: "turn/end", time: 108, data: { turn: 1, reason: { kind: "completed" } } });

  const forked = new Session(
    { sessionId, createdAt: 200, isSeeded: true, parentSession: "parent-session" },
    { seed: { kind: "fork", events: parent.snapshot().events } },
  );
  // 模拟进程崩溃前未闭合的 Turn + 已调度未返回结果的 Tool 调用
  forked.append({ type: "turn/start", time: 201, data: { turn: 2 } });
  forked.append({
    type: "user/message",
    time: 202,
    surfaceOp: "append",
    data: {
      id: "u-2",
      role: "user",
      content: [{ type: "text", text: "continue" }],
      source: { kind: "user" },
      turn: 2,
      requestId: "req-child-1",
    },
  });
  forked.append({ type: "step/start", time: 203, data: { turn: 2, step: 1 } });
  forked.append({
    type: "assistant/message",
    time: 204,
    surfaceOp: "append",
    data: {
      turn: 2,
      step: 1,
      message: {
        id: "a-2",
        role: "assistant",
        source: { provider: "mock", model: "mock-1" },
        content: [{ type: "tool-call", id: "call-2", name: "run_cmd", arguments: '{"cmd":"ls"}' }],
      },
      finishReason: { kind: "tool_calls" },
      stream: [],
      includeInModelContext: true,
    },
  });
  forked.append({
    type: "tool/call",
    time: 205,
    data: { turn: 2, step: 1, callId: "call-2", name: "run_cmd", arguments: '{"cmd":"ls"}' },
  });

  return {
    header: forked.header,
    inheritedEventCount: forked.inheritedEventCount,
    events: forked.snapshot().events,
  };
}

test("GET /api/sessions/:sessionId/export 返回规范响应头并无损往返物理已提交前缀", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-export-route-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const persistence = db.persistence;
  const manager = new AgentManager(persistence, async () => {}, { projectionStore: db.projectionStore });
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await manager.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  registerSessionRoutes(
    app,
    "/api/sessions",
    persistence,
    { prompt: async () => ({ accepted: true }), cancel: async () => ({ accept: true }) },
    manager,
    () => new SessionDirectory(),
    { projectionStore: db.projectionStore },
  );

  const sessionId = "sess-export-01";
  const built = buildForkedUnclosedSession(sessionId);
  const writeHandle = await persistence.create(built.header, { inheritedEventCount: built.inheritedEventCount });
  try {
    await writeHandle.append(built.events);
  } finally {
    await writeHandle.close();
  }

  const beforeStat = await persistence.stat(sessionId);
  assert.ok(beforeStat);

  const response = await app.inject({
    method: "GET",
    url: `/api/sessions/${sessionId}/export`,
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-type"], "application/x-ndjson; charset=utf-8");
  assert.equal(response.headers["content-disposition"], `attachment; filename="session-${sessionId}.jsonl"`);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.ok(response.body.endsWith("\n"));

  const lines = response.body.slice(0, -1).split("\n");
  assert.equal(lines.length, 1 + built.events.length);
  assert.deepEqual(JSON.parse(lines[0]!), {
    type: "session/header",
    version: 1,
    header: built.header,
    inheritedEventCount: built.inheritedEventCount,
  });

  // 无损导入到全新的 MemorySessionPersistence
  const freshPersistence = new MemorySessionPersistence();
  const importedStat = await importSessionJsonl(freshPersistence, response.body);
  assert.deepEqual(importedStat.header, beforeStat.header);
  assert.equal(importedStat.inheritedEventCount, beforeStat.inheritedEventCount);
  assert.equal(importedStat.eventCount, beforeStat.eventCount);

  const importedHandle = await freshPersistence.open(sessionId, "read");
  assert.ok(importedHandle);
  try {
    const importedEvents = await importedHandle.read();
    assert.deepEqual(importedEvents, built.events);
  } finally {
    await importedHandle.close();
  }

  // 不加载 Agent，不修改原数据库（不合成恢复收尾事件）
  assert.equal(manager.get(sessionId), undefined);
  const afterStat = await persistence.stat(sessionId);
  assert.deepEqual(afterStat, beforeStat);
});

test("GET /api/sessions/:sessionId/export 对特殊字符 sessionId 清洗附件文件名且不报错", async (t) => {
  const persistence = new MemorySessionPersistence();
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await persistence.close();
  });

  registerSessionRoutes(
    app,
    "/api/sessions",
    persistence,
    { prompt: async () => ({ accepted: true }), cancel: async () => ({ accept: true }) },
    { get: () => undefined, onLoaded: () => () => {} },
    () => new SessionDirectory(),
  );

  const specialId = '会话 "a" 1';
  const handle = await persistence.create({ sessionId: specialId, createdAt: 500 });
  try {
    await handle.flush();
  } finally {
    await handle.close();
  }

  const response = await app.inject({
    method: "GET",
    url: `/api/sessions/${encodeURIComponent(specialId)}/export`,
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-type"], "application/x-ndjson; charset=utf-8");
  assert.equal(response.headers["content-disposition"], 'attachment; filename="session-____a__1.jsonl"');
  assert.equal(response.headers["cache-control"], "no-store");

  const imported = await importSessionJsonl(new MemorySessionPersistence(), response.body);
  assert.equal(imported.header.sessionId, specialId);
  assert.equal(imported.eventCount, 0);
});

test("GET /api/sessions/:sessionId/export 对非法参数返回 400 且不输出 NDJSON", async (t) => {
  const persistence = new MemorySessionPersistence();
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await persistence.close();
  });

  registerSessionRoutes(
    app,
    "/api/sessions",
    persistence,
    { prompt: async () => ({ accepted: true }), cancel: async () => ({ accept: true }) },
    { get: () => undefined, onLoaded: () => () => {} },
    () => new SessionDirectory(),
  );

  const response = await app.inject({
    method: "GET",
    url: "/api/sessions/bad%00id/export",
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.json(), { code: "invalid_request" });
  assert.ok(!String(response.headers["content-type"] ?? "").includes("application/x-ndjson"));
});

test("GET /api/sessions/:sessionId/export 对不存在的会话返回 404 且不输出部分 NDJSON", async (t) => {
  const persistence = new MemorySessionPersistence();
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await persistence.close();
  });

  registerSessionRoutes(
    app,
    "/api/sessions",
    persistence,
    { prompt: async () => ({ accepted: true }), cancel: async () => ({ accept: true }) },
    { get: () => undefined, onLoaded: () => () => {} },
    () => new SessionDirectory(),
  );

  const response = await app.inject({
    method: "GET",
    url: "/api/sessions/missing-session/export",
  });

  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.json(), { code: "session_not_found" });
  assert.ok(!String(response.headers["content-type"] ?? "").includes("application/x-ndjson"));
});

test("GET /api/sessions/:sessionId/export 在正常完成与客户端提前中断时均释放读句柄", async (t) => {
  const persistence = new MemorySessionPersistence();
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await persistence.close();
  });

  // 写入超过 1 批（> 500 条）事件，确保流式导出跨越多个批次
  const sessionId = "sess-handle-release";
  const session = new Session({ sessionId, createdAt: 1000 });
  for (let i = 1; i <= 260; i++) {
    session.append({ type: "turn/start", time: 1001 + i * 2, data: { turn: i } });
    session.append({ type: "turn/end", time: 1002 + i * 2, data: { turn: i, reason: { kind: "completed" } } });
  }
  const writer = await persistence.create(session.header);
  try {
    await writer.append(session.snapshot().events);
  } finally {
    await writer.close();
  }

  let openCount = 0;
  let closeCount = 0;
  let closeSignal: (() => void) | undefined;
  let releaseSecondBatch: (() => void) | undefined;
  let blockSecondBatch = false;

  const originalOpen = persistence.open.bind(persistence);
  t.mock.method(persistence, "open", async (id: string, access: SessionAccess) => {
    const handle = await originalOpen(id, access);
    if (!handle || access !== "read") return handle;
    openCount += 1;
    const originalRead = handle.read.bind(handle);
    const originalClose = handle.close.bind(handle);
    let readCalls = 0;
    t.mock.method(handle, "read", async (offset?: number, count?: number) => {
      readCalls += 1;
      if (blockSecondBatch && readCalls === 2) {
        await new Promise<void>((resolve) => {
          releaseSecondBatch = resolve;
        });
      }
      return originalRead(offset, count);
    });
    t.mock.method(handle, "close", async () => {
      closeCount += 1;
      try {
        await originalClose();
      } finally {
        closeSignal?.();
      }
    });
    return handle;
  });

  registerSessionRoutes(
    app,
    "/api/sessions",
    persistence,
    { prompt: async () => ({ accepted: true }), cancel: async () => ({ accept: true }) },
    { get: () => undefined, onLoaded: () => () => {} },
    () => new SessionDirectory(),
  );

  // 1. 正常完成导出 -> 读句柄打开 1 次、关闭 1 次
  const okRes = await app.inject({
    method: "GET",
    url: `/api/sessions/${sessionId}/export`,
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(openCount, 1);
  assert.equal(closeCount, 1);

  // 2. 客户端在流传输中途断开连接 -> 读句柄仍须被关闭释放
  blockSecondBatch = true;
  const closedPromise = new Promise<void>((resolve) => {
    closeSignal = resolve;
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve, reject) => {
    const req = http.get(`${address}/api/sessions/${sessionId}/export`, (res) => {
      assert.equal(res.statusCode, 200);
      res.once("data", () => {
        res.destroy();
        req.destroy();
        resolve();
      });
    });
    req.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ECONNRESET") {
        resolve();
        return;
      }
      reject(err);
    });
  });

  // 清除阻塞标志并放行可能已在途的第二批读取，避免留下未决 Promise
  blockSecondBatch = false;
  releaseSecondBatch?.();
  await closedPromise;

  assert.equal(openCount, 2);
  assert.equal(closeCount, 2);
});

test("GET /api/sessions/:sessionId/export 在流中途读错与 app.close 停机时均释放读句柄且不挂起", async (t) => {
  const persistence = new MemorySessionPersistence();
  const app = Fastify();
  t.after(async () => {
    await persistence.close();
  });

  const sessionId = "sess-shutdown-and-error";
  const session = new Session({ sessionId, createdAt: 1000 });
  for (let i = 1; i <= 260; i++) {
    session.append({ type: "turn/start", time: 1001 + i * 2, data: { turn: i } });
    session.append({ type: "turn/end", time: 1002 + i * 2, data: { turn: i, reason: { kind: "completed" } } });
  }
  const writer = await persistence.create(session.header);
  try {
    await writer.append(session.snapshot().events);
  } finally {
    await writer.close();
  }

  let mode: "fail-batch-2" | "stall-batch-2" = "fail-batch-2";
  let closeCount = 0;
  let closeSignal: (() => void) | undefined;
  let batch2Entered: (() => void) | undefined;
  let releaseBatch2: (() => void) | undefined;

  const originalOpen = persistence.open.bind(persistence);
  t.mock.method(persistence, "open", async (id: string, access: SessionAccess) => {
    const handle = await originalOpen(id, access);
    if (!handle || access !== "read") return handle;
    const originalRead = handle.read.bind(handle);
    const originalClose = handle.close.bind(handle);
    let readCalls = 0;
    t.mock.method(handle, "read", async (offset?: number, count?: number) => {
      readCalls += 1;
      if (readCalls === 2) {
        if (mode === "fail-batch-2") throw new Error("injected read failure");
        batch2Entered?.();
        await new Promise<void>((resolve) => {
          releaseBatch2 = resolve;
        });
      }
      return originalRead(offset, count);
    });
    t.mock.method(handle, "close", async () => {
      closeCount += 1;
      try {
        await originalClose();
      } finally {
        closeSignal?.();
      }
    });
    return handle;
  });

  registerSessionRoutes(
    app,
    "/api/sessions",
    persistence,
    { prompt: async () => ({ accepted: true }), cancel: async () => ({ accept: true }) },
    { get: () => undefined, onLoaded: () => () => {} },
    () => new SessionDirectory(),
  );

  // 1. 流中途 handle.read() 抛错 -> 读句柄仍精确释放一次
  const errorClosed = new Promise<void>((resolve) => {
    closeSignal = resolve;
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => {
    const req = http.get(`${address}/api/sessions/${sessionId}/export`, (res) => {
      res.on("data", () => {});
      res.on("end", () => resolve());
      res.on("close", () => resolve());
      res.on("error", () => resolve());
    });
    req.on("error", () => resolve());
  });
  await errorClosed;
  assert.equal(closeCount, 1);

  // 2. 导出流停滞期间调用 app.close() -> preClose 主动中断连接，停机不挂起且释放读句柄
  mode = "stall-batch-2";
  const stalled = new Promise<void>((resolve) => {
    batch2Entered = resolve;
  });
  const shutdownClosed = new Promise<void>((resolve) => {
    closeSignal = resolve;
  });
  const clientDone = new Promise<void>((resolve) => {
    const req = http.get(`${address}/api/sessions/${sessionId}/export`, (res) => {
      res.on("data", () => {});
      res.on("close", () => resolve());
      res.on("error", () => resolve());
    });
    req.on("error", () => resolve());
  });
  await stalled;
  const closing = app.close();
  releaseBatch2?.();
  await Promise.all([closing, shutdownClosed, clientDone]);
  assert.equal(closeCount, 2);
});
