import assert from "node:assert/strict";
import { test } from "node:test";
import { Session } from "./session.ts";

const end = (compactionId: string) => ({
  type: "compaction/end" as const,
  time: 1,
  data: { compactionId, turn: null, status: "succeeded" as const },
});

function bind(session: Session) {
  let enqueuedBatches = 0;
  session.bindCheckpoint(async () => {}, (_events, atomic) => {
    if (atomic) enqueuedBatches++;
  });
  return () => enqueuedBatches;
}

test("普通追加后的同 ID 批量终态在入队前拒绝", () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const enqueuedBatches = bind(session);
  session.append(end("a"));
  const before = session.snapshot();
  assert.throws(() => session.appendBatch(() => [end("a")]), /终态/);
  assert.deepEqual(session.snapshot(), before);
  assert.equal(enqueuedBatches(), 0);
});

test("批量终态提交后普通追加同 ID 被拒绝，不同 ID 仍可写入", () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const enqueuedBatches = bind(session);
  const events = session.appendBatch(() => [end("a")]);
  assert.equal(events.length, 1);
  const before = session.snapshot();
  assert.throws(() => session.append(end("a")), /终态/);
  assert.deepEqual(session.snapshot(), before);
  session.append(end("b"));
  assert.equal(enqueuedBatches(), 1);
});

test("同一批次中的重复终态整批拒绝", () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const enqueuedBatches = bind(session);
  const seen: number[] = [];
  session.on("session/event", (event) => { seen.push(event.seq); });
  assert.throws(() => session.appendBatch(() => [end("a"), end("b"), end("a")]), /终态/);
  assert.deepEqual(session.snapshot().events, []);
  assert.deepEqual(seen, []);
  assert.equal(enqueuedBatches(), 0);
});

test("继承前缀中的终态同样限制新写入", () => {
  const parent = new Session({ sessionId: "parent", createdAt: 1 });
  parent.append(end("inherited"));
  const child = new Session({ sessionId: "child", createdAt: 2, isSeeded: true, parentSession: "parent" }, {
    seed: { kind: "fork", events: parent.snapshot().events },
  });
  const enqueuedBatches = bind(child);
  const before = child.snapshot();
  assert.throws(() => child.append(end("inherited")), /终态/);
  assert.throws(() => child.appendBatch(() => [end("inherited")]), /终态/);
  assert.deepEqual(child.snapshot(), before);
  assert.equal(enqueuedBatches(), 0);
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
