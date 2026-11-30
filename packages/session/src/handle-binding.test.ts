import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionAppendInput, SessionEvent } from "./events.ts";
import { ManagedSessionHandle } from "./handle-binding.ts";
import type { SessionAccess } from "./persistence.ts";
import { SessionProjectionStore, type SessionProjectionRecord } from "./projection.ts";
import { Session, type SessionHeader } from "./session.ts";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class InMemoryProjectionStore extends SessionProjectionStore {
  readonly records = new Map<string, SessionProjectionRecord>();
  readonly puts: SessionProjectionRecord[] = [];
  failNextError?: Error;
  alwaysFailError?: Error;

  async get(sessionId: string): Promise<SessionProjectionRecord | undefined> {
    return this.records.get(sessionId);
  }

  async list(): Promise<ReadonlyMap<string, SessionProjectionRecord>> {
    return new Map(this.records);
  }

  async put(record: SessionProjectionRecord): Promise<void> {
    this.puts.push(record);
    if (this.alwaysFailError) throw this.alwaysFailError;
    if (this.failNextError) {
      const error = this.failNextError;
      this.failNextError = undefined;
      throw error;
    }
    this.records.set(record.sessionId, record);
  }
}

class TestManagedHandle extends ManagedSessionHandle {
  readonly committed: SessionEvent[] = [];
  readonly appendCalls: SessionEvent[][] = [];
  flushCommittedCalls = 0;
  closeUnderlyingCalls = 0;
  appendGate?: () => Promise<void>;
  failAppendError?: Error;
  failFlushError?: Error;

  constructor(
    header: SessionHeader,
    access: SessionAccess = "write",
    inheritedEventCount = 0,
    initialEvents: readonly SessionEvent[] = [],
  ) {
    super(header, access, inheritedEventCount);
    this.committed.push(...initialEvents);
  }

  get exposedIsBound(): boolean {
    return this.isBound;
  }

  protected async readCommitted(offset = 0, length?: number): Promise<readonly SessionEvent[]> {
    const end = length === undefined ? this.committed.length : offset + length;
    if (offset < 0 || end < offset || end > this.committed.length) {
      throw new RangeError(`range [${offset}, ${end}) exceeds committed length ${this.committed.length}`);
    }
    return this.committed.slice(offset, end);
  }

  protected async appendCommitted(events: readonly SessionEvent[]): Promise<void> {
    if (this.appendGate) await this.appendGate();
    if (this.failAppendError) throw this.failAppendError;
    for (const event of events) {
      if (event.seq !== this.committed.length) {
        throw new Error(`non-contiguous seq: expected ${this.committed.length}, got ${event.seq}`);
      }
      this.committed.push(event);
    }
    this.appendCalls.push([...events]);
  }

  protected async flushCommitted(): Promise<void> {
    this.flushCommittedCalls++;
    if (this.failFlushError) throw this.failFlushError;
  }

  protected async closeUnderlying(): Promise<void> {
    this.closeUnderlyingCalls++;
  }
}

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

function createSessionWithToolResult() {
  const header: SessionHeader = { sessionId: "s-prune", createdAt: 1 };
  const session = new Session(header);
  session.append(turnStart(1, 10));
  session.append(userMsg("u-1", 1, 11));
  session.append({ type: "step/start", time: 12, data: { turn: 1, step: 1 } });
  session.append({
    type: "assistant/message",
    time: 13,
    surfaceOp: "append",
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "a-1",
        role: "assistant",
        source: { provider: "openai", model: "gpt-4o" },
        content: [{ type: "tool-call", id: "call-1", name: "read", arguments: "{}" }],
      },
      finishReason: { kind: "tool_calls" },
      stream: [],
      includeInModelContext: true,
    },
  });
  session.append({
    type: "tool/call",
    time: 14,
    data: { turn: 1, step: 1, callId: "call-1", name: "read", arguments: "{}" },
  });
  const toolResult = session.append({
    type: "tool/result",
    time: 15,
    surfaceOp: "append",
    sourceEventSeqs: [4],
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "tr-1",
        role: "user",
        source: { kind: "tool", callId: "call-1" },
        content: [{
          type: "tool-result",
          toolCallId: "call-1",
          isError: false,
          content: [{ type: "text", text: "very long tool output" }],
        }],
      },
    },
  });
  return { header, session, toolResult };
}

