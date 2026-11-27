import assert from "node:assert/strict";
import { test } from "node:test";
import { Session } from "@mharness/session/server";
import { LlmRuntime } from "../model/runtime.ts";
import { LlmError } from "../model/adapter.ts";
import { SessionWriter } from "../../../../packages/session/src/writer.ts";
import { CompactionCheckpointError } from "./compaction-lifecycle.ts";
import { settleCompactionSummary } from "./settle-compaction-summary.ts";
import { createModelTurnDriver } from "./model-turn.ts";
import { ReActAgent } from "./react-agent.ts";

function fixture(generate: ConstructorParameters<typeof LlmRuntime>[0][string]) {
  const session = new Session({ sessionId: "settlement", createdAt: 1 });
  for (const [id, text] of [["old", "old ".repeat(500)], ["tail", "tail"]]) {
    session.append({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  }
  session.bindCheckpoint(async () => {});
  const runtime = new LlmRuntime({ mock: generate });
  const controller = new AbortController();
  return { session, controller, context: { session, turn: null, signal: controller.signal }, options: { runtime, businessModel: runtime.prepare({ provider: "mock", model: "m" }), businessTools: [], retainTokens: 0 } };
}

test("模型失败写安全终态并保留结构化结论", async () => {
  const failure = { kind: "error", failure: { code: "UNKNOWN", message: "provider secret" } } as const;
  const f = fixture({ async *generate() { yield { type: "finish", reason: failure }; } });
  const result = await settleCompactionSummary(f.context, f.options);
  assert.equal(result.status, "settled");
  assert.equal(result.outcome, "failed");
  assert.equal(result.source.status, "model-not-completed");
  assert.deepEqual(result.original, { present: false });
  const end = f.session.snapshot().events.at(-1);
  assert.equal(end?.type, "compaction/end");
  assert.equal(end.data.status, "failed");
  assert.doesNotMatch(JSON.stringify(end.data.reason), /provider secret/);
});

for (const primary of [new LlmError("UNKNOWN"), undefined]) {
  test(`真实运行时保留 Adapter 抛出的原值 ${primary === undefined ? "undefined" : "LlmError"}`, async () => {
    const f = fixture({ async *generate(): AsyncGenerator<never> { throw primary; } });
    const result = await settleCompactionSummary(f.context, f.options);
    assert.equal(result.status, "settled");
    assert.equal(result.outcome, "failed");
    assert.equal(result.source.status, "model-not-completed");
    assert.equal(result.original.present, true);
    if (result.original.present) assert.ok(Object.is(result.original.value, primary));
  });
}

test("失败终态检查点失败时抛出 CompactionCheckpointError 并保留已入队的闭合终态", async () => {
  const primary = new LlmError("UNKNOWN");
  const storage = new Error("storage failure");
  const f = fixture({ async *generate(): AsyncGenerator<never> { throw primary; } });
  const session = new Session({ sessionId: "adapter-storage-failure", createdAt: 1 });
  for (const event of f.session.snapshot().events) if (event.type === "user/message") session.append({ type: "user/message", surfaceOp: "append", data: event.data });
  let calls = 0;
  session.bindCheckpoint(async () => { if (++calls === 2) throw storage; });
  await assert.rejects(
    settleCompactionSummary({ ...f.context, session }, f.options),
    (error: unknown) => error instanceof CompactionCheckpointError && error.cause === storage,
  );
  const ends = session.snapshot().events.filter((event) => event.type === "compaction/end");
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.data.status, "failed");
  assert.doesNotMatch(JSON.stringify(ends[0]?.data.reason), /storage failure/);
});

const hostile = new Error("private");
Object.defineProperty(hostile, "name", { get() { throw new Error("name getter"); } });
const revoked = Proxy.revocable({}, {});
revoked.revoke();
const hostileDiagnostics = new LlmError("TRANSPORT", { get httpStatus(): number { throw new Error("diagnostics getter"); } });
for (const [label, primary] of [["name getter", hostile], ["revoked proxy", revoked.proxy], ["diagnostics getter", hostileDiagnostics]] as const) {
  test(`真实运行时保留无法安全归一化的 Adapter 原值 ${label}`, async () => {
    const f = fixture({ async *generate(): AsyncGenerator<never> { throw primary; } });
    const result = await settleCompactionSummary(f.context, f.options);
    assert.equal(result.status, "settled");
    assert.equal(result.outcome, "failed");
    assert.equal(result.source.status, "model-not-completed");
    if (result.source.status === "model-not-completed") assert.deepEqual(result.source.finishReason, new LlmError("UNKNOWN").toFinishReason());
    assert.equal(result.original.present, true);
    if (result.original.present) assert.ok(Object.is(result.original.value, primary));
  });
}

test("真实运行时保留 Adapter 抛出的 ABORTED 原值", async () => {
  const primary = new LlmError("ABORTED");
  const f = fixture({ async *generate(): AsyncGenerator<never> { throw primary; } });
  const result = await settleCompactionSummary(f.context, f.options);
  assert.equal(result.status, "settled");
  assert.equal(result.outcome, "cancelled");
  assert.equal(result.original.present, true);
  if (result.original.present) assert.ok(Object.is(result.original.value, primary));
});

for (const terminal of [new LlmError("UNKNOWN").toFinishReason(), { kind: "aborted" } as const]) {
  test(`真实运行时清理异常不覆盖已观察的 ${terminal.kind} 终态`, async () => {
    const f = fixture({ async *generate() { try { yield { type: "finish", reason: terminal }; } finally { throw new Error("cleanup"); } } });
    const result = await settleCompactionSummary(f.context, f.options);
    assert.equal(result.status, "settled");
    assert.equal(result.outcome, terminal.kind === "aborted" ? "cancelled" : "failed");
    assert.deepEqual(result.original, { present: false });
    assert.equal(result.source.status, "model-not-completed");
    if (result.source.status === "model-not-completed") assert.equal(result.source.finishReason, terminal);
  });
}

test("Adapter 已交付失败终态时，迟到取消不覆盖失败", async () => {
  const failure = new LlmError("UNKNOWN").toFinishReason();
  let deliver: (value: IteratorResult<{ type: "finish"; reason: typeof failure }>) => void = () => assert.fail();
  let ready: () => void = () => assert.fail();
  const entered = new Promise<void>(resolve => { ready = resolve; });
  const f = fixture({
    generate() {
      return { [Symbol.asyncIterator]() {
        return {
          next() {
            return new Promise<IteratorResult<{ type: "finish"; reason: typeof failure }>>(resolve => {
              deliver = resolve;
              ready();
            });
          },
          async return() { return { done: true, value: undefined } as const; },
        };
      } };
    },
  });
  const pending = settleCompactionSummary(f.context, f.options);
  await entered;
  deliver({ done: false, value: { type: "finish", reason: failure } });
  f.controller.abort("迟到取消");
  const settled = await pending;
  assert.equal(settled.status, "settled");
  assert.equal(settled.outcome, "failed");
  assert.equal(settled.source.status, "model-not-completed");
  assert.equal(settled.source.finishReason, failure);
});

test("清理期间迟到取消不能覆盖已观察模型失败", async () => {
  let entered!: () => void;
  let release!: () => void;
  const entering = new Promise<void>((resolve) => { entered = resolve; });
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const failure = new LlmError("UNKNOWN").toFinishReason();
  const f = fixture({ async *generate() { try { yield { type: "finish", reason: failure }; } finally { entered(); await waiting; } } });
  const work = settleCompactionSummary(f.context, f.options);
  await entering;
  f.controller.abort("late");
  release();
  const result = await work;
  assert.equal(result.status, "settled");
  assert.equal(result.outcome, "failed");
  assert.equal(result.source.status, "model-not-completed");
  if (result.source.status === "model-not-completed") assert.equal(result.source.finishReason, failure);
});

test("生成抛出 undefined 与无原错的领域拒绝可区分", async () => {
  const f = fixture({ async *generate() { yield { type: "finish", reason: { kind: "stop" } }; } });
  const direct = { ...f.options.businessModel, async *generate(): AsyncGenerator<never> { throw undefined; } };
  const result = await settleCompactionSummary(f.context, { ...f.options, runtime: { prepare: () => direct } });
  assert.equal(result.status, "settled");
  assert.equal(result.outcome, "failed");
  assert.deepEqual(result.original, { present: true, value: undefined });
  assert.equal(result.source.status, "generation-failed");
});

test("直接模型的失败终态先于清理异常及迟到取消", async () => {
  const failure = { kind: "error", failure: { code: "UNKNOWN", message: "original" } } as const;
  const f = fixture({ async *generate() {} });
  const direct = { ...f.options.businessModel, async *generate() { try { yield { type: "finish" as const, reason: failure }; } finally { f.controller.abort("late"); throw new Error("cleanup"); } } };
  const result = await settleCompactionSummary(f.context, { ...f.options, runtime: { prepare: () => direct } });
  assert.equal(result.status, "settled");
  assert.equal(result.outcome, "failed");
  assert.equal(result.source.status, "model-not-completed");
  if (result.source.status === "model-not-completed") assert.equal(result.source.finishReason, failure);
});

test("真实写入器确认失败终态且不持久化原始异常", async () => {
  const session = new Session({ sessionId: "writer", createdAt: 1 });
  for (const [id, text] of [["old", "old ".repeat(500)], ["tail", "tail"]]) session.append({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  const records = [...session.snapshot().events];
  const writer = new SessionWriter(session, { append: async (events) => { records.push(...events); }, flush: async () => {}, read: async () => records }, { onError: () => assert.fail() });
  try {
    const runtime = new LlmRuntime({ mock: { async *generate() { yield { type: "finish", reason: { kind: "error", failure: { code: "UNKNOWN", message: "private provider error" } } }; } } });
    const result = await settleCompactionSummary({ session, turn: null, signal: new AbortController().signal }, { runtime, businessModel: runtime.prepare({ provider: "mock", model: "m" }), businessTools: [], retainTokens: 0 });
    assert.equal(result.status, "settled");
    assert.equal(result.outcome, "failed");
    assert.deepEqual(records.map((event) => event.type), ["user/message", "user/message", "compaction/start", "compaction/end"]);
    assert.doesNotMatch(JSON.stringify(records), /private provider error/);
  } finally { await writer.close(); }
});

test("start 已确认后本地取消保留原值且不启动模型", async () => {
  const f = fixture({ async *generate() { assert.fail("不能调用模型"); } });
  const session = new Session({ sessionId: "cancel", createdAt: 1 });
  for (const event of f.session.snapshot().events) {
    if (event.type === "user/message") session.append({ type: "user/message", surfaceOp: "append", data: event.data });
  }
  const reason = { detail: "private cancellation" };
  let calls = 0;
  session.bindCheckpoint(async () => { if (++calls === 1) f.controller.abort(reason); });
  const result = await settleCompactionSummary({ ...f.context, session }, f.options);
  assert.equal(result.status, "settled");
  assert.equal(result.outcome, "cancelled");
  assert.deepEqual(result.original, { present: true, value: reason });
  assert.equal(calls, 2);
  assert.doesNotMatch(JSON.stringify(session.snapshot().events), /private cancellation/);
});

test("start 检查点失败时追加闭合 compaction/end 并抛出 CompactionCheckpointError，模型调用次数为 0", async () => {
  let generated = 0;
  const f = fixture({ async *generate() { generated++; yield { type: "finish", reason: { kind: "stop" } }; } });
  const session = new Session({ sessionId: "start-checkpoint", createdAt: 1 });
  for (const event of f.session.snapshot().events) {
    if (event.type === "user/message") session.append({ type: "user/message", surfaceOp: "append", data: event.data });
  }
  const failure = new Error("start checkpoint");
  session.bindCheckpoint(async () => { throw failure; });
  await assert.rejects(
    settleCompactionSummary({ ...f.context, session }, f.options),
    (error: unknown) => error instanceof CompactionCheckpointError && error.cause === failure,
  );
  assert.equal(generated, 0);
  const tail = session.snapshot().events.slice(2);
  assert.deepEqual(tail.map(e => e.type), ["compaction/start", "compaction/end"]);
  assert.equal(tail[1]?.type === "compaction/end" && tail[1].data.status, "failed");
});

test("成功批次检查点回滚时不补写第二个 compaction/end，故障恢复后按原 seq 自愈落盘", async () => {
  const session = new Session({ sessionId: "success-rollback", createdAt: 1 });
  for (const [id, text] of [["old", "old ".repeat(500)], ["tail", "tail"]]) {
    session.append({ type: "user/message", surfaceOp: "append", data: { id, role: "user", source: { kind: "user" }, turn: 1, requestId: id, content: [{ type: "text", text }] } });
  }
  const records = [...session.snapshot().events];
  const fault = new Error("sqlite-busy");
  let failSuccess = true;
  let writes = 0;
  const writer = new SessionWriter(session, {
    append: async (events) => {
      if (failSuccess && ++writes === 2) throw fault;
      records.push(...events);
    },
    flush: async () => {},
    read: async () => records,
  }, { onError: () => {} });
  const runtime = new LlmRuntime({ mock: { async *generate() {
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: "short" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "short" } };
    yield { type: "finish", reason: { kind: "stop" } };
  } } });
  try {
    await assert.rejects(
      settleCompactionSummary({ session, turn: null, signal: new AbortController().signal }, { runtime, businessModel: runtime.prepare({ provider: "mock", model: "m" }), businessTools: [], retainTokens: 0 }),
      (error: unknown) => error instanceof CompactionCheckpointError && error.cause === fault,
    );
    assert.equal(session.snapshot().events.filter(e => e.type === "compaction/end").length, 1);
    assert.equal(records.some(e => e.type === "compaction/summary"), false);
    failSuccess = false;
    await session.flush();
    assert.deepEqual(records, session.snapshot().events);
  } finally { failSuccess = false; await writer.close(); }
});

test("明确模型取消在清理期间迟到取消前固定来源", async () => {
  let entered!: () => void;
  let release!: () => void;
  const entering = new Promise<void>((resolve) => { entered = resolve; });
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const f = fixture({ async *generate() { try { yield { type: "finish", reason: { kind: "aborted" } }; } finally { entered(); await waiting; } } });
  const work = settleCompactionSummary(f.context, f.options);
  await entering;
  f.controller.abort({ late: true });
  release();
  const result = await work;
  assert.equal(result.status, "settled");
  assert.equal(result.outcome, "cancelled");
  assert.equal(result.source.status, "model-not-completed");
  if (result.source.status === "model-not-completed") assert.deepEqual(result.source.cancellation, { present: false, value: undefined });
});

test("成功批次已接收后取消，确认提交的成功优先", async () => {
  const f = fixture({ async *generate() {
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: "short" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "short" } };
    yield { type: "finish", reason: { kind: "stop" } };
  } });
  const session = new Session({ sessionId: "success", createdAt: 1 });
  for (const event of f.session.snapshot().events) if (event.type === "user/message") session.append({ type: "user/message", surfaceOp: "append", data: event.data });
  let calls = 0;
  session.bindCheckpoint(async () => { if (++calls === 2) f.controller.abort("late"); });
  const result = await settleCompactionSummary({ ...f.context, session }, f.options);
  assert.equal(result.status, "settled");
  assert.equal(result.outcome, "succeeded");
  assert.equal(calls, 2);
  const ends = session.snapshot().events.filter((event) => event.type === "compaction/end");
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.data.status, "succeeded");
});

