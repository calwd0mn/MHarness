import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTestSqlite } from "../test-support/sqlite.ts";
import { AgentManager } from "./manager.ts";
import { SessionCommandController } from "../commands.ts";

test("维护任务保留返回值并与 prompt 共用准入", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-maintenance-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  const handle = await store.create({ sessionId: "s", createdAt: 1 });
  await handle.flush(); await handle.close();
  const manager = new AgentManager(store, async () => {});
  let release: (() => void) | undefined;
  try {
    const agent = await manager.load("s");
    const request = { requestId: "old", content: [{ type: "text" as const, text: "hello" }] };
    await agent.prompt(request);
    await agent.waitForIdle();
    const task: Promise<string> = agent.runMaintenance(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return "result";
    });
    assert.equal(agent.state, "maintenance");
    assert.deepEqual(await agent.prompt(request), { accepted: true });
    assert.deepEqual(await agent.prompt({ ...request, requestId: "new" }), { accepted: true });
    await assert.rejects(agent.runMaintenance(async () => {}), { code: "agent_busy" });
    let idle = false;
    const waiting = agent.waitForIdle().then(() => { idle = true; });
    await Promise.resolve();
    assert.equal(idle, false);
    release?.();
    assert.equal(await task, "result");
    await waiting;
    assert.equal(agent.state, "idle");
    assert.equal(agent.session.snapshot().events.filter((event) => event.type === "user/message").length, 2);
    const failure = new Error("maintenance");
    await assert.rejects(agent.runMaintenance(async () => { throw failure; }), (error) => error === failure);
    await agent.waitForIdle();
    agent.beginStop();
    await assert.rejects(agent.prompt({ ...request, requestId: "closed" }), { code: "agent_closed" });
    await assert.rejects(agent.runMaintenance(async () => {}), { code: "agent_closed" });
  } finally {
    release?.();
    await manager.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("继承的用户编号不占用子会话的受理编号", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-inherited-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  const handle = await store.create(
    { sessionId: "child", createdAt: 1, isSeeded: true, parentSession: "parent" },
    { inheritedEventCount: 1 },
  );
  await handle.append([
    { type: "user/message", seq: 0, time: 1, surfaceOp: "append", data: {
      id: "parent-user", turn: 1, requestId: "same", role: "user", source: { kind: "user" },
      content: [{ type: "text", text: "父会话消息" }],
    } },
    { type: "session/end-seed", seq: 1, time: 2, data: { inherited: true } },
  ]);
  await handle.close();
  let calls = 0;
  const manager = new AgentManager(store, async ({ session, turn, step }) => {
    await session.commit({ type: "step/start", data: { turn, step } });
    calls++;
    await session.commit({ type: "step/end", data: { turn, step } });
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  });
  try {
    const commands = new SessionCommandController(manager);
    await commands.prompt({ sessionId: "child", requestId: "same", content: [{ type: "text", text: "子会话消息" }] });
    const agent = manager.get("child");
    assert.ok(agent);
    await agent.waitForIdle();
    assert.equal(calls, 1);
    assert.equal(agent.session.snapshot().events.filter((event) => event.type === "user/message").length, 2);
    await commands.prompt({ sessionId: "child", requestId: "same", content: [{ type: "text", text: "重发" }] });
    assert.equal(calls, 1);
  } finally {
    await manager.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("并发受理去重、运行期排队和重启查重", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-test-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  const handle = await store.create({ sessionId: "s", createdAt: 1 });
  await handle.flush(); await handle.close();
  let calls = 0;
  let release: (() => void) | undefined;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const manager = new AgentManager(store, async ({ session, turn, step }) => {
    await session.commit({ type: "step/start", data: { turn, step } });
    calls++;
    entered();
    if (calls === 1) await new Promise<void>((resolve) => { release = resolve; });
    await session.commit({ type: "step/end", data: { turn, step } });
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  });
  const commands = new SessionCommandController(manager);
  const request = { sessionId: "s", requestId: "r", content: [{ type: "text" as const, text: "first" }] };
  try {
    assert.deepEqual(await Promise.all([commands.prompt(request), commands.prompt({ ...request, content: [{ type: "text", text: "other" }] })]), [{ accepted: true }, { accepted: true }]);
    await started;
    assert.equal(calls, 1);
    assert.deepEqual(await commands.prompt({ ...request, requestId: "new" }), { accepted: true });
    const agent = manager.get("s"); assert.ok(agent);
    assert.equal(agent.session.snapshot().events.filter((event) => event.type === "user/message").length, 1);
    release?.(); await agent.waitForIdle();
    await manager.close();
    const reopened = new AgentManager(store, async () => { calls++; });
    assert.deepEqual(await new SessionCommandController(reopened).prompt(request), { accepted: true });
    assert.equal(calls, 2);
    await reopened.close();
  } finally { release?.(); await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("单轨写入失败后不封锁新任务准入，底层恢复后后续 flush 按序落盘", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-fault-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  const handle = await store.create({ sessionId: "s", createdAt: 1 }); await handle.flush(); await handle.close();
  const manager = new AgentManager(store, async ({ session, turn, step }) => {
    await session.commit({ type: "step/start", data: { turn, step } });
    await session.commit({ type: "step/end", data: { turn, step } });
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  });
  const commands = new SessionCommandController(manager);
  const request = { sessionId: "s", requestId: "r", content: [{ type: "text" as const, text: "x" }] };
  try {
    await commands.prompt(request);
    const agent = manager.get("s"); assert.ok(agent); await agent.waitForIdle();
    assert.equal(agent.state, "idle");
    assert.deepEqual(await commands.prompt(request), { accepted: true });
    await commands.prompt({ ...request, requestId: "next" }); await agent.waitForIdle();
    const read = await store.open("s", "read"); assert.ok(read);
    assert.deepEqual(await read.read(), agent.session.snapshot().events);
    await read.close();
  } finally { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("加载通知同步连接观察，取消等待驱动退出并关闭释放写入权", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-close-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  const handle = await store.create({ sessionId: "s", createdAt: 1 }); await handle.flush(); await handle.close();
  let stopped = false;
  const manager = new AgentManager(store, async ({ session, turn, step, signal, publishStream }) => {
    await session.commit({ type: "step/start", data: { turn, step } });
    publishStream({ type: "assistant/start", attemptId: "a", turn, step });
    publishStream({ type: "assistant/chunk", attemptId: "a", time: 1, chunk: { type: "text-delta", index: 0, text: "x" } });
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    publishStream({ type: "assistant/end", attemptId: "a", turn, step, outcome: { kind: "abandoned" } });
    await session.commit({ type: "step/end", data: { turn, step } });
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "aborted", reason: "cancelled" } } });
    stopped = true;
  });
  const observations: string[] = [];
  manager.onLoaded((agent) => agent.onObservation((notice) => observations.push(notice.type === "assistant-stream" ? notice.frame.type : notice.type)));
  const commands = new SessionCommandController(manager);
  try {
    await assert.rejects(commands.cancel("s"), { code: "session/not-found" });
    await commands.prompt({ sessionId: "s", requestId: "r", content: [{ type: "text", text: "x" }] });
    const agent = manager.get("s"); assert.ok(agent);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(agent.snapshot().assistantStream.activeAttempt?.nextIndex, 1);
    assert.deepEqual(observations.slice(0, 7), ["event", "event", "event", "event", "event", "start", "chunk"]);
    await manager.close(); assert.equal(stopped, true);
    const next = await store.open("s", "write"); assert.ok(next); await next.close();
  } finally { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); }
});


test("加载失败不发布实例，释放写入权后可再次加载", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-load-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  const handle = await store.create({ sessionId: "s", createdAt: 1 }); await handle.flush(); await handle.close();
  let fail = true;
  const manager = new AgentManager({
    create: (header, options) => store.create(header, options),
    open: async (id, access) => {
      const opened = await store.open(id, access);
      if (!opened) return undefined;
      return {
        id: opened.id, header: opened.header, access: opened.access,
        inheritedEventCount: opened.inheritedEventCount,
        bind: (session, options) => {
          if (fail) throw new Error("bind failed");
          opened.bind(session, options);
        },
        read: (offset, length) => opened.read(offset, length),
        append: (events) => opened.append(events),
        flush: () => opened.flush(),
        close: () => opened.close(),
      };
    },
  }, async () => {});
  try {
    await assert.rejects(manager.load("s"), /bind failed/);
    assert.equal(manager.get("s"), undefined);
    fail = false;
    assert.ok(await manager.load("s"));
  } finally { await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("关闭同时取消所有会话，不等待较慢会话退出", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-close-all-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  for (const id of ["a", "b"]) {
    const handle = await store.create({ sessionId: id, createdAt: 1 });
    await handle.flush();
    await handle.close();
  }
  let releaseA: (() => void) | undefined;
  const cancelled: string[] = [];
  const manager = new AgentManager(store, async ({ session, signal }) => {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
      cancelled.push(session.header.sessionId);
      if (session.header.sessionId === "a") releaseA = resolve;
      else resolve();
    }, { once: true }));
  });
  const commands = new SessionCommandController(manager);
  try {
    for (const sessionId of ["a", "b"]) {
      await commands.prompt({ sessionId, requestId: "r", content: [{ type: "text", text: "x" }] });
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    const closing = manager.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(cancelled, ["a", "b"]);
    releaseA?.();
    await closing;
  } finally {
    releaseA?.();
    await manager.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("驱动异常后仅在修复并提交遗留范围后开放新 Turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-repair-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  const handle = await store.create({ sessionId: "s", createdAt: 1 });
  await handle.flush();
  await handle.close();
  let release: (() => void) | undefined;
  let entered = () => {};
  const manager = new AgentManager(store, async ({ session, turn, step }) => {
    await session.commit({ type: "step/start", data: { turn, step } });
    await new Promise<void>((resolve) => { release = resolve; entered(); });
    await session.commit({ type: "step/end", data: { turn, step } });
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "error", error: { code: "UNKNOWN", message: "driver failed" } } } });
    throw new Error("driver failed");
  });
  const commands = new SessionCommandController(manager);
  try {
    const request = { sessionId: "s", requestId: "first", content: [{ type: "text" as const, text: "x" }] };
    const firstEntered = new Promise<void>((resolve) => { entered = resolve; });
    await commands.prompt(request);
    const agent = manager.get("s");
    assert.ok(agent);
    await firstEntered;
    release?.();
    await agent.waitForIdle();
    const events = agent.session.snapshot().events;
    assert.deepEqual(events.slice(-2).map((event) => event.type), ["step/end", "turn/end"]);
    const persisted = await store.open("s", "read");
    assert.ok(persisted);
    assert.deepEqual(await persisted.read(), events);
    await persisted.close();
    const secondEntered = new Promise<void>((resolve) => { entered = resolve; });
    await commands.prompt({ ...request, requestId: "second" });
    await secondEntered;
    const types = agent.session.snapshot().events.map((event) => event.type);
    assert.ok(types.indexOf("turn/end") < types.lastIndexOf("turn/start"));
    release?.();
    await agent.waitForIdle();
  } finally {
    release?.();
    await manager.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("关闭等待加载期间汇总句柄释放失败", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-load-close-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  const prepared = await store.create({ sessionId: "s", createdAt: 1 });
  await prepared.flush();
  await prepared.close();
  let unblock: (() => void) | undefined;
  let opened: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => { opened = resolve; });
  const manager = new AgentManager({
    create: (header, options) => store.create(header, options),
    open: async (id, access) => {
      const handle = await store.open(id, access);
      assert.ok(handle);
      opened?.();
      await new Promise<void>((resolve) => { unblock = resolve; });
      return {
        id: handle.id, header: handle.header, access: handle.access,
        inheritedEventCount: handle.inheritedEventCount,
        bind: () => {},
        read: (offset, length) => handle.read(offset, length),
        append: (events) => handle.append(events),
        flush: () => handle.flush(),
        close: async () => { await handle.close(); throw new Error("close failed"); },
      };
    },
  }, async () => {});
  try {
    const loading = manager.load("s");
    const observedLoad = loading.catch((error: unknown) => error);
    await entered;
    const closing = manager.close();
    unblock?.();
    await assert.rejects(closing, (error: unknown) => error instanceof AggregateError
      && error.errors.some((item: unknown) => item instanceof Error && item.message === "close failed"));
    assert.ok(await observedLoad instanceof Error);
  } finally {
    unblock?.();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("等待加载时立即观察停止失败，避免未处理拒绝", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-stop-fail-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  for (const id of ["a", "b"]) {
    const handle = await store.create({ sessionId: id, createdAt: 1 });
    await handle.flush();
    await handle.close();
  }
  let rejectFlush: ((error: Error) => void) | undefined;
  let unblockLoad: (() => void) | undefined;
  let loadingEntered: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => { loadingEntered = resolve; });
  const manager = new AgentManager({
    create: (header, options) => store.create(header, options),
    open: async (id, access) => {
      const handle = await store.open(id, access);
      if (id === "b") {
        loadingEntered?.();
        await new Promise<void>((resolve) => { unblockLoad = resolve; });
      }
      if (!handle) return undefined;
      return {
        id: handle.id, header: handle.header, access: handle.access,
        inheritedEventCount: handle.inheritedEventCount,
        bind: () => {},
        read: (offset, length) => handle.read(offset, length),
        append: (events) => handle.append(events),
        flush: () => handle.flush(),
        close: async () => {
          await handle.close();
          if (id === "a") await new Promise<void>((_resolve, reject) => { rejectFlush = reject; });
        },
      };
    },
  }, async () => {});
  try {
    await manager.load("a");
    const loading = manager.load("b").catch((error: unknown) => error);
    await entered;
    const closing = manager.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    unblockLoad?.();
    await loading;
    await new Promise<void>((resolve) => setImmediate(resolve));
    rejectFlush?.(new Error("flush failed"));
    await assert.rejects(closing, (error: unknown) => error instanceof AggregateError
      && error.errors.some((item: unknown) => item instanceof Error && item.message === "flush failed"));
  } finally {
    unblockLoad?.();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("AgentManager 向 handle.bind 透传 projectionStore、onProjectionError 及 initialCommit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-bind-options-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  const seed = await store.create({ sessionId: "parent", createdAt: 1 });
  await seed.append([
    { seq: 0, time: 2, type: "turn/start", data: { turn: 1 } },
    { seq: 1, time: 3, type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
  ]);
  await seed.close();

  const onProjectionError = (_error: unknown) => {};
  const recorded: Array<{ sessionId: string; options?: import("@mharness/session/server").SessionHandleBindOptions }> = [];
  const wrap = (handle: import("@mharness/session/server").SessionHandle): import("@mharness/session/server").SessionHandle => ({
    id: handle.id,
    header: handle.header,
    access: handle.access,
    inheritedEventCount: handle.inheritedEventCount,
    bind: (session, options) => {
      recorded.push({ sessionId: session.header.sessionId, options });
      handle.bind(session, options);
    },
    read: (offset, length) => handle.read(offset, length),
    append: (events) => handle.append(events),
    flush: () => handle.flush(),
    close: () => handle.close(),
  });

  const manager = new AgentManager({
    create: async (header, options) => wrap(await store.create(header, options)),
    open: async (id, access) => {
      const handle = await store.open(id, access);
      return handle ? wrap(handle) : undefined;
    },
  }, async () => {}, { projectionStore: db.projectionStore, onProjectionError });

  try {
    await manager.load("parent");
    await manager.initializeFork(
      { sessionId: "child", createdAt: 10, isSeeded: true, parentSession: "parent" },
      async () => manager.readForkSource("parent"),
    );

    assert.equal(recorded.length, 2);
    assert.equal(recorded[0]?.sessionId, "parent");
    assert.equal(recorded[0]?.options?.projectionStore, db.projectionStore);
    assert.equal(recorded[0]?.options?.onProjectionError, onProjectionError);
    assert.equal(recorded[0]?.options?.initialCommit, false);

    assert.equal(recorded[1]?.sessionId, "child");
    assert.equal(recorded[1]?.options?.projectionStore, db.projectionStore);
    assert.equal(recorded[1]?.options?.onProjectionError, onProjectionError);
    assert.equal(recorded[1]?.options?.initialCommit, true);
  } finally {
    await manager.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("publishCreatedEmptySession 经 session/created 广播空会话、不驻留 Agent 且在监听抛错时仍释放内存引用", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-publish-empty-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const manager = new AgentManager(db.persistence, async () => {});
  const seen: Array<{ id: string; createdAt: number; blank: boolean }> = [];
  const offOk = manager.onSessionCreated((session) => {
    seen.push({
      id: session.header.sessionId,
      createdAt: session.header.createdAt,
      blank: session.listMetadata.blank,
    });
  });

  try {
    const header = { sessionId: "empty-1", createdAt: 123 };
    manager.publishCreatedEmptySession(header);
    assert.deepEqual(seen, [{ id: "empty-1", createdAt: 123, blank: true }]);
    assert.equal(manager.get("empty-1"), undefined);

    // 内存引用已释放，同 ID 再次发布不会报会话已存在冲突。
    manager.publishCreatedEmptySession(header);
    assert.equal(seen.length, 2);
    assert.equal(manager.get("empty-1"), undefined);

    // 监听器抛错时也必须在 finally 中释放内存引用。
    const offThrow = manager.onSessionCreated(() => {
      throw new Error("listener boom");
    });
    const origError = console.error;
    console.error = () => {};
    try {
      manager.publishCreatedEmptySession({ sessionId: "empty-2", createdAt: 456 });
    } finally {
      console.error = origError;
      offThrow();
    }
    assert.equal(manager.get("empty-2"), undefined);
    manager.publishCreatedEmptySession({ sessionId: "empty-2", createdAt: 456 });
    assert.equal(seen.at(-1)?.id, "empty-2");
    assert.equal(manager.get("empty-2"), undefined);
  } finally {
    offOk();
    await manager.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("evict 期间并发 load 等待旧写句柄释放后再重新打开，不触发所有权冲突", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-evict-load-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  const prepared = await store.create({ sessionId: "s", createdAt: 1 });
  await prepared.flush();
  await prepared.close();

  let openWriteCalls = 0;
  let closeStarted!: () => void;
  const closeEntered = new Promise<void>((resolve) => { closeStarted = resolve; });
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
  let firstHandleClosed = false;

  const manager = new AgentManager({
    create: (header, options) => store.create(header, options),
    open: async (id, access) => {
      if (access === "write") {
        openWriteCalls++;
        if (openWriteCalls === 2) {
          assert.equal(firstHandleClosed, true, "第二次 open(write) 必须等待旧写句柄 close 完成");
        }
      }
      const handle = await store.open(id, access);
      if (!handle) return undefined;
      if (access === "write" && openWriteCalls === 1) {
        return {
          id: handle.id,
          header: handle.header,
          access: handle.access,
          inheritedEventCount: handle.inheritedEventCount,
          bind: (session, options) => handle.bind(session, options),
          read: (offset, length) => handle.read(offset, length),
          append: (events) => handle.append(events),
          flush: () => handle.flush(),
          close: async () => {
            closeStarted();
            await closeGate;
            await handle.close();
            firstHandleClosed = true;
          },
        };
      }
      return handle;
    },
  }, async () => {});

  try {
    const first = await manager.load("s");
    assert.equal(openWriteCalls, 1);

    const evicting = manager.evict("s", first);
    // 同步摘除，立即让冷查询可见。
    assert.equal(manager.get("s"), undefined);
    await closeEntered;

    // 驱逐释放旧句柄期间并发 load，须等待旧句柄关闭后再 open("write")。
    const reloading = manager.load("s");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(openWriteCalls, 1);

    releaseClose();
    await evicting;
    const second = await reloading;
    assert.notEqual(second, first);
    assert.equal(openWriteCalls, 2);
    assert.equal(manager.get("s"), second);
  } finally {
    releaseClose?.();
    await manager.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("AgentManager.close() 等待在途 evict() 释放旧写句柄后再返回", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-evict-close-"));
  const db = await openTestSqlite(join(dir, "db.sqlite"));
  const store = db.persistence;
  const seed = await store.create({ sessionId: "s", createdAt: 1 });
  await seed.flush();
  await seed.close();

  let releaseClose!: () => void;
  let closeStarted!: () => void;
  const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
  const closeEntered = new Promise<void>((resolve) => { closeStarted = resolve; });
  let handleClosed = false;

  const manager = new AgentManager({
    create: (header, options) => store.create(header, options),
    open: async (id, access) => {
      const handle = await store.open(id, access);
      if (!handle) return undefined;
      return {
        id: handle.id,
        header: handle.header,
        access: handle.access,
        inheritedEventCount: handle.inheritedEventCount,
        bind: (session, options) => handle.bind(session, options),
        read: (offset, length) => handle.read(offset, length),
        append: (events) => handle.append(events),
        flush: () => handle.flush(),
        close: async () => {
          closeStarted();
          await closeGate;
          await handle.close();
          handleClosed = true;
        },
      };
    },
  }, async () => {});

  try {
    const agent = await manager.load("s");
    const evicting = manager.evict("s", agent);
    await closeEntered;

    let managerClosed = false;
    const closing = manager.close().then(() => { managerClosed = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(managerClosed, false);
    assert.equal(handleClosed, false);

    releaseClose();
    await Promise.all([evicting, closing]);
    assert.equal(handleClosed, true);
    assert.equal(managerClosed, true);
  } finally {
    releaseClose?.();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