test("bind 后 commitBatch 原子提交成对 compaction/prune 与 tool/result 替换", async () => {
  const { header, session, toolResult } = createSessionWithToolResult();
  const handle = new TestManagedHandle(header, "write", 0, session.snapshot().events);
  handle.bind(session);

  // 已绑定后同步 append / appendBatch 立即拒绝
  assert.throws(() => session.append(turnStart(2, 16)), /禁止同步追加/);
  assert.throws(() => session.appendBatch(() => [turnStart(2, 16)]), /禁止同步追加/);

  // 单条 commit 必须拒绝 compaction/prune
  const beforeInvalid = session.snapshot();
  await assert.rejects(
    session.commit({
      type: "compaction/prune",
      time: 16,
      data: { shadowedSeq: toolResult.seq, beforeTokens: 120 },
    }),
    /修剪/,
  );

  // 孤立 compaction/prune 整批拒绝
  await assert.rejects(
    session.commitBatch(() => [{
      type: "compaction/prune",
      time: 16,
      data: { shadowedSeq: toolResult.seq, beforeTokens: 120 },
    }]),
    /修剪/,
  );

  // 不匹配的替换（例如 append 而非 replace）整批拒绝
  await assert.rejects(
    session.commitBatch(() => [
      {
        type: "compaction/prune",
        time: 16,
        data: { shadowedSeq: toolResult.seq, beforeTokens: 120 },
      },
      {
        type: "tool/result",
        time: 16,
        surfaceOp: "append",
        sourceEventSeqs: [toolResult.seq],
        data: toolResult.data,
      },
    ]),
    /修剪/,
  );

  assert.deepEqual(session.snapshot(), beforeInvalid);
  assert.equal(session.replaceGeneration, 0);
  assert.equal(handle.appendCalls.length, 0);

  const seenTypes: string[] = [];
  let seqAtFirstNotification = -1;
  session.on("session/event", (event) => {
    if (seenTypes.length === 0) seqAtFirstNotification = session.seq;
    seenTypes.push(event.type);
  });

  const batch = await session.commitBatch(() => [
    {
      type: "compaction/prune",
      time: 16,
      data: { shadowedSeq: toolResult.seq, beforeTokens: 120 },
    },
    {
      type: "tool/result",
      time: 16,
      surfaceOp: { op: "replace", start: toolResult.seq, end: toolResult.seq },
      sourceEventSeqs: [toolResult.seq],
      data: {
        ...toolResult.data,
        message: {
          ...toolResult.data.message,
          content: [{
            type: "tool-result",
            toolCallId: "call-1",
            isError: false,
            content: [{ type: "text", text: "[pruned]" }],
          }],
        },
      },
    },
  ]);

  assert.equal(batch.length, 2);
  assert.deepEqual(seenTypes, ["compaction/prune", "tool/result"]);
  assert.equal(seqAtFirstNotification, toolResult.seq + 3);
  assert.equal(session.replaceGeneration, 1);

  // 整对作为单个原子批次已直接提交到底层存储
  assert.equal(handle.appendCalls.length, 1);
  assert.deepEqual(handle.appendCalls[0]?.map((e) => e.type), ["compaction/prune", "tool/result"]);

  const surfaceTool = session.deriveSurfaceNodes().at(-1);
  assert.equal(surfaceTool?.type, "tool/result");
  assert.equal(surfaceTool?.seq, batch[1]!.seq);

  await handle.close();
});

test("Commit-Before-Publish：底层 appendCommitted 失败时内存零污染且目录投影不推进，恢复后可从原 seq 继续", async () => {
  const header: SessionHeader = { sessionId: "s-fail", createdAt: 1 };
  const session = new Session(header);
  const handle = new TestManagedHandle(header);
  const projectionStore = new InMemoryProjectionStore();
  handle.bind(session, { projectionStore });

  const diskError = new Error("disk temporarily full");
  handle.failAppendError = diskError;

  const published: SessionEvent[] = [];
  session.on("session/event", (event) => { published.push(event); });

  await assert.rejects(
    session.commitBatch(() => [turnStart(1, 10), userMsg("u-1", 1, 11), turnEnd(1, 12)]),
    (err) => err === diskError,
  );

  assert.equal(session.seq, 0);
  assert.deepEqual(session.snapshot().events, []);
  assert.deepEqual(published, []);
  assert.equal(handle.committed.length, 0);
  assert.equal(projectionStore.puts.length, 0);

  // 恢复后可从 seq 0 正常提交
  handle.failAppendError = undefined;
  const committed = await session.commitBatch(() => [turnStart(1, 20), userMsg("u-1", 1, 21), turnEnd(1, 22)]);
  assert.deepEqual(committed.map((e) => e.seq), [0, 1, 2]);
  assert.equal(session.seq, 3);
  assert.deepEqual(handle.committed.map((e) => e.seq), [0, 1, 2]);

  await delay(15);
  assert.equal(projectionStore.puts.length, 1);
  assert.equal(projectionStore.puts[0]?.eventCount, 3);

  await handle.close();
});