test("真实 Turn 中摘要检查点回滚阻止业务模型调用，故障恢复后队首与收尾按原 seq 自愈落盘", { timeout: 8000 }, async (t) => {
  const session = new Session({ sessionId: "turn-rollback", createdAt: 1 });
  session.append({ type: "user/message", surfaceOp: "append", data: { id: "old", role: "user", source: { kind: "user" }, turn: 77, requestId: "old", content: [{ type: "text", text: "old ".repeat(500) }] } });
  const records = [...session.snapshot().events];
  let failSuccess = true;
  let writes = 0;
  const writer = new SessionWriter(session, {
    append: async (events) => {
      if (failSuccess && ++writes === 2) throw Object.assign(new Error("sqlite-full"), { code: "SQLITE_FULL" });
      records.push(...events);
    },
    flush: async () => {},
    read: async () => records,
  }, { onError: () => {} });
  let businessCalls = 0;
  const business = new LlmRuntime({ mock: { async *generate() { businessCalls++; yield { type: "finish", reason: { kind: "stop" } }; } } });
  const summary = new LlmRuntime({ mock: { async *generate() { yield { type: "block-start", index: 0, blockType: "text" }; yield { type: "text-delta", index: 0, text: "short" }; yield { type: "block-end", index: 0, block: { type: "text", text: "short" } }; yield { type: "finish", reason: { kind: "stop" } }; } } });
  const driver = createModelTurnDriver({ runtime: business, config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", preStep: async (context) => {
    await settleCompactionSummary(context, { runtime: summary, businessModel: summary.prepare({ provider: "mock", model: "m" }), businessTools: [], retainTokens: 0 });
  } });
  const agent = new ReActAgent(session, driver);
  t.after(async () => { failSuccess = false; await agent.waitForIdle(); await writer.close(); await agent.stop(); });
  agent.prompt({ requestId: "r", content: [{ type: "text", text: "tail" }] });
  await agent.waitForIdle();
  assert.equal(businessCalls, 0);
  const events = session.snapshot().events;
  assert.equal(events.filter(e => e.type === "compaction/end").length, 1);
  const last = events.at(-1);
  assert.equal(last?.type, "turn/end");
  assert.equal(last?.type === "turn/end" && last.data.reason.kind === "error" && last.data.reason.error.code, "SQLITE_FULL");
  assert.equal(records.some(e => e.type === "compaction/summary"), false);
  failSuccess = false;
  await session.flush();
  assert.deepEqual(records, session.snapshot().events);
});

