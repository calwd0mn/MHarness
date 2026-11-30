import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionAppendInput, SessionEvent } from "./events.ts";
import { Session, type SessionCommitter } from "./session.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const userMessage = (turn: number, requestId: string, time = 10) => ({
  type: "user/message" as const,
  time,
  surfaceOp: "append" as const,
  data: {
    turn,
    requestId,
    id: `msg-${requestId}`,
    role: "user" as const,
    source: { kind: "user" as const },
    content: [{ type: "text" as const, text: `hi-${requestId}` }],
  },
});

test("已绑定提交器时 commit 与 commitBatch 先落盘确认再更新内存、投影并发布事件", async () => {
  const session = new Session({ sessionId: "s-1", createdAt: 1 });
  const gate1 = deferred<void>();
  const gate2 = deferred<void>();
  const committedBatches: (readonly SessionEvent[])[] = [];
  let callIndex = 0;
  const committer: SessionCommitter = {
    async commit(events) {
      committedBatches.push(events);
      const current = callIndex++;
      if (current === 0) await gate1.promise;
      else await gate2.promise;
    },
  };
  session.bindCommitter(committer);

  const published: number[] = [];
  session.on("session/event", (event) => {
    published.push(event.seq);
  });

  const singlePromise = session.commit({ type: "turn/start", time: 2, data: { turn: 1 } });
  await Promise.resolve();

  // 落盘未确认前，内存、surface、listMetadata 与监听器均未看到新事件
  assert.equal(committedBatches.length, 1);
  assert.equal(committedBatches[0]!.length, 1);
  assert.equal(committedBatches[0]![0]!.seq, 0);
  assert.equal(session.seq, 0);
  assert.deepEqual(session.snapshot().events, []);
  assert.deepEqual(published, []);
  assert.deepEqual(session.listMetadata, { blank: true, lastPromptAt: null });

  gate1.resolve();
  const committedEvent = await singlePromise;
  assert.equal(committedEvent.seq, 0);
  assert.equal(committedEvent.type, "turn/start");
  assert.equal(session.seq, 1);
  assert.deepEqual(published, [0]);

  const batchPromise = session.commitBatch(() => [
    userMessage(1, "req-1", 20),
    { type: "turn/end", time: 21, data: { turn: 1, reason: { kind: "completed" } } },
  ]);
  await Promise.resolve();

  assert.equal(committedBatches.length, 2);
  assert.equal(committedBatches[1]!.length, 2);
  assert.equal(session.seq, 1);
  assert.equal(session.deriveSurfaceNodes().length, 0);
  assert.deepEqual(session.listMetadata, { blank: false, lastPromptAt: null });
  assert.deepEqual(published, [0]);

  gate2.resolve();
  const batchEvents = await batchPromise;
  assert.equal(batchEvents.length, 2);
  assert.equal(session.seq, 3);
  assert.equal(session.deriveSurfaceNodes().length, 1);
  assert.deepEqual(session.listMetadata, { blank: false, lastPromptAt: 20 });
  assert.deepEqual(published, [0, 1, 2]);
});

test("commitBatch 的 onPrepared 在本地校验通过后、底层提交前触发，本地失败时不触发", async () => {
  const session = new Session({ sessionId: "s-2", createdAt: 1 });
  const order: string[] = [];
  let commitCalls = 0;
  session.bindCommitter({
    async commit() {
      commitCalls++;
      order.push("committer");
    },
  });

  await session.commitBatch(() => [
    { type: "turn/start", time: 2, data: { turn: 1 } },
  ], {
    onPrepared: () => {
      order.push("onPrepared");
    },
  });
  assert.deepEqual(order, ["onPrepared", "committer"]);

  let invalidPrepared = false;
  await assert.rejects(
    session.commitBatch(() => [], {
      onPrepared: () => {
        invalidPrepared = true;
      },
    }),
    /不能为空/,
  );
  assert.equal(invalidPrepared, false);
  assert.equal(commitCalls, 1);

  let buildThrowPrepared = false;
  await assert.rejects(
    session.commitBatch(() => {
      throw new Error("build-failed");
    }, {
      onPrepared: () => {
        buildThrowPrepared = true;
      },
    }),
    /build-failed/,
  );
  assert.equal(buildThrowPrepared, false);
  assert.equal(commitCalls, 1);
});

