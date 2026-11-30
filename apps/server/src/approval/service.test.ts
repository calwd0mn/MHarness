import assert from "node:assert/strict";
import { test } from "node:test";
import { Session, type SessionEvent } from "@mharness/session/server";
import { ApprovalCheckpointError, ApprovalService } from "./service.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fixture(onCommit: (events: readonly SessionEvent[]) => Promise<void> = async () => {}) {
  const session = new Session({ sessionId: "s", createdAt: 0 });
  session.append({ type: "assistant/message", surfaceOp: "append", data: { turn: 1, step: 1, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true, message: { id: "a", role: "assistant", source: { provider: "p", model: "m" }, content: [{ type: "tool-call", id: "c", name: "t", arguments: "{}" }] } } });
  session.append({ type: "tool/call", data: { turn: 1, step: 1, callId: "c", name: "t", arguments: "{}" } });
  const operation = session.append({ type: "tool/operation", data: { turn: 1, step: 1, callId: "c", operationId: "o", toolName: "t", toolVersion: "1", validatedArgs: {} } });
  session.bindCommitter({ commit: onCommit });
  return { session, operation };
}

test("审批先落盘 approval/asked，并发同 operation 请求仅提交一次 asked 并共用交互与持久决定", async () => {
  const gate = deferred<void>();
  let askedCommits = 0;
  const { session, operation } = fixture(async (events) => {
    if (events.some((e) => e.type === "approval/asked")) {
      askedCommits++;
      await gate.promise;
    }
  });
  let calls = 0;
  let resolve!: (outcome: "allowed-once") => void;
  let notify!: () => void;
  const requested = new Promise<void>((r) => { notify = r; });
  const service = new ApprovalService(() => { calls++; notify(); return new Promise((r) => { resolve = r; }); });

  const one = service.request(session, operation, "reason", new AbortController().signal);
  const two = service.request(session, operation, "reason", new AbortController().signal);
  await Promise.resolve();

  // asked 尚未落盘前不得调用审批渠道，且两次并发请求只发起一次 asked 提交
  assert.equal(askedCommits, 1);
  assert.equal(calls, 0);
  assert.equal(session.snapshot().events.filter((e) => e.type === "approval/asked").length, 0);

  gate.resolve();
  await requested;
  assert.equal(calls, 1);
  resolve("allowed-once");
  assert.deepEqual(await Promise.all([one, two]), ["allowed-once", "allowed-once"]);
  assert.equal(session.snapshot().events.filter((e) => e.type === "approval/asked").length, 1);
  assert.equal(session.snapshot().events.filter((e) => e.type === "approval/decided").length, 1);
});

test("approval/asked 落盘期间取消则短路跳过审批渠道并结算为 cancelled", async () => {
  const gate = deferred<void>();
  const { session, operation } = fixture(async (events) => {
    if (events.some((e) => e.type === "approval/asked")) {
      await gate.promise;
    }
  });
  let channelCalls = 0;
  const service = new ApprovalService(() => { channelCalls++; return Promise.resolve("allowed-once"); });
  const controller = new AbortController();

  const task = service.request(session, operation, "reason", controller.signal);
  await Promise.resolve();
  controller.abort();
  gate.resolve();

  assert.equal(await task, "cancelled");
  assert.equal(channelCalls, 0);
  const decided = session.snapshot().events.find((e) => e.type === "approval/decided");
  assert.ok(decided && decided.type === "approval/decided");
  assert.equal(decided.data.outcome, "cancelled");
});

test("approval/asked 与 approval/decided 提交失败均抛 ApprovalCheckpointError、内存零污染且不进入下游", async () => {
  let calls = 0;
  let bodies = 0;
  const disk = new Error("disk");
  const isCheckpointError = (error: unknown) => error instanceof ApprovalCheckpointError && error.cause === disk;

  const failedAsked = fixture(async () => { throw disk; });
  const service = new ApprovalService(() => { calls++; return Promise.resolve("allowed-once"); });
  const run = async (value: ReturnType<typeof fixture>) => {
    if (await service.request(value.session, value.operation, "r", new AbortController().signal) === "allowed-once") bodies++;
  };
  await assert.rejects(run(failedAsked), isCheckpointError);
  assert.equal(calls, 0);
  assert.equal(failedAsked.session.snapshot().events.filter((e) => e.type === "approval/asked").length, 0);

  let count = 0;
  const failedDecided = fixture(async () => { if (++count === 2) throw disk; });
  await assert.rejects(run(failedDecided), isCheckpointError);
  assert.equal(bodies, 0);
  assert.equal(failedDecided.session.snapshot().events.filter((e) => e.type === "approval/decided").length, 0);
});

test("HTTP 与渠道竞争只保存一个决定，结算后释放渠道", async () => {
  const { session, operation } = fixture();
  let channelSignal!: AbortSignal;
  let channelReply!: (outcome: "rejected") => void;
  let channelEntered!: () => void;
  const entered = new Promise<void>((resolve) => { channelEntered = resolve; });
  const service = new ApprovalService((_asked, _operation, signal) => {
    channelSignal = signal;
    channelEntered();
    return new Promise((resolve) => { channelReply = resolve; });
  });
  const waiting = service.request(session, operation, "r", new AbortController().signal);
  await entered;
  const asked = session.snapshot().events.find((event) => event.type === "approval/asked");
  assert.ok(asked && asked.type === "approval/asked");
  const result = await service.respond("s", asked.data.id, "allowed-once", session.snapshot().events, session);
  assert.deepEqual(result, { status: 200, body: { id: asked.data.id, outcome: "allowed-once" } });
  assert.equal(await waiting, "allowed-once");
  assert.equal(channelSignal.aborted, true);
  channelReply("rejected");
  await Promise.resolve();
  assert.equal(session.snapshot().events.filter((event) => event.type === "approval/decided").length, 1);
  assert.equal((await service.respond("s", asked.data.id, "rejected", session.snapshot().events, session)).status, 409);
});