test("手动固定压缩 ID 不可重复使用已有终态的身份", async () => {
  let calls = 0;
  const f = fixture({ async *generate() { calls++; yield { type: "finish", reason: { kind: "error", failure: { code: "UNKNOWN", message: "failed" } } }; } });
  const context = { ...f.context, identity: { compactionId: "fixed", sourceCommandId: "command" } };
  const first = await settleCompactionSummary(context, f.options);
  assert.equal(first.status, "settled");
  await assert.rejects(settleCompactionSummary(context, f.options));
  assert.equal(calls, 1);
  assert.equal(f.session.snapshot().events.filter((event) => event.type === "compaction/end").length, 1);
});

test("普通生成异常后的迟到取消不改变失败意图", async () => {
  const primary = { failure: "primary" };
  const f = fixture({ async *generate() {} });
  const direct = { ...f.options.businessModel, async *generate(): AsyncGenerator<never> { try { throw primary; } finally { f.controller.abort("late"); } } };
  const result = await settleCompactionSummary(f.context, { ...f.options, runtime: { prepare: () => direct } });
  assert.equal(result.status, "settled");
  assert.equal(result.outcome, "failed");
  assert.deepEqual(result.original, { present: true, value: primary });
  const end = f.session.snapshot().events.at(-1);
  assert.equal(end?.type, "compaction/end");
  assert.equal(end.data.status, "failed");
});