test("并发 commit 与 commitBatch 按调用顺序严格串行且后一次看到最新 seq", async () => {
  const session = new Session({ sessionId: "s-3", createdAt: 1 });
  const gates = [deferred<void>(), deferred<void>(), deferred<void>()];
  const seenFirstSeqs: number[] = [];
  const commitOrder: number[] = [];
  let call = 0;

  session.bindCommitter({
    async commit(events) {
      const idx = call++;
      commitOrder.push(events[0]!.seq);
      await gates[idx]!.promise;
    },
  });

  const p1 = session.commit({ type: "turn/start", time: 2, data: { turn: 1 } });
  const p2 = session.commitBatch((firstSeq) => {
    seenFirstSeqs.push(firstSeq);
    return [
      userMessage(1, "req-1", 10),
      { type: "turn/end", time: 11, data: { turn: 1, reason: { kind: "completed" } } },
    ];
  });
  const p3 = session.commitBatch((firstSeq) => {
    seenFirstSeqs.push(firstSeq);
    return [{ type: "turn/start", time: 12, data: { turn: 2 } }];
  });

  await Promise.resolve();
  // 只有第一笔进入底层提交
  assert.deepEqual(commitOrder, [0]);
  assert.deepEqual(seenFirstSeqs, []);

  // 即使先放行后续 gate，也必须按 FIFO 顺序串行推进
  gates[2]!.resolve();
  gates[1]!.resolve();
  await Promise.resolve();
  assert.deepEqual(commitOrder, [0]);

  gates[0]!.resolve();
  const [e1, b2, b3] = await Promise.all([p1, p2, p3]);
  assert.equal(e1.seq, 0);
  assert.deepEqual(b2.map((e) => e.seq), [1, 2]);
  assert.deepEqual(b3.map((e) => e.seq), [3]);
  assert.deepEqual(seenFirstSeqs, [1, 3]);
  assert.deepEqual(commitOrder, [0, 1, 3]);
});

test("底层 committer 失败时原样抛错且内存零污染，后续提交可从原 seq 继续", async () => {
  const session = new Session({ sessionId: "s-4", createdAt: 1 });
  let shouldFail = true;
  const storageError = new Error("SQLITE_BUSY");
  session.bindCommitter({
    async commit() {
      if (shouldFail) throw storageError;
    },
  });

  const published: SessionEvent[] = [];
  session.on("session/event", (event) => { published.push(event); });

  await assert.rejects(
    session.commitBatch(() => [
      { type: "turn/start", time: 2, data: { turn: 1 } },
      userMessage(1, "req-fail", 10),
    ]),
    (err) => err === storageError,
  );

  assert.equal(session.seq, 0);
  assert.deepEqual(session.snapshot().events, []);
  assert.deepEqual(session.deriveSurfaceNodes(), []);
  assert.deepEqual(session.listMetadata, { blank: true, lastPromptAt: null });
  assert.deepEqual(published, []);

  shouldFail = false;
  const committed = await session.commitBatch(() => [
    { type: "turn/start", time: 3, data: { turn: 1 } },
    userMessage(1, "req-ok", 20),
  ]);
  assert.deepEqual(committed.map((e) => e.seq), [0, 1]);
  assert.equal(session.seq, 2);
  assert.equal(session.deriveSurfaceNodes().length, 1);
  assert.deepEqual(session.listMetadata, { blank: false, lastPromptAt: 20 });
  assert.equal(published.length, 2);
});

test("已绑定提交器后禁止同步 append 与 appendBatch 且不触达提交器", () => {
  const session = new Session({ sessionId: "s-5", createdAt: 1 });
  let commitCalls = 0;
  session.bindCommitter({
    async commit() {
      commitCalls++;
    },
  });

  assert.throws(
    () => session.append({ type: "turn/start", time: 2, data: { turn: 1 } }),
    /禁止同步追加/,
  );
  assert.throws(
    () => session.appendBatch(() => [{ type: "turn/start", time: 2, data: { turn: 1 } }]),
    /禁止同步追加/,
  );
  assert.equal(session.seq, 0);
  assert.equal(commitCalls, 0);

  // 重复绑定也拒绝
  assert.throws(() => session.bindCommitter({ async commit() {} }), /已绑定/);
});

