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
  failReadCoverage = false;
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
    if (this.failReadCoverage) {
      throw new RangeError("committed prefix does not cover target");
    }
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

test("单轨 appendBatch 接受成对 compaction/prune 与 tool/result 替换并移除暂存接口", async () => {
  assert.equal("commitStaged" in Session.prototype, false);
  assert.equal("stagedOccupied" in Session.prototype, false);

  const { header, session, toolResult } = createSessionWithToolResult();
  const handle = new TestManagedHandle(header, "write", 0, session.snapshot().events);
  handle.bind(session, { writeWindowMs: 500 });

  // 单条 append 必须拒绝 compaction/prune
  const beforeInvalid = session.snapshot();
  assert.throws(() => {
    session.append({
      type: "compaction/prune",
      time: 16,
      data: { shadowedSeq: toolResult.seq, beforeTokens: 120 },
    });
  }, /修剪/);

  // 孤立 compaction/prune 整批拒绝
  assert.throws(() => {
    session.appendBatch(() => [{
      type: "compaction/prune",
      time: 16,
      data: { shadowedSeq: toolResult.seq, beforeTokens: 120 },
    }]);
  }, /修剪/);

  // 不匹配的替换（例如 append 而非 replace）整批拒绝
  assert.throws(() => {
    session.appendBatch(() => [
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
    ]);
  }, /修剪/);

  assert.deepEqual(session.snapshot(), beforeInvalid);
  assert.equal(session.replaceGeneration, 0);

  // 验证成对提交：在首条通知触发前整批已进入会话与缓冲
  const seenTypes: string[] = [];
  let seqAtFirstNotification = -1;
  session.on("session/event", (event) => {
    if (seenTypes.length === 0) seqAtFirstNotification = session.seq;
    seenTypes.push(event.type);
  });

  const batch = session.appendBatch(() => [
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

  // 原始 tool/result 仍完整保留在 snapshot 中
  const allEvents = session.snapshot().events;
  assert.equal(allEvents[toolResult.seq]?.type, "tool/result");
  assert.deepEqual(
    (allEvents[toolResult.seq] as Extract<SessionEvent, { type: "tool/result" }>).data.message.content[0].content,
    [{ type: "text", text: "very long tool output" }],
  );

  // deriveSurfaceNodes() 显示替换后的节点
  const surface = session.deriveSurfaceNodes();
  const surfaceTool = surface.at(-1);
  assert.equal(surfaceTool?.type, "tool/result");
  assert.equal(surfaceTool?.seq, batch[1]!.seq);

  // flush 后整对作为单个原子批次提交到底层存储
  await session.flush();
  assert.equal(handle.appendCalls.length, 1);
  assert.deepEqual(handle.appendCalls[0]?.map((e) => e.type), ["compaction/prune", "tool/result"]);
  await handle.close();
});

test("固定窗口批处理合并单条事件、隔离在途写入并保留 appendBatch 原子边界", async () => {
  const header: SessionHeader = { sessionId: "s-window", createdAt: 1 };
  const session = new Session(header);
  const handle = new TestManagedHandle(header);
  handle.bind(session, { writeWindowMs: 40 });

  // 固定窗口内连续单条追加不重置截止时间，合并为一个批次
  session.append(turnStart(1, 10));
  await delay(15);
  session.append(userMsg("u-1", 1, 11));
  await delay(10);
  session.append(turnEnd(1, 12));

  await delay(45);
  assert.equal(handle.appendCalls.length, 1);
  assert.deepEqual(handle.appendCalls[0]?.map((e) => e.seq), [0, 1, 2]);

  // 在途写入期间的新事件进入下一批次
  let releaseInFlight!: () => void;
  let inFlightStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => { inFlightStarted = resolve; });
  handle.appendGate = () => {
    inFlightStarted();
    return new Promise<void>((resolve) => { releaseInFlight = resolve; });
  };

  session.append(turnStart(2, 20));
  await startedPromise;
  // 此时批次 [3] 正在写入，追加 [4] 应进入下一批次
  handle.appendGate = undefined;
  session.append(turnEnd(2, 21));
  releaseInFlight();

  await session.flush();
  assert.equal(handle.appendCalls.length, 3);
  assert.deepEqual(handle.appendCalls[1]?.map((e) => e.seq), [3]);
  assert.deepEqual(handle.appendCalls[2]?.map((e) => e.seq), [4]);

  // appendBatch 保留原子边界，不与前后单条事件合并也不被拆分
  session.append(turnStart(3, 30));
  session.appendBatch(() => [
    userMsg("u-3", 3, 31),
    turnEnd(3, 32),
  ]);
  session.append(turnStart(4, 33));

  await session.flush();
  assert.deepEqual(
    handle.appendCalls.slice(3).map((b) => b.map((e) => e.seq)),
    [[5], [6, 7], [8]],
  );
  await handle.close();
});

test("写入失败保留队头批次、暂停自动定时器并在恢复后按序自愈，且校验已提交覆盖", async () => {
  const header: SessionHeader = { sessionId: "s-fail", createdAt: 1 };
  const session = new Session(header);
  const handle = new TestManagedHandle(header);
  const reportedErrors: unknown[] = [];
  handle.bind(session, {
    writeWindowMs: 25,
    onError: (err) => { reportedErrors.push(err); },
  });

  const diskError = new Error("disk temporarily full");
  handle.failAppendError = diskError;

  session.append(turnStart(1, 10));
  await delay(50);

  // 后台排空失败后触发 onError 并暂停自动定时器
  assert.equal(reportedErrors.length, 1);
  assert.equal(reportedErrors[0], diskError);
  assert.equal(handle.committed.length, 0);

  // 暂停期间新事件排在失败队头之后，不触发后台提交
  session.append(userMsg("u-1", 1, 11));
  await delay(60);
  assert.equal(reportedErrors.length, 1);
  assert.equal(handle.committed.length, 0);

  // 显式 flush 在故障未恢复时向上传播错误
  await assert.rejects(session.flush(), (err) => err === diskError);

  // 存储恢复后显式 flush 按精确 seq 顺序提交失败队头与后续事件
  handle.failAppendError = undefined;
  session.append(turnEnd(1, 12));
  await session.flush();

  assert.deepEqual(handle.committed.map((e) => e.seq), [0, 1, 2]);
  assert.deepEqual(
    handle.appendCalls.map((b) => b.map((e) => e.seq)),
    [[0], [1], [2]],
  );

  // 恢复后自动定时器恢复正常工作
  session.append(turnStart(2, 20));
  await delay(50);
  assert.deepEqual(handle.committed.map((e) => e.seq), [0, 1, 2, 3]);

  // 若底层 readCommitted(eventCount, 0) 覆盖检查失败，session.flush() 拒绝
  handle.failReadCoverage = true;
  await assert.rejects(session.flush(), /committed prefix/);
  handle.failReadCoverage = false;

  await handle.close();
});

test("非阻塞目录投影协调器按 initialCommit、turn/end、事件数阈值、时间阈值与 close 节流触发并隔离投影错误", async () => {
  const header: SessionHeader = { sessionId: "s-proj", createdAt: 1 };
  const session = new Session(header);
  const handle = new TestManagedHandle(header);
  const projectionStore = new InMemoryProjectionStore();
  const projectionErrors: unknown[] = [];

  handle.bind(session, {
    writeWindowMs: 15,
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
  session.append(turnStart(1, 100));
  session.append(userMsg("u-1", 1, 110));
  session.append(turnEnd(1, 120));
  await session.flush();
  await delay(15);
  assert.equal(projectionStore.puts.length, 2);
  assert.deepEqual(projectionStore.puts[1], {
    sessionId: "s-proj",
    eventCount: 3,
    inheritedEventCount: 0,
    metadata: { blank: false, lastPromptAt: 110 },
  });

  // (iii) 达到事件数阈值 (3) 时即使没有 turn/end 也触发投影
  session.append(turnStart(2, 200));
  session.append({ type: "step/start", time: 201, data: { turn: 2, step: 1 } });
  session.append({ type: "step/end", time: 202, data: { turn: 2, step: 1 } });
  await session.flush();
  await delay(15);
  assert.equal(projectionStore.puts.length, 3);
  assert.equal(projectionStore.puts[2]?.eventCount, 6);

  // (iv) 未达事件数阈值且无 turn/end 时，超过时间阈值 (40ms) 触发投影
  session.append(userMsg("u-2", 2, 250));
  await session.flush();
  assert.equal(projectionStore.puts.length, 3);
  await delay(65);
  assert.equal(projectionStore.puts.length, 4);
  assert.deepEqual(projectionStore.puts[3], {
    sessionId: "s-proj",
    eventCount: 7,
    inheritedEventCount: 0,
    metadata: { blank: false, lastPromptAt: 250 },
  });

  // (v) 投影写入错误完全隔离，不阻断 append / flush / close，且 close() 触发尾批投影
  const projErr = new Error("projection store unavailable");
  projectionStore.alwaysFailError = projErr;

  session.append(userMsg("u-3", 2, 300));
  await session.flush();
  await handle.close();

  assert.equal(handle.committed.length, 8);
  assert.ok(projectionErrors.length >= 1);
  assert.equal(projectionErrors[0], projErr);
  assert.equal(projectionStore.puts.at(-1)?.eventCount, 8);
  assert.equal(projectionStore.puts.at(-1)?.metadata.lastPromptAt, 300);
});

test("ManagedSessionHandle.bind 护栏、unbound/bound flush 与 close 幂等释放", async () => {
  const header: SessionHeader = { sessionId: "s-guard", createdAt: 1 };

  // 只读句柄禁止 bind
  const readHandle = new TestManagedHandle(header, "read");
  assert.throws(() => readHandle.bind(new Session(header)), /只读|write/);
  await readHandle.close();

  // 未绑定写句柄 flush 直接调用 flushCommitted
  const unboundHandle = new TestManagedHandle(header, "write");
  await unboundHandle.flush();
  assert.equal(unboundHandle.flushCommittedCalls, 1);
  assert.equal(unboundHandle.exposedIsBound, false);

  // 重复 bind 抛出
  const session = new Session(header);
  unboundHandle.bind(session, { writeWindowMs: 200 });
  assert.equal(unboundHandle.exposedIsBound, true);
  assert.throws(() => unboundHandle.bind(session), /已绑定/);

  // 绑定后的 handle.flush() 排空缓冲并调用 flushCommitted，不发生重入死锁
  session.append(turnStart(1, 10));
  await unboundHandle.flush();
  assert.equal(unboundHandle.committed.length, 1);
  assert.equal(unboundHandle.flushCommittedCalls, 2);

  // close 幂等且关闭后禁止 bind
  await Promise.all([unboundHandle.close(), unboundHandle.close()]);
  assert.equal(unboundHandle.closeUnderlyingCalls, 1);
  assert.equal(unboundHandle.exposedIsBound, false);
  assert.throws(() => unboundHandle.bind(new Session(header)), /已关闭/);

  // 即使 close 期间排空失败，仍必须调用 closeUnderlying()
  const failingHandle = new TestManagedHandle({ sessionId: "s-close-fail", createdAt: 1 }, "write");
  const failingSession = new Session({ sessionId: "s-close-fail", createdAt: 1 });
  failingHandle.bind(failingSession, { writeWindowMs: 500 });
  const closeDrainErr = new Error("drain failed on close");
  failingHandle.failAppendError = closeDrainErr;
  failingSession.append(turnStart(1, 10));

  await assert.rejects(failingHandle.close(), (err) => err === closeDrainErr);
  assert.equal(failingHandle.closeUnderlyingCalls, 1);
  // 重复调用 close 共享同一次关闭结果，不重复调用 closeUnderlying
  await assert.rejects(failingHandle.close(), (err) => err === closeDrainErr);
  assert.equal(failingHandle.closeUnderlyingCalls, 1);

  // 关闭后 read / append / flush 均拒绝
  await assert.rejects(unboundHandle.read(), /已关闭/);
  await assert.rejects(unboundHandle.append([]), /已关闭/);
  await assert.rejects(unboundHandle.flush(), /已关闭/);

  // 只读句柄与已绑定句柄禁止直接 append，且 bind 拒绝身份或继承计数不匹配的 Session
  const roHandle = new TestManagedHandle(header, "read");
  await assert.rejects(roHandle.append([]), /只读/);
  await roHandle.close();

  const idMismatchHandle = new TestManagedHandle(header, "write");
  assert.throws(() => idMismatchHandle.bind(new Session({ sessionId: "other", createdAt: 1 })), /不匹配/);
  const boundHandle = new TestManagedHandle(header, "write");
  boundHandle.bind(new Session(header));
  await assert.rejects(boundHandle.append([]), /已绑定/);
  await boundHandle.close();
  await idMismatchHandle.close();
});

test("close 异步排空期间并发 read/append/flush 立即拒绝，防止假成功与写竞态", async () => {
  const header: SessionHeader = { sessionId: "s-close-race", createdAt: 1 };
  const session = new Session(header);
  const handle = new TestManagedHandle(header, "write");
  handle.bind(session, { writeWindowMs: 500 });

  let drainStarted!: () => void;
  let releaseDrain!: () => void;
  const started = new Promise<void>((resolve) => { drainStarted = resolve; });
  handle.appendGate = () => {
    drainStarted();
    return new Promise<void>((resolve) => { releaseDrain = resolve; });
  };

  session.append(turnStart(1, 10));
  const closePromise = handle.close();
  await started;

  await assert.rejects(handle.flush(), /已关闭/);
  await assert.rejects(handle.append([]), /已关闭/);
  await assert.rejects(handle.read(), /已关闭/);
  assert.equal(handle.flushCommittedCalls, 0);

  releaseDrain();
  await closePromise;
  assert.equal(handle.committed.length, 1);
  assert.equal(handle.closeUnderlyingCalls, 1);
});

test("目录投影 put 瞬时失败不提前推进已保存计数，close 时自动补写成功", async () => {
  const header: SessionHeader = { sessionId: "s-proj-retry", createdAt: 1 };
  const session = new Session(header);
  const handle = new TestManagedHandle(header, "write");
  const projectionStore = new InMemoryProjectionStore();
  const projectionErrors: unknown[] = [];

  handle.bind(session, {
    writeWindowMs: 200,
    projectionStore,
    onProjectionError: (err) => { projectionErrors.push(err); },
  });

  const transientErr = new Error("SQLITE_BUSY");
  projectionStore.failNextError = transientErr;

  session.append(turnStart(1, 100));
  session.append(userMsg("u-1", 1, 110));
  session.append(turnEnd(1, 120));
  await session.flush();
  // 等待 turn/end 触发的非阻塞 put 执行并遭遇瞬时失败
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
