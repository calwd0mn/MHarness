import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemorySessionPersistence, Session, type SessionPersistence } from "@mharness/session/server";
import { openTestSqlite } from "../test-support/sqlite.ts";
import { ColdFollowCache } from "./cold-follow-cache.ts";

test("ColdFollowCache 按 (sessionId, revision) 命中缓存并在 revision 推进后失效", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mh-cold-cache-hit-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  t.after(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const handle = await db.persistence.create({ sessionId: "s1", createdAt: 1 });
  await handle.append([
    { type: "turn/start", seq: 0, time: 10, data: { turn: 1 } },
  ]);
  await handle.close();

  const openSpy = t.mock.method(db.persistence, "open");
  const cache = new ColdFollowCache(4);

  const first = await cache.read(db.persistence, "s1");
  assert.ok(first);
  assert.equal(first.cursor, 1);
  assert.deepEqual(first.records.map((r) => r.event.type), ["turn/start", "turn/end"]);
  assert.equal(openSpy.mock.callCount(), 1);
  assert.equal(openSpy.mock.calls[0]?.arguments[1], "read");

  // 同 revision 第二次读取命中缓存，不再打开只读句柄
  const second = await cache.read(db.persistence, "s1");
  assert.strictEqual(second, first);
  assert.equal(openSpy.mock.callCount(), 1);

  // 数据库物理前缀未被修改（0 DB writes）
  const statBefore = await db.persistence.stat("s1");
  assert.equal(statBefore?.eventCount, 1);

  // 追加新事件推进 revision 后缓存失效，重新读取并投影
  const writer = await db.persistence.open("s1", "write");
  assert.ok(writer);
  await writer.append([{ type: "step/start", seq: 1, time: 20, data: { turn: 1, step: 1 } }]);
  await writer.close();

  const third = await cache.read(db.persistence, "s1");
  assert.ok(third);
  assert.equal(third.cursor, 3);
  assert.deepEqual(third.records.map((r) => r.event.type), ["turn/start", "step/start", "step/end", "turn/end"]);
  assert.equal(openSpy.mock.callCount(), 3); // 1 read + 1 write + 1 read
});

test("ColdFollowCache 对不存在的会话返回 undefined", async () => {
  const persistence = new MemorySessionPersistence();
  const cache = new ColdFollowCache(4);
  assert.equal(await cache.read(persistence, "missing"), undefined);
});

test("ColdFollowCache 超过容量时按 LRU 淘汰最久未使用的条目", async (t) => {
  const persistence = new MemorySessionPersistence();
  for (const id of ["s1", "s2", "s3"]) {
    const h = await persistence.create({ sessionId: id, createdAt: 1 });
    await h.flush();
    await h.close();
  }

  const openSpy = t.mock.method(persistence, "open");
  const cache = new ColdFollowCache(2);

  await cache.read(persistence, "s1"); // cache: [s1]
  await cache.read(persistence, "s2"); // cache: [s1, s2]
  assert.equal(openSpy.mock.callCount(), 2);

  // 访问 s1 刷新其 LRU 顺序 -> cache: [s2, s1]
  await cache.read(persistence, "s1");
  assert.equal(openSpy.mock.callCount(), 2);

  // 访问 s3 淘汰 s2 -> cache: [s1, s3]
  await cache.read(persistence, "s3");
  assert.equal(openSpy.mock.callCount(), 3);

  // s1 仍在缓存中
  await cache.read(persistence, "s1");
  assert.equal(openSpy.mock.callCount(), 3);

  // s2 已被淘汰，需要重新打开读取
  await cache.read(persistence, "s2");
  assert.equal(openSpy.mock.callCount(), 4);
});

test("ColdFollowCache 检测到 stat 与 read 间并发写入时跳过缓存以防旧 revision 污染", async () => {
  const persistence = new MemorySessionPersistence();
  const h = await persistence.create({ sessionId: "race", createdAt: 1 });
  await h.append([{ type: "turn/start", seq: 0, time: 10, data: { turn: 1 } }]);
  await h.close();

  const staleStat = await persistence.stat("race");
  assert.ok(staleStat);
  assert.equal(staleStat.eventCount, 1);

  // 并发写入推进真实日志到 2 条，但包装层首次 stat 仍返回旧 stat
  const writer = await persistence.open("race", "write");
  assert.ok(writer);
  await writer.append([{ type: "turn/end", seq: 1, time: 20, data: { turn: 1, reason: { kind: "completed" } } }]);
  await writer.close();

  let openCalls = 0;
  const wrapped: Pick<SessionPersistence, "stat" | "open"> = {
    async stat() {
      return staleStat;
    },
    async open(id, access) {
      openCalls++;
      return persistence.open(id, access);
    },
  };

  const cache = new ColdFollowCache(4);
  const first = await cache.read(wrapped, "race");
  assert.ok(first);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.records), true);
  assert.equal(first.cursor, 1);
  assert.deepEqual(first.records.map((r) => r.event.type), ["turn/start", "turn/end"]);
  assert.equal(openCalls, 1);

  // 因为首次读取的物理事件数 (2) !== staleStat.eventCount (1)，未写入旧 revision 缓存，第二次仍重新打开
  const second = await cache.read(wrapped, "race");
  assert.ok(second);
  assert.equal(openCalls, 2);
});

test("ColdFollowCache 拒绝非法容量参数", () => {
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new ColdFollowCache(invalid), RangeError);
  }
});

test("ColdFollowCache 遇到前缀完整性错误时关闭只读句柄并向上抛出异常", async () => {
  const persistence = new MemorySessionPersistence();
  const session = new Session({ sessionId: "corrupt", createdAt: 1 });
  const h = await persistence.create(session.header);
  // 写入一条引用未声明工具调用的 tool/result，触发 recovery 完整性故障
  await h.append([
    { type: "turn/start", seq: 0, time: 10, data: { turn: 1 } },
    { type: "step/start", seq: 1, time: 11, data: { turn: 1, step: 1 } },
    {
      type: "tool/result",
      seq: 2,
      time: 12,
      surfaceOp: "append",
      sourceEventSeqs: [1],
      data: {
        turn: 1,
        step: 1,
        message: {
          id: "orphan-result",
          role: "user",
          source: { kind: "tool", callId: "undeclared-call" },
          content: [{ type: "tool-result", toolCallId: "undeclared-call", isError: true, content: [{ type: "text", text: "err" }] }],
        },
        error: { name: "ToolError", code: "ERR" },
      },
    },
  ]);
  await h.close();

  let closed = false;
  const wrapped: Pick<SessionPersistence, "stat" | "open"> = {
    stat: (id) => persistence.stat(id),
    async open(id, access) {
      const handle = await persistence.open(id, access);
      if (!handle) return undefined;
      return new Proxy(handle, {
        get(target, prop) {
          if (prop === "close") {
            return async () => {
              closed = true;
              await target.close();
            };
          }
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };

  const cache = new ColdFollowCache(4);
  await assert.rejects(() => cache.read(wrapped, "corrupt"));
  assert.equal(closed, true);
});