test("取消使用首次信号，无渠道提交 unavailable，已关闭操作不重新交互", async () => {
  const { session, operation } = fixture();
  const first = new AbortController();
  const second = new AbortController();
  const service = new ApprovalService();
  const waiting = service.request(session, operation, "r", first.signal);
  const repeat = service.request(session, operation, "r", second.signal);
  let settled = false;
  void waiting.then(() => { settled = true; });
  second.abort();
  await Promise.resolve();
  assert.equal(settled, false);
  first.abort();
  assert.deepEqual(await Promise.all([waiting, repeat]), ["cancelled", "cancelled"]);
  const other = fixture();
  assert.equal(await new ApprovalService(null).request(other.session, other.operation, "r", new AbortController().signal), "unavailable");
  await other.session.commit({ type: "turn/end", data: { turn: 1, reason: { kind: "interrupted" } } });
  await assert.rejects(new ApprovalService().request(other.session, other.operation, "r", new AbortController().signal), /关闭/);
});

test("决定提交失败后内存无 decided 且后续相同决定可重新提交成功", async () => {
  let commits = 0;
  const disk = new Error("disk");
  const { session, operation } = fixture(async () => { if (++commits === 2) throw disk; });
  const service = new ApprovalService();
  const waiting = service.request(session, operation, "r", new AbortController().signal);
  // 等待 asked 落盘
  await new Promise<void>((resolve) => setImmediate(resolve));
  const asked = session.snapshot().events.find((e) => e.type === "approval/asked");
  assert.ok(asked && asked.type === "approval/asked");
  const response = service.respond("s", asked.data.id, "allowed-once", session.snapshot().events, session);
  const check = (error: unknown) => error instanceof ApprovalCheckpointError && error.cause === disk;
  await assert.rejects(response, check);
  await assert.rejects(waiting, check);
  assert.equal(session.snapshot().events.filter((e) => e.type === "approval/decided").length, 0);

  // 重新发起等待后答复可成功落盘
  const waiting2 = service.request(session, operation, "r", new AbortController().signal);
  const retry = await service.respond("s", asked.data.id, "allowed-once", session.snapshot().events, session);
  assert.equal(retry.status, 200);
  assert.equal(await waiting2, "allowed-once");
  assert.equal(commits, 3);
});

test("渠道失败保留原错误，不作为检查点失败", async () => {
  const { session, operation } = fixture();
  const failure = new Error("channel");
  const service = new ApprovalService(() => Promise.reject(failure));
  await assert.rejects(service.request(session, operation, "r", new AbortController().signal), (error: unknown) => error === failure && !(error instanceof ApprovalCheckpointError));
});

test("已有持久决定时重复 request 与 respond 直接返回已落盘决定而不再触发写入", async () => {
  let commits = 0;
  const { session, operation } = fixture(async () => { commits++; });
  const service = new ApprovalService(null);
  assert.equal(await service.request(session, operation, "r", new AbortController().signal), "unavailable");
  assert.equal(commits, 2);
  const asked = session.snapshot().events.find((event) => event.type === "approval/asked");
  assert.ok(asked && asked.type === "approval/asked");
  assert.equal(await service.request(session, operation, "r", new AbortController().signal), "unavailable");
  const resp = await service.respond("s", asked.data.id, "rejected", session.snapshot().events, session);
  assert.deepEqual(resp, { status: 409, body: { id: asked.data.id, outcome: "unavailable" } });
  assert.equal(commits, 2);
});

test("没有 asked 的已结束操作不会创建审批", async () => {
  const { session, operation } = fixture();
  await session.commit({ type: "turn/end", data: { turn: 1, reason: { kind: "interrupted" } } });
  const count = session.seq;
  let calls = 0;
  const service = new ApprovalService(() => { calls++; return null; });
  await assert.rejects(service.request(session, operation, "r", new AbortController().signal), /关闭/);
  assert.equal(session.seq, count);
  assert.equal(calls, 0);
});

test("approval/asked 同步发布瞬间立即调用 respond() 衔接无空窗并返回 200", async () => {
  const { session, operation } = fixture();
  const service = new ApprovalService();
  let responsePromise: ReturnType<ApprovalService["respond"]> | undefined;
  const unsubscribe = session.on("session/event", (event) => {
    if (event.type === "approval/asked") {
      responsePromise = service.respond(session.header.sessionId, event.data.id, "allowed-once", session.snapshot().events, session);
    }
  });
  try {
    const outcome = await service.request(session, operation, "need approval", new AbortController().signal);
    assert.equal(outcome, "allowed-once");
    assert.ok(responsePromise);
    const response = await responsePromise;
    assert.equal(response.status, 200);
    assert.equal("outcome" in response.body ? response.body.outcome : undefined, "allowed-once");
  } finally {
    unsubscribe();
  }
});