test("非阻塞目录投影协调器按 initialCommit、turn/end、事件数阈值、时间阈值与 close 节流触发并隔离投影错误", async () => {
  const header: SessionHeader = { sessionId: "s-proj", createdAt: 1 };
  const session = new Session(header);
  const handle = new TestManagedHandle(header);
  const projectionStore = new InMemoryProjectionStore();
  const projectionErrors: unknown[] = [];

  handle.bind(session, {
    projectionStore,
    onProjectionError: (err) => { projectionErrors.push(err); },
    initialCommit: true,
    projectionEventThreshold: 3,
    projectionTimeThresholdMs: 40,
  });

  // (i) initialCommit: true 在 bind() 时触发一次初始目录投影
  await delay(15);
  assert.equal(projectionStore.puts.length, 1);
  assert.deepEqual(projectionStore.puts[0], {
    sessionId: "s-proj",
    eventCount: 0,
    inheritedEventCount: 0,
    metadata: { blank: true, lastPromptAt: null },
  });

  // (ii) turn/end 立即触发目录投影
  await session.commitBatch(() => [
    turnStart(1, 100),
    userMsg("u-1", 1, 110),
    turnEnd(1, 120),
  ]);
  await delay(15);
  assert.equal(projectionStore.puts.length, 2);
  assert.deepEqual(projectionStore.puts[1], {
    sessionId: "s-proj",
    eventCount: 3,
    inheritedEventCount: 0,
    metadata: { blank: false, lastPromptAt: 110 },
  });

  // (iii) 达到事件数阈值 (3) 时即使没有 turn/end 也触发投影
  await session.commit(turnStart(2, 200));
  await session.commit({ type: "step/start", time: 201, data: { turn: 2, step: 1 } });
  await session.commit({ type: "step/end", time: 202, data: { turn: 2, step: 1 } });
  await delay(15);
  assert.equal(projectionStore.puts.length, 3);
  assert.equal(projectionStore.puts[2]?.eventCount, 6);

  // (iv) 未达事件数阈值且无 turn/end 时，超过时间阈值 (40ms) 触发投影
  await session.commit(userMsg("u-2", 2, 250));
  assert.equal(projectionStore.puts.length, 3);
  await delay(65);
  assert.equal(projectionStore.puts.length, 4);
  assert.deepEqual(projectionStore.puts[3], {
    sessionId: "s-proj",
    eventCount: 7,
    inheritedEventCount: 0,
    metadata: { blank: false, lastPromptAt: 250 },
  });

  // (v) 投影写入错误完全隔离，不阻断 commit / close，且 close() 触发尾批投影
  const projErr = new Error("projection store unavailable");
  projectionStore.alwaysFailError = projErr;

  await session.commit(userMsg("u-3", 2, 300));
  await handle.close();

  assert.equal(handle.committed.length, 8);
  assert.ok(projectionErrors.length >= 1);
  assert.equal(projectionErrors[0], projErr);
  assert.equal(projectionStore.puts.at(-1)?.eventCount, 8);
  assert.equal(projectionStore.puts.at(-1)?.metadata.lastPromptAt, 300);
});

test("handle.flush() 等待在途 commit 完成后调用 flushCommitted()", async () => {
  const header: SessionHeader = { sessionId: "s-flush-inflight", createdAt: 1 };
  const session = new Session(header);
  const handle = new TestManagedHandle(header, "write");
  handle.bind(session);

  let started!: () => void;
  let release!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  handle.appendGate = () => {
    started();
    return new Promise<void>((resolve) => { release = resolve; });
  };

  const commitPromise = session.commit(turnStart(1, 10));
  await startedPromise;

  let flushDone = false;
  const flushPromise = handle.flush().then(() => { flushDone = true; });
  await delay(10);
  assert.equal(flushDone, false);
  assert.equal(handle.flushCommittedCalls, 0);

  release();
  await Promise.all([commitPromise, flushPromise]);
  assert.equal(flushDone, true);
  assert.equal(handle.committed.length, 1);
  assert.equal(handle.flushCommittedCalls, 1);

  await handle.close();
});

