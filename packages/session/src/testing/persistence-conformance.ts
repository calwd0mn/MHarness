import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { SessionAppendInput } from "../events.ts";
import { OwnershipConflictError, type SessionPersistence } from "../persistence.ts";
import { Session, type SessionHeader } from "../session.ts";

export type SessionPersistenceFactory = () => SessionPersistence | Promise<SessionPersistence>;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const turnStart = (turn: number, time = 10): SessionAppendInput => ({
  type: "turn/start",
  time,
  data: { turn },
});

const turnEnd = (turn: number, time = 20): SessionAppendInput => ({
  type: "turn/end",
  time,
  data: { turn, reason: { kind: "completed" } },
});

const userMsg = (id: string, turn: number, time = 11): SessionAppendInput => ({
  type: "user/message",
  time,
  surfaceOp: "append",
  data: {
    id,
    role: "user",
    source: { kind: "user" },
    turn,
    requestId: `req-${id}`,
    content: [{ type: "text", text: `hello ${id}` }],
  },
});

async function withPersistence(
  createPersistence: SessionPersistenceFactory,
  fn: (persistence: SessionPersistence) => Promise<void>,
): Promise<void> {
  const persistence = await createPersistence();
  try {
    await fn(persistence);
  } finally {
    const closeable = persistence as SessionPersistence & { close?: () => Promise<void> | void };
    if (typeof closeable.close === "function") {
      await closeable.close();
    }
  }
}

/**
 * 后端无关的 SessionPersistence 契约测试套件。
 * 供内存实现、SQLite 子包及后续关系型数据库实现共用验收。
 */
