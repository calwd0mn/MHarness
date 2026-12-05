import assert from "node:assert/strict";
import { test } from "node:test";
import type { StreamChunk } from "../model/stream-types.ts";
import { BlockAssembler, StreamProtocolValidator, AssistantStreamAccumulator, expandAssistantStream, AssistantStreamAttempt, type AssistantStreamFrame } from "./assistant-stream.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("AssistantStreamAttempt.commit 异步等待 persist 完成后才发 end: committed", async () => {
  const frames: AssistantStreamFrame[] = [];
  const attempt = new AssistantStreamAttempt("att-1", 1, 1, (frame) => frames.push(frame));
  attempt.start();
  attempt.push({ type: "block-start", index: 0, blockType: "text" });
  attempt.push({ type: "text-delta", index: 0, text: "hi" });

  const gate = deferred<{ type: "assistant/message"; seq: number }>();
  const commitPromise = Promise.resolve(attempt.commit(() => gate.promise));
  await Promise.resolve();

  // persist 尚未兑现时不得提前发 assistant/end
  assert.equal(frames.some((f) => f.type === "assistant/end"), false);

  gate.resolve({ type: "assistant/message", seq: 7 });
  const result = await commitPromise;
  assert.deepEqual(result, { type: "assistant/message", seq: 7 });

  const end = frames.at(-1);
  assert.deepEqual(end, {
    type: "assistant/end",
    attemptId: "att-1",
    turn: 1,
    step: 1,
    outcome: { kind: "committed", eventType: "assistant/message", seq: 7 },
  });

  // 已结算后 abandon 无操作
  attempt.abandon();
  assert.equal(frames.filter((f) => f.type === "assistant/end").length, 1);
});

test("AssistantStreamAttempt.commit 在 persist 拒绝时不置位 ended，后续 abandon 发 end: abandoned", async () => {
  const frames: AssistantStreamFrame[] = [];
  const attempt = new AssistantStreamAttempt("att-2", 1, 1, (frame) => frames.push(frame));
  attempt.start();

  const storageErr = new Error("commit failed");
  await assert.rejects(
    Promise.resolve().then(() => attempt.commit(async () => { throw storageErr; })),
    (err) => err === storageErr,
  );

  assert.equal(frames.some((f) => f.type === "assistant/end"), false);

  attempt.abandon();
  assert.deepEqual(frames.at(-1), {
    type: "assistant/end",
    attemptId: "att-2",
    turn: 1,
    step: 1,
    outcome: { kind: "abandoned" },
  });
});

 test("在线压缩保留分片边界、时间和工具属性", () => {
  const accumulator = new AssistantStreamAccumulator();
  const chunks: StreamChunk[] = [
    { type: "text-delta", index: 0, text: "a" }, { type: "text-delta", index: 0, text: "b" },
    { type: "reasoning-delta", index: 1, text: "r" }, { type: "reasoning-delta", index: 1, text: "s" },
    { type: "tool-call-delta", index: 2, id: "i", name: "n", argumentsDelta: "{" },
    { type: "tool-call-delta", index: 2, id: "i", name: "n", argumentsDelta: "}" },
    { type: "tool-call-delta", index: 2, id: "", argumentsDelta: "x" },
    { type: "tool-call-delta", index: 2, id: "i", argumentsDelta: "y" },
    { type: "text-delta", index: 0, text: "c", extra: 1 } as StreamChunk,
  ];
  chunks.forEach((chunk, index) => accumulator.push(chunk, 100 - index));
  const snapshot = accumulator.snapshot();
  assert.deepEqual(snapshot.map((entry) => entry.type), ["text-chunks", "reasoning-chunks", "tool-call-chunks", "chunk", "tool-call-chunks", "chunk"]);
  assert.deepEqual(expandAssistantStream(snapshot), chunks.map((chunk, index) => ({ time: 100 - index, chunk })));
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot[0]));
  accumulator.push({ type: "text-delta", index: 0, text: "d" }, 200);
  assert.equal(snapshot.length, 6);
});

