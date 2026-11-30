import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Session } from "@mharness/session/server";
import { openTestSqlite } from "../test-support/sqlite.ts";

test("SQLite 在 Commit-Before-Publish 下严格按已提交范围读取，提交即持久可见", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-prefix-"));
  const path = join(dir, "events.sqlite");
  const storageCtx = await openTestSqlite(path);
  const storage = storageCtx.persistence;
  t.after(async () => {
    await storageCtx.close();
    await rm(dir, { recursive: true, force: true });
  });
  const session = new Session({ sessionId: "s", createdAt: 0 });
  for (let turn = 1; turn <= 4; turn++) {
    session.append({ type: "turn/start", data: { turn } });
    session.append({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  }
  const writer = await storage.create(session.header);
  await writer.append(session.snapshot().events);
  writer.bind(session);

  const observerCtx = await openTestSqlite(path, { readOnly: true });
  const observer = observerCtx.persistence;
  try {
    const reader = await observer.open("s", "read");
    assert.ok(reader);
    assert.deepEqual(await reader.read(), session.snapshot(0, 8).events);
    assert.deepEqual(await reader.read(8, 0), []);
    for (const [offset, length] of [[0, 10], [9, 0], [-1, 0], [0.5, 0], [0, Number.MAX_SAFE_INTEGER + 1]]) {
      await assert.rejects(reader.read(offset, length), RangeError);
    }
    assert.equal((await observer.stat("s"))?.eventCount, 8);

    await session.commitBatch(() => [
      { type: "turn/start", data: { turn: 5 } },
      { type: "step/start", data: { turn: 5, step: 1 } },
    ]);
    assert.equal(session.snapshot().events.length, 10);
    assert.deepEqual(await reader.read(), session.snapshot().events);
    await reader.close();
  } finally {
    await writer.close();
    await observerCtx.close();
  }
});

test("SQLite 写入触发器拒绝时 commit 失败且内存零污染，释放后可从原 seq 继续并关闭释放写入权", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-flush-"));
  const path = join(dir, "events.sqlite");
  const storageCtx = await openTestSqlite(path);
  const storage = storageCtx.persistence;
  const injection = new DatabaseSync(path);
  t.after(async () => {
    injection.close();
    await storageCtx.close();
    await rm(dir, { recursive: true, force: true });
  });

  const sessions = new Map<string, { session: Session; handle: Awaited<ReturnType<typeof storage.create>> }>();
  for (const sessionId of ["fail-a", "good", "fail-b"]) {
    const session = new Session({ sessionId, createdAt: 0 });
    const handle = await storage.create(session.header);
    await handle.flush();
    handle.bind(session);
    sessions.set(sessionId, { session, handle });
  }

  injection.exec(`CREATE TRIGGER fail_writes BEFORE INSERT ON mh_events
    WHEN NEW.session_id IN ('fail-a', 'fail-b')
    BEGIN SELECT RAISE(ABORT, '拒绝测试写入'); END`);

  await assert.rejects(sessions.get("fail-a")!.session.commit({ type: "turn/start", data: { turn: 1 } }));
  await sessions.get("good")!.session.commit({ type: "turn/start", data: { turn: 1 } });
  await assert.rejects(sessions.get("fail-b")!.session.commit({ type: "turn/start", data: { turn: 1 } }));

  assert.equal(sessions.get("fail-a")!.session.seq, 0);
  assert.equal(sessions.get("good")!.session.seq, 1);
  assert.equal(sessions.get("fail-b")!.session.seq, 0);
  assert.equal((await storage.stat("good"))?.eventCount, 1);
  assert.equal((await storage.stat("fail-a"))?.eventCount, 0);

  injection.exec("DROP TRIGGER fail_writes");
  await sessions.get("fail-a")!.session.commit({ type: "turn/start", data: { turn: 1 } });
  assert.equal((await storage.stat("fail-a"))?.eventCount, 1);

  for (const { handle } of sessions.values()) await handle.close();
  const reopened = await storage.open("fail-a", "write");
  assert.ok(reopened);
  await reopened.close();
});