export function runSessionPersistenceConformanceSuite(
  name: string,
  createPersistence: SessionPersistenceFactory,
): void {
  describe(`${name} — SessionPersistence conformance`, () => {
    test("延迟物化：create 后首次提交前不可见，未提交关闭后释放写入权且不留记录", async () => {
      await withPersistence(createPersistence, async (persistence) => {
        const header: SessionHeader = { sessionId: "conf-delayed", createdAt: 100 };
        const handle = await persistence.create(header);

        assert.equal(await persistence.stat(header.sessionId), undefined);
        assert.deepEqual(await persistence.list(), []);
        assert.equal(await persistence.open(header.sessionId, "read"), undefined);

        await handle.close();

        assert.equal(await persistence.stat(header.sessionId), undefined);
        assert.deepEqual(await persistence.list(), []);

        // 释放后可重新创建同一 sessionId
        const retryHandle = await persistence.create(header);
        await retryHandle.flush();
        await retryHandle.close();
        assert.equal((await persistence.stat(header.sessionId))?.eventCount, 0);
      });
    });

    test("空会话显式 flush 提交空头并返回稳定的确定性 revision", async () => {
      await withPersistence(createPersistence, async (persistence) => {
        const header: SessionHeader = { sessionId: "conf-empty", createdAt: 200 };
        const handle = await persistence.create(header);
        await handle.flush();

        const snap1 = await persistence.stat(header.sessionId);
        assert.ok(snap1);
        assert.deepEqual(snap1.header, header);
        assert.equal(snap1.inheritedEventCount, 0);
        assert.equal(snap1.eventCount, 0);
        assert.equal(typeof snap1.revision, "string");
        assert.ok(snap1.revision.length > 0);

        // 未发生新提交时重复 stat 返回相同 revision
        const snap2 = await persistence.stat(header.sessionId);
        assert.deepEqual(snap2, snap1);

        const listed = await persistence.list();
        assert.equal(listed.length, 1);
        assert.deepEqual(listed[0], snap1);

        assert.deepEqual(await handle.read(), []);
        assert.deepEqual(await handle.read(0, 0), []);
        await handle.close();
      });
    });

    test("分支会话禁止空 flush，通过首批非空 append 原子物化且后续提交推进 revision", async () => {
      await withPersistence(createPersistence, async (persistence) => {
        const parent = new Session({ sessionId: "conf-parent", createdAt: 100 });
        parent.append(turnStart(1, 101));
        parent.append(turnEnd(1, 102));

        const childHeader: SessionHeader = {
          sessionId: "conf-child",
          createdAt: 200,
          isSeeded: true,
          parentSession: "conf-parent",
        };
        const child = new Session(childHeader, {
          seed: { kind: "fork", events: parent.snapshot().events },
        });
        const initialBatch = child.snapshot().events;

        const handle = await persistence.create(childHeader, {
          inheritedEventCount: child.inheritedEventCount,
        });

        // 分支会话在首批提交前空 flush 必须拒绝且保持不可见
        await assert.rejects(handle.flush());
        assert.equal(await persistence.stat(childHeader.sessionId), undefined);

        // 首次非空 append 原子提交 header + inheritedEventCount + 初始批次
        await handle.append(initialBatch);
        const snap1 = await persistence.stat(childHeader.sessionId);
        assert.ok(snap1);
        assert.deepEqual(snap1.header, childHeader);
        assert.equal(snap1.inheritedEventCount, 2);
        assert.equal(snap1.eventCount, 3);

        // 后续提交推进 revision 与 eventCount
        const nextEvent = child.append(turnStart(2, 201));
        await handle.append([nextEvent]);
        const snap2 = await persistence.stat(childHeader.sessionId);
        assert.ok(snap2);
        assert.equal(snap2.eventCount, 4);
        assert.notEqual(snap2.revision, snap1.revision);

        // 未再写入时 revision 稳定
        const snap3 = await persistence.stat(childHeader.sessionId);
        assert.equal(snap3?.revision, snap2.revision);

        await handle.close();
      });
    });

    test("read(offset, length) 执行范围校验并与未刷盘写缓冲隔离", async () => {
      await withPersistence(createPersistence, async (persistence) => {
        const header: SessionHeader = { sessionId: "conf-read", createdAt: 300 };
        const session = new Session(header);
        session.append(turnStart(1, 301));
        session.append(userMsg("u-1", 1, 302));
        session.append(turnEnd(1, 303));

        const writeHandle = await persistence.create(header);
        await writeHandle.append(session.snapshot().events);

        assert.equal((await writeHandle.read()).length, 3);
        assert.deepEqual((await writeHandle.read(1, 2)).map((e) => e.seq), [1, 2]);
        assert.deepEqual(await writeHandle.read(3, 0), []);

        await assert.rejects(writeHandle.read(4, 0), RangeError);
        await assert.rejects(writeHandle.read(2, 2), RangeError);
        await assert.rejects(writeHandle.read(-1, 1), RangeError);
        await assert.rejects(writeHandle.read(0, -1), RangeError);
        await assert.rejects(writeHandle.read(0.5, 1), RangeError);

        // 绑定大窗口缓冲后，未刷盘事件对 read() 不可见
        writeHandle.bind(session, { writeWindowMs: 5_000 });
        session.append(turnStart(2, 304));

        assert.equal((await writeHandle.read()).length, 3);
        const readHandle = await persistence.open(header.sessionId, "read");
        assert.ok(readHandle);
        assert.equal((await readHandle.read()).length, 3);

        await session.flush();
        assert.equal((await readHandle.read()).length, 4);

        await readHandle.close();
        await writeHandle.close();
      });
    });

    test("单写入所有权抛出 OwnershipConflictError，允许并发只读，关闭后释放所有权", async () => {
      await withPersistence(createPersistence, async (persistence) => {
        const header: SessionHeader = { sessionId: "conf-lock", createdAt: 400 };
        const w1 = await persistence.create(header);

        // 准备中即持有写入权
        await assert.rejects(
          persistence.create(header),
          (err: unknown) => err instanceof OwnershipConflictError
            && err.scope === "session"
            && err.sessionId === header.sessionId,
        );

        await w1.flush();

        // 已提交后仍禁止第二个写打开
        await assert.rejects(
          persistence.open(header.sessionId, "write"),
          (err: unknown) => err instanceof OwnershipConflictError
            && err.scope === "session"
            && err.sessionId === header.sessionId,
        );

        // 并发只读打开允许读取但禁止写操作
        const r1 = await persistence.open(header.sessionId, "read");
        const r2 = await persistence.open(header.sessionId, "read");
        assert.ok(r1);
        assert.ok(r2);
        assert.deepEqual(await r1.read(), []);
        assert.deepEqual(await r2.read(), []);
        await assert.rejects(r1.append([]));
        await assert.rejects(r1.flush());

        await w1.close();

        // 释放后可重新写打开
        const w2 = await persistence.open(header.sessionId, "write");
        assert.ok(w2);
        await w2.close();
        await r1.close();
        await r2.close();
      });
    });

    test("非法 sessionId 拒绝且不存在的会话返回 undefined", async () => {
      await withPersistence(createPersistence, async (persistence) => {
        for (const badId of ["", "bad\0id", "bad\uD800id"]) {
          await assert.rejects(persistence.create({ sessionId: badId, createdAt: 1 }));
          await assert.rejects(persistence.open(badId, "read"));
          await assert.rejects(persistence.open(badId, "write"));
          await assert.rejects(persistence.stat(badId));
        }

        assert.equal(await persistence.stat("missing-session"), undefined);
        assert.equal(await persistence.open("missing-session", "read"), undefined);
        assert.equal(await persistence.open("missing-session", "write"), undefined);
      });
    });

    test("handle.bind(session) 支持窗口合并、appendBatch 原子边界与 session.flush() 检查点", async () => {
      await withPersistence(createPersistence, async (persistence) => {
        const header: SessionHeader = { sessionId: "conf-bind", createdAt: 500 };
        const session = new Session(header);
        const handle = await persistence.create(header);
        handle.bind(session, { writeWindowMs: 30 });

        session.append(turnStart(1, 501));
        session.append(userMsg("u-1", 1, 502));
        const deadline = Date.now() + 1_500;
        let stat = await persistence.stat(header.sessionId);
        while ((stat?.eventCount ?? 0) < 2 && Date.now() < deadline) {
          await delay(10);
          stat = await persistence.stat(header.sessionId);
        }

        assert.equal(stat?.eventCount, 2);

        session.appendBatch(() => [
          turnEnd(1, 503),
          turnStart(2, 504),
        ]);
        await session.flush();

        const committed = await handle.read();
        assert.deepEqual(committed.map((e) => e.seq), [0, 1, 2, 3]);
        await handle.close();
      });
    });

    test("persistence.flush() 排空活跃绑定写句柄而不提交准备中句柄，handle.close() 幂等且关闭后拒绝操作", async () => {
      await withPersistence(createPersistence, async (persistence) => {
        const preparedHeader: SessionHeader = { sessionId: "conf-prepared", createdAt: 600 };
        const boundHeader: SessionHeader = { sessionId: "conf-bound", createdAt: 601 };

        const preparedHandle = await persistence.create(preparedHeader);
        const boundHandle = await persistence.create(boundHeader);
        const session = new Session(boundHeader);
        boundHandle.bind(session, { writeWindowMs: 5_000 });

        session.append(turnStart(1, 610));
        assert.equal(await persistence.stat(boundHeader.sessionId), undefined);

        await persistence.flush();

        // 活跃绑定句柄已落盘，准备中未绑定句柄仍未物化
        assert.equal((await persistence.stat(boundHeader.sessionId))?.eventCount, 1);
        assert.equal(await persistence.stat(preparedHeader.sessionId), undefined);

        // close 幂等且关闭后 read / append / flush 拒绝
        await Promise.all([boundHandle.close(), boundHandle.close()]);
        await assert.rejects(boundHandle.read());
        await assert.rejects(boundHandle.append([]));
        await assert.rejects(boundHandle.flush());

        await preparedHandle.close();
      });
    });

    test("已提交会话拒绝重复 create、已取消 signal 拒绝 create，非法首批 append 不物化会话", async () => {
      await withPersistence(createPersistence, async (persistence) => {
        const header: SessionHeader = { sessionId: "conf-edge", createdAt: 700 };

        // 已取消的 AbortSignal 拒绝 create，不物化且不占用写入权
        const controller = new AbortController();
        controller.abort(new Error("aborted"));
        await assert.rejects(persistence.create(header, { signal: controller.signal }));
        assert.equal(await persistence.stat(header.sessionId), undefined);

        // 非法首批 append（seq 跳号）原子回滚，会话不可见且句柄仍可正常提交
        const handle = await persistence.create(header);
        await assert.rejects(handle.append([{
          seq: 5,
          time: 701,
          type: "turn/start",
          data: { turn: 1 },
        }]));
        assert.equal(await persistence.stat(header.sessionId), undefined);

        await handle.flush();
        await handle.close();
        assert.equal((await persistence.stat(header.sessionId))?.eventCount, 0);

        // 写句柄关闭后对已提交会话重复 create 必须拒绝且不覆盖原数据
        await assert.rejects(persistence.create({ sessionId: header.sessionId, createdAt: 999 }));
        assert.equal((await persistence.stat(header.sessionId))?.header.createdAt, 700);
      });
    });
  });
}