test("不可精确表示的相邻时差分开保存", () => {
  const accumulator = new AssistantStreamAccumulator();
  const chunk: StreamChunk = { type: "text-delta", index: 0, text: "a" };
  accumulator.push(chunk, -Number.MAX_SAFE_INTEGER);
  accumulator.push(chunk, Number.MAX_SAFE_INTEGER);
  assert.equal(accumulator.snapshot().length, 2);
  assert.deepEqual(expandAssistantStream(accumulator.snapshot()).map((entry) => entry.time), [-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
});

test("展开拒绝损坏的紧凑记录并保留业务非法诊断", () => {
  for (const stream of [
    [{ type: "unknown" }],
    [{ type: "text-chunks", time0: 1, index: 0, dt: [], texts: ["a", "b"] }],
    [{ type: "text-chunks", time0: Number.MAX_SAFE_INTEGER, index: 0, dt: [1], texts: ["a", "b"] }],
    [{ type: "chunk", time: 1, chunk: { type: "x", value: undefined } }],
  ]) assert.throws(() => expandAssistantStream(stream));
  const diagnostic = { type: "text-delta", index: -1, text: 7 };
  assert.deepEqual(expandAssistantStream([{ type: "chunk", time: 1, chunk: diagnostic }]), [{ time: 1, chunk: diagnostic }]);
});



test("可序列化的非法空分片仍可记录并展开", () => {
  const accumulator = new AssistantStreamAccumulator();
  accumulator.push(null as unknown as StreamChunk, 1);
  assert.deepEqual(expandAssistantStream(accumulator.snapshot()), [{ time: 1, chunk: null }]);
});

test("快照冻结尾部并隔离后续合并与调用方变更", () => {
  const accumulator = new AssistantStreamAccumulator();
  const input = { type: "text-delta" as const, index: 0, text: "a" };
  accumulator.push(input, 1);
  const old = accumulator.snapshot();
  input.text = "changed";
  accumulator.push({ type: "text-delta", index: 0, text: "b" }, 2);
  const current = accumulator.snapshot();
  assert.deepEqual(expandAssistantStream(old), [{ time: 1, chunk: { type: "text-delta", index: 0, text: "a" } }]);
  assert.deepEqual(expandAssistantStream(current).map(({ chunk }) => chunk), [
    { type: "text-delta", index: 0, text: "a" }, { type: "text-delta", index: 0, text: "b" },
  ]);
  assert.ok(Object.isFrozen(old[0]));
  assert.ok(old[0]?.type === "text-chunks" && Object.isFrozen(old[0].texts) && Object.isFrozen(old[0].dt));
});

test("组装器容忍未开块并保留首次关闭结果", () => {
  const assembler = new BlockAssembler();
  assembler.push({ type: "text-delta", index: 0, text: "草" });
  assembler.push({ type: "block-end", index: 0, block: { type: "text", text: "最终" } });
  assembler.push({ type: "text-delta", index: 0, text: "迟到" });
  assembler.push({ type: "block-end", index: 0, block: { type: "text", text: "重复" } });
  assert.deepEqual(assembler.content, [{ type: "text", text: "最终" }]);
});

test("协议校验器拒绝未开块、无效用量和工具身份变更", () => {
  assert.throws(() => new StreamProtocolValidator().validate({ type: "text-delta", index: 0, text: "x" }), { code: "PROTOCOL" });
  assert.throws(() => new StreamProtocolValidator().validate({ type: "usage", usage: { inputTokens: -1, outputTokens: 0 } }), { code: "PROTOCOL" });
  const validator = new StreamProtocolValidator();
  validator.validate({ type: "block-start", index: 0, blockType: "tool-call" });
  validator.validate({ type: "tool-call-delta", index: 0, id: "a", name: "tool", argumentsDelta: "{" });
  assert.throws(() => validator.validate({ type: "tool-call-delta", index: 0, id: "b", argumentsDelta: "}" }), { code: "PROTOCOL" });
});

test("Attempt 先记录非法分片再抛协议错误且不发布", () => {
  const frames: AssistantStreamFrame[] = [];
  const attempt = new AssistantStreamAttempt("att-protocol", 1, 1, (frame) => frames.push(frame));
  attempt.start();
  const bad = { type: "text-delta", index: 0, text: "x" } as const;
  assert.throws(() => attempt.push(bad), { code: "PROTOCOL" });
  assert.deepEqual(expandAssistantStream(attempt.stream).map(({ chunk }) => chunk), [bad]);
  assert.deepEqual(frames.map(({ type }) => type), ["assistant/start"]);
});

test("Attempt 对可记录但结构无效的分片报告协议错误", () => {
  const frames: AssistantStreamFrame[] = [];
  const attempt = new AssistantStreamAttempt("att-malformed", 1, 1, (frame) => frames.push(frame));
  attempt.start();
  assert.throws(() => attempt.push(null as unknown as StreamChunk), { code: "PROTOCOL" });
  assert.deepEqual(expandAssistantStream(attempt.stream).map(({ chunk }) => chunk), [null]);
  assert.deepEqual(frames.map(({ type }) => type), ["assistant/start"]);
});

test("关闭后分片忽略但重复开块仍报告协议错误", () => {
  const validator = new StreamProtocolValidator();
  const start = { type: "block-start", index: 0, blockType: "text" } as const;
  assert.equal(validator.validate(start), "accept");
  assert.equal(validator.validate({ type: "block-end", index: 0, block: { type: "text", text: "最终" } }), "accept");
  assert.equal(validator.validate({ type: "text-delta", index: 0, text: "迟到" }), "ignore-closed");
  assert.equal(validator.validate({ type: "block-end", index: 0, block: { type: "reasoning", text: "迟到" } }), "ignore-closed");
  assert.throws(() => validator.validate(start), { code: "PROTOCOL" });
});

test("组装器按增量首次出现顺序容错创建推理和工具块", () => {
  const assembler = new BlockAssembler();
  assembler.push({ type: "reasoning-delta", index: 3, text: "思" });
  assembler.push({ type: "tool-call-delta", index: 2, id: "call", name: "read", argumentsDelta: "{" });
  assembler.push({ type: "tool-call-delta", index: 2, argumentsDelta: "}" });
  assembler.push({ type: "block-end", index: 2, block: { type: "tool-call", id: "call", name: "read", arguments: "{}" } });
  assert.deepEqual(assembler.content, [{ type: "reasoning", text: "思" }, { type: "tool-call", id: "call", name: "read", arguments: "{}" }]);
  assert.equal(assembler.completeTools, true);
});

test("Attempt 提供只读结算视图且内部帧不带展示索引", () => {
  const frames: AssistantStreamFrame[] = [];
  const attempt = new AssistantStreamAttempt("view", 1, 1, frame => frames.push(frame));
  attempt.start();
  const chunks: StreamChunk[] = [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "text-delta", index: 0, text: "answer" },
    { type: "block-end", index: 0, block: { type: "text", text: "answer" } },
    { type: "block-start", index: 3, blockType: "tool-call" },
    { type: "tool-call-delta", index: 3, id: "c", name: "lookup", argumentsDelta: "{}" },
    { type: "block-end", index: 3, block: { type: "tool-call", id: "c", name: "lookup", arguments: "{}" } },
    { type: "usage", usage: { inputTokens: 1, outputTokens: 2 } },
    { type: "finish", reason: { kind: "tool-calls" } },
  ];
  chunks.forEach(chunk => attempt.push(chunk));
  assert.deepEqual(attempt.content, [{ type: "text", text: "answer" }, { type: "tool-call", id: "c", name: "lookup", arguments: "{}" }]);
  assert.deepEqual(attempt.toolCalls, [{ type: "tool-call", id: "c", name: "lookup", arguments: "{}" }]);
  assert.equal(attempt.text, "answer");
  assert.equal(attempt.completeTools, true);
  assert.deepEqual(attempt.usage, { inputTokens: 1, outputTokens: 2 });
  assert.deepEqual(attempt.finish, { kind: "tool-calls" });
  assert.deepEqual(expandAssistantStream(attempt.stream).map(entry => entry.chunk), chunks);
  assert.deepEqual(frames.filter(frame => frame.type === "assistant/chunk").map(frame => ({ time: frame.time, chunk: frame.chunk })), expandAssistantStream(attempt.stream));
  attempt.abandon();
  assert.ok(frames.every(frame => !("index" in frame)));
});

test("服务端编解码入口复用共享实现", async () => {
  const shared = await import("@mharness/session/contracts");
  assert.equal(AssistantStreamAccumulator, shared.AssistantStreamAccumulator);
  assert.equal(expandAssistantStream, shared.expandAssistantStream);
});

test("模型终态兼容额外字段和非超时错误中的合法超时阶段", async () => {
  const { isLlmFinishReason, LlmError } = await import("../model/adapter.ts");
  assert.equal(isLlmFinishReason({ kind: "stop", extra: true }), true);
  assert.equal(isLlmFinishReason({ kind: "error", failure: { code: "AUTH", message: "x", timeoutPhase: "idle", extra: true } }), true);
  assert.deepEqual(new LlmError("AUTH", { timeoutPhase: "idle" }).toFinishReason(), { kind: "error", failure: { code: "AUTH", message: "Provider authentication failed" } });
});

function checkAttemptDiagnosticType(attempt: AssistantStreamAttempt): void {
  // @ts-expect-error Attempt 可能保留协议无效的诊断分片。
  const trusted: readonly import("@mharness/session/contracts").TimedStreamChunk<StreamChunk>[] = expandAssistantStream(attempt.stream);
  void trusted;
}
void checkAttemptDiagnosticType;