test("纯内存未绑定会话兼容同步与异步提交，移除 flush/bindCheckpoint，且发布期防重入", async () => {
  assert.equal("flush" in Session.prototype, false);
  assert.equal("bindCheckpoint" in Session.prototype, false);

  const errors: unknown[] = [];
  const session = new Session({ sessionId: "s-6", createdAt: 1 }, {
    reportError: (error) => { errors.push(error); },
  });

  const e0 = session.append({ type: "turn/start", time: 2, data: { turn: 1 } });
  assert.equal(e0.seq, 0);
  const b1 = session.appendBatch(() => [userMessage(1, "req-1", 10)]);
  assert.equal(b1[0]!.seq, 1);

  const e2 = await session.commit({ type: "turn/end", time: 11, data: { turn: 1, reason: { kind: "completed" } } });
  assert.equal(e2.seq, 2);

  // 发布多事件期间同步重入 append() 必须被拒绝
  let reenterError: unknown;
  const off = session.on("session/event", (event) => {
    if (event.seq === 3) {
      try {
        session.append({ type: "turn/start", time: 99, data: { turn: 99 } });
      } catch (err) {
        reenterError = err;
      }
    }
  });

  const b3 = await session.commitBatch(() => [
    { type: "turn/start", time: 20, data: { turn: 2 } },
    userMessage(2, "req-2", 21),
  ]);
  off();

  assert.deepEqual(b3.map((e) => e.seq), [3, 4]);
  assert.ok(reenterError instanceof Error);
  assert.match(reenterError.message, /重入/);
  assert.equal(session.seq, 5);
  assert.deepEqual(errors, []);
});

test("监听器抛错由 reportError 报告，其余监听器仍收到通知且已提交事件不回滚", async () => {
  const reported: unknown[] = [];
  const session = new Session({ sessionId: "s-7", createdAt: 1 }, {
    reportError: (error) => { reported.push(error); },
  });
  session.bindCommitter({ async commit() {} });

  const boom = new Error("listener-boom");
  const received: number[] = [];
  session.on("session/event", () => {
    throw boom;
  });
  session.on("session/event", (event) => {
    received.push(event.seq);
  });

  const event = await session.commit({ type: "turn/start", time: 2, data: { turn: 1 } });
  assert.equal(event.seq, 0);
  assert.equal(session.seq, 1);
  assert.deepEqual(reported, [boom]);
  assert.deepEqual(received, [0]);
});

test("单条 commit 拒绝 session/end-seed、compaction/prune 及重复 compaction/end 且不破坏串行队列", async () => {
  const session = new Session({ sessionId: "s-8", createdAt: 1 });
  let commitCalls = 0;
  session.bindCommitter({
    async commit() {
      commitCalls++;
    },
  });

  await assert.rejects(
    session.commit({ type: "session/end-seed", time: 2, data: { inherited: true } } as unknown as SessionAppendInput),
    /继承标记/,
  );
  await assert.rejects(
    session.commit({ type: "compaction/prune", time: 2, data: { shadowedSeq: 0, beforeTokens: 100 } }),
    /成对提交/,
  );
  assert.equal(commitCalls, 0);

  await session.commit({
    type: "compaction/end",
    time: 3,
    data: { compactionId: "c-1", turn: null, status: "succeeded" },
  });
  assert.equal(commitCalls, 1);

  await assert.rejects(
    session.commit({
      type: "compaction/end",
      time: 4,
      data: { compactionId: "c-1", turn: null, status: "failed", reason: "dup" },
    }),
    /终态/,
  );
  assert.equal(commitCalls, 1);

  // 串行队列未损坏，后续正常提交继续成功
  const next = await session.commit({
    type: "compaction/end",
    time: 5,
    data: { compactionId: "c-2", turn: null, status: "succeeded" },
  });
  assert.equal(next.seq, 1);
  assert.equal(commitCalls, 2);
});
