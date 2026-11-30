import assert from "node:assert/strict";
import { test } from "node:test";
import { Session } from "./session.ts";

const end = (compactionId: string) => ({
  type: "compaction/end" as const,
  time: 1,
  data: { compactionId, turn: null, status: "succeeded" as const },
});

function bindCommitter(session: Session) {
  let committedBatches = 0;
  session.bindCommitter({
    async commit() {
      committedBatches++;
    },
  });
  return () => committedBatches;
}

test("纯内存普通追加后的同 ID 批量终态在安装前拒绝", () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  session.append(end("a"));
  const before = session.snapshot();
  assert.throws(() => session.appendBatch(() => [end("a")]), /终态/);
  assert.deepEqual(session.snapshot(), before);
});

test("已绑定提交器时 commit 后的同 ID 批量终态在落盘前拒绝", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const committedBatches = bindCommitter(session);
  await session.commit(end("a"));
  const before = session.snapshot();
  await assert.rejects(session.commitBatch(() => [end("a")]), /终态/);
  assert.deepEqual(session.snapshot(), before);
  assert.equal(committedBatches(), 1);
});

test("批量终态提交后单条提交同 ID 被拒绝，不同 ID 仍可提交", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const committedBatches = bindCommitter(session);
  const events = await session.commitBatch(() => [end("a")]);
  assert.equal(events.length, 1);
  const before = session.snapshot();
  await assert.rejects(session.commit(end("a")), /终态/);
  assert.deepEqual(session.snapshot(), before);
  await session.commit(end("b"));
  assert.equal(committedBatches(), 2);
});

test("同一批次中的重复终态整批拒绝且不触发底层提交", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const committedBatches = bindCommitter(session);
  const seen: number[] = [];
  session.on("session/event", (event) => { seen.push(event.seq); });
  await assert.rejects(session.commitBatch(() => [end("a"), end("b"), end("a")]), /终态/);
  assert.deepEqual(session.snapshot().events, []);
  assert.deepEqual(seen, []);
  assert.equal(committedBatches(), 0);
});

test("继承前缀中的终态同样限制新提交", async () => {
  const parent = new Session({ sessionId: "parent", createdAt: 1 });
  parent.append(end("inherited"));
  const child = new Session({ sessionId: "child", createdAt: 2, isSeeded: true, parentSession: "parent" }, {
    seed: { kind: "fork", events: parent.snapshot().events },
  });
  const committedBatches = bindCommitter(child);
  const before = child.snapshot();
  await assert.rejects(child.commit(end("inherited")), /终态/);
  await assert.rejects(child.commitBatch(() => [end("inherited")]), /终态/);
  assert.deepEqual(child.snapshot(), before);
  assert.equal(committedBatches(), 0);
});

test("旧孤立及重复终态仍可原样回放，新写入仍受限", () => {
  const events = [{ ...end("legacy"), seq: 0 }, { ...end("legacy"), seq: 1 }];
  const session = new Session({ sessionId: "s", createdAt: 1 }, {
    seed: { kind: "restore", events, inheritedEventCount: 0 },
  });
  assert.deepEqual(session.snapshot().events, events);
  assert.throws(() => session.append(end("legacy")), /终态/);
  session.append(end("new"));
});