test("handle.flush() 等待已排入 Session 串行队列的连续 commit（含未进入 appendCommitted 的微任务）", async () => {
  const header: SessionHeader = { sessionId: "s-flush-queued", createdAt: 1 };
  const session = new Session(header);
  const handle = new TestManagedHandle(header, "write");
  handle.bind(session);

  // 场景 A：同步紧跟 commit 后立即调用 flush
  const p0 = session.commit(turnStart(1, 10));
  await handle.flush();
  assert.equal(handle.committed.length, 1);
  await p0;

  // 场景 B：e1 在途阻塞时排队 e2，随后调用 flush 必须同时等待 e1 与 e2 全部落盘
  let firstStarted!: () => void;
  let releaseFirst!: () => void;
  const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve; });
  let gateCalls = 0;
  handle.appendGate = () => {
    gateCalls++;
    if (gateCalls === 1) {
      firstStarted();
      return new Promise<void>((resolve) => { releaseFirst = resolve; });
    }
    return delay(15);
  };

  const p1 = session.commit(userMsg("u-1", 1, 11));
  await firstStartedPromise;
  const p2 = session.commit(turnEnd(1, 12));

  let flushDone = false;
  const flushPromise = handle.flush().then(() => { flushDone = true; });
  releaseFirst();
  await flushPromise;

  assert.equal(flushDone, true);
  assert.equal(handle.committed.length, 3);
  await Promise.all([p1, p2]);
  await handle.close();
});

test("handle.close() 拒绝新提交、等待在途提交并无竞态冲刷目录投影、关闭后 append 与 commit 均拒绝", async () => {
  const header: SessionHeader = { sessionId: "s-close-race", createdAt: 1 };
  const session = new Session(header);
  const handle = new TestManagedHandle(header, "write");
  const projectionStore = new InMemoryProjectionStore();
  handle.bind(session, { projectionStore, projectionEventThreshold: 100, projectionTimeThresholdMs: 60_000 });

  let drainStarted!: () => void;
  let releaseDrain!: () => void;
  const started = new Promise<void>((resolve) => { drainStarted = resolve; });
  handle.appendGate = () => {
    drainStarted();
    return new Promise<void>((resolve) => { releaseDrain = resolve; });
  };

  const inFlightCommit = session.commitBatch(() => [turnStart(1, 10), userMsg("u-1", 1, 20)]);
  await started;

  const closePromise = handle.close();

  // 关闭期间 read / append / flush / 新 commit / append 均立即拒绝
  await assert.rejects(handle.flush(), /已关闭/);
  await assert.rejects(handle.append([]), /已关闭/);
  await assert.rejects(handle.read(), /已关闭/);
  assert.throws(() => session.append(turnEnd(1, 30)), /禁止同步追加/);
  const rejectedNewCommit = session.commit(turnEnd(1, 30));

  releaseDrain();
  await inFlightCommit;
  await assert.rejects(rejectedNewCommit, /已关闭/);
  await closePromise;

  // 在途提交的目录投影必须在 close 返回前已完整落盘
  assert.equal(handle.committed.length, 2);
  assert.equal(handle.closeUnderlyingCalls, 1);
  assert.deepEqual(await projectionStore.get("s-close-race"), {
    sessionId: "s-close-race",
    eventCount: 2,
    inheritedEventCount: 0,
    metadata: { blank: false, lastPromptAt: 20 },
  });

  // 关闭后继续 commit 与 append 仍被 fail-closed 拒绝
  await assert.rejects(session.commit(turnEnd(1, 40)), /已关闭/);
  assert.throws(() => session.append(turnEnd(1, 40)), /禁止同步追加/);
});

test("ManagedSessionHandle.bind 护栏、在途失败 close 释放底层句柄与幂等关闭", async () => {
  const header: SessionHeader = { sessionId: "s-guard", createdAt: 1 };

  // 只读句柄禁止 bind
  const readHandle = new TestManagedHandle(header, "read");
  assert.throws(() => readHandle.bind(new Session(header)), /只读|write/);
  await assert.rejects(readHandle.append([]), /只读/);
  await readHandle.close();

  // 未绑定写句柄 flush 直接调用 flushCommitted
  const unboundHandle = new TestManagedHandle(header, "write");
  await unboundHandle.flush();
  assert.equal(unboundHandle.flushCommittedCalls, 1);
  assert.equal(unboundHandle.exposedIsBound, false);

  // 重复 bind 抛出
  const session = new Session(header);
  unboundHandle.bind(session);
  assert.equal(unboundHandle.exposedIsBound, true);
  assert.throws(() => unboundHandle.bind(session), /已绑定/);
  await assert.rejects(unboundHandle.append([]), /已绑定/);

  // 身份或继承计数不匹配拒绝 bind
  const idMismatchHandle = new TestManagedHandle(header, "write");
  assert.throws(() => idMismatchHandle.bind(new Session({ sessionId: "other", createdAt: 1 })), /不匹配/);
  const inheritMismatchHandle = new TestManagedHandle(header, "write", 1);
  assert.throws(() => inheritMismatchHandle.bind(new Session(header)), /不匹配/);
  await idMismatchHandle.close();
  await inheritMismatchHandle.close();

  // close 幂等且关闭后禁止 bind / read / append / flush
  await Promise.all([unboundHandle.close(), unboundHandle.close()]);
  assert.equal(unboundHandle.closeUnderlyingCalls, 1);
  assert.equal(unboundHandle.exposedIsBound, false);
  assert.throws(() => unboundHandle.bind(new Session(header)), /已关闭/);
  await assert.rejects(unboundHandle.read(), /已关闭/);
  await assert.rejects(unboundHandle.append([]), /已关闭/);
  await assert.rejects(unboundHandle.flush(), /已关闭/);

  // 即使 close 期间在途提交失败，仍必须调用 closeUnderlying() 且幂等共享错误
  const failingHandle = new TestManagedHandle({ sessionId: "s-close-fail", createdAt: 1 }, "write");
  const failingSession = new Session({ sessionId: "s-close-fail", createdAt: 1 });
  failingHandle.bind(failingSession);
  let failStarted!: () => void;
  let releaseFail!: () => void;
  const failStartedPromise = new Promise<void>((resolve) => { failStarted = resolve; });
  const closeDrainErr = new Error("drain failed on close");
  failingHandle.failAppendError = closeDrainErr;
  failingHandle.appendGate = () => {
    failStarted();
    return new Promise<void>((resolve) => { releaseFail = resolve; });
  };

  const failingCommit = failingSession.commit(turnStart(1, 10));
  await failStartedPromise;
  const closePromise = failingHandle.close();
  releaseFail();

  await assert.rejects(failingCommit, (err) => err === closeDrainErr);
  await assert.rejects(closePromise, (err) => err === closeDrainErr);
  assert.equal(failingHandle.closeUnderlyingCalls, 1);
  await assert.rejects(failingHandle.close(), (err) => err === closeDrainErr);
  assert.equal(failingHandle.closeUnderlyingCalls, 1);
});

test("目录投影 put 瞬时失败不提前推进已保存计数，close 时自动补写成功", async () => {
  const header: SessionHeader = { sessionId: "s-proj-retry", createdAt: 1 };
  const session = new Session(header);
  const handle = new TestManagedHandle(header, "write");
  const projectionStore = new InMemoryProjectionStore();
  const projectionErrors: unknown[] = [];

  handle.bind(session, {
    projectionStore,
    onProjectionError: (err) => { projectionErrors.push(err); },
  });

  const transientErr = new Error("SQLITE_BUSY");
  projectionStore.failNextError = transientErr;

  await session.commitBatch(() => [
    turnStart(1, 100),
    userMsg("u-1", 1, 110),
    turnEnd(1, 120),
  ]);
  await delay(15);

  assert.deepEqual(projectionErrors, [transientErr]);
  assert.equal(await projectionStore.get("s-proj-retry"), undefined);

  // 无新事件时关闭句柄，flushAndClose 应检测到尚未成功落盘并补写成功
  await handle.close();
  assert.deepEqual(await projectionStore.get("s-proj-retry"), {
    sessionId: "s-proj-retry",
    eventCount: 3,
    inheritedEventCount: 0,
    metadata: { blank: false, lastPromptAt: 110 },
  });
});
