import assert from "node:assert/strict";
import { test } from "node:test";
import { llmFinishReasonSchema, streamBlockSchema, streamChunkSchema, timedStreamChunkSchema, assistantStreamRecordSchema, AssistantStreamAccumulator, expandAssistantStream, type AssistantStreamRecord, type StreamChunk, type TimedStreamChunk } from "./contracts.ts";

test("共享契约校验终态与诊断边界", () => {
  for (const value of [{ kind: "stop", extra: 1 }, { kind: "error", failure: { code: "AUTH", message: "x", timeoutPhase: "idle", httpStatus: 100, retryAfterMs: 0, extra: true } }]) assert.equal(llmFinishReasonSchema.safeParse(value).success, true);
  for (const failure of [{ code: "ABORTED", message: "x" }, { code: "AUTH", message: "x", httpStatus: 99 }, { code: "AUTH", message: "x", httpStatus: 600 }, { code: "AUTH", message: "x", retryAfterMs: -1 }, { code: "AUTH", message: "x", timeoutPhase: "other" }]) assert.equal(llmFinishReasonSchema.safeParse({ kind: "error", failure }).success, false);
});

test("完整工具块允许空字段，工具增量身份与计数有边界", () => {
  assert.equal(streamBlockSchema.safeParse({ type: "tool-call", id: "", name: "", arguments: "" }).success, true);
  assert.equal(streamChunkSchema.safeParse({ type: "tool-call-delta", index: 0, argumentsDelta: "" }).success, true);
  for (const id of ["", undefined]) assert.equal(streamChunkSchema.safeParse({ type: "tool-call-delta", index: 0, id, argumentsDelta: "" }).success, false);
  for (const index of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(streamChunkSchema.safeParse({ type: "text-delta", index, text: "" }).success, false);
  for (const inputTokens of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) assert.equal(streamChunkSchema.safeParse({ type: "usage", usage: { inputTokens, outputTokens: 0 } }).success, false);
});

test("时间与聚合条目校验安全整数、负零和数量", () => {
  const chunk = { type: "text-delta", index: 0, text: "a" };
  for (const time of [-Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER]) assert.equal(timedStreamChunkSchema.safeParse({ time, chunk }).success, true);
  for (const time of [-0, Number.MAX_SAFE_INTEGER + 1, 0.5]) assert.equal(timedStreamChunkSchema.safeParse({ time, chunk }).success, false);
  for (const type of ["text-chunks", "reasoning-chunks", "tool-call-chunks"]) {
    const base = type === "tool-call-chunks" ? { type, index: 0, time0: -1, id: "id", args: ["a", "b"] } : { type, index: 0, time0: -1, texts: ["a", "b"] };
    assert.equal(assistantStreamRecordSchema.safeParse({ ...base, dt: [-1] }).success, true);
    for (const dt of [[], [-0], [Number.MAX_SAFE_INTEGER + 1]]) assert.equal(assistantStreamRecordSchema.safeParse({ ...base, dt }).success, false);
    assert.equal(assistantStreamRecordSchema.safeParse({ ...base, ...(type === "tool-call-chunks" ? { args: [] } : { texts: [] }), dt: [] }).success, false);
    assert.equal(assistantStreamRecordSchema.safeParse({ ...base, time0: -0, dt: [-1] }).success, false);
  }
  assert.equal(assistantStreamRecordSchema.safeParse({ type: "chunk", time: -0, chunk }).success, false);
  assert.equal(assistantStreamRecordSchema.safeParse({ type: "tool-call-chunks", time0: 0, index: 0, id: "", args: [""], dt: [] }).success, false);
  assert.equal(assistantStreamRecordSchema.safeParse({ type: "tool-call-chunks", time0: 0, index: 0, id: "id", name: "", args: [""], dt: [] }).success, false);
  assert.equal(streamChunkSchema.safeParse({ type: "tool-call-delta", index: 0, name: "", argumentsDelta: "" }).success, false);
});

test("快照不可变，回拨和诊断单片无损展开", () => {
  const accumulator = new AssistantStreamAccumulator();
  accumulator.push({ type: "text-delta", index: 0, text: "a" }, 5);
  const snapshot = accumulator.snapshot();
  accumulator.push({ type: "text-delta", index: 0, text: "b" }, 4);
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot[0]));
  assert.deepEqual(expandAssistantStream(snapshot), [{ time: 5, chunk: { type: "text-delta", index: 0, text: "a" } }]);
  assert.deepEqual(expandAssistantStream(accumulator.snapshot()).map(({ time }) => time), [5, 4]);
  const diagnostic: unknown = [{ type: "chunk", time: 0, chunk: null }, { type: "chunk", time: 1, chunk: { type: "bad", extra: 1 } }];
  assert.deepEqual(expandAssistantStream(diagnostic), [{ time: 0, chunk: null }, { time: 1, chunk: { type: "bad", extra: 1 } }]);
});

function checkOverloads(records: readonly AssistantStreamRecord[], diagnostic: unknown): void {
  const typed: readonly TimedStreamChunk<StreamChunk>[] = expandAssistantStream(records);
  const loose: readonly TimedStreamChunk[] = expandAssistantStream(diagnostic);
  // @ts-expect-error 未知诊断载荷不能被视为已校验分片。
  const invalid: readonly TimedStreamChunk<StreamChunk>[] = loose;
  void typed; void invalid;
}
void checkOverloads;

test("聚合记录拒绝累计时间超出安全整数", () => {
  for (const type of ["text-chunks", "reasoning-chunks", "tool-call-chunks"]) {
    const data = type === "tool-call-chunks" ? { id: "id", args: ["a", "b", "c"] } : { texts: ["a", "b", "c"] };
    for (const [time0, dt] of [[Number.MAX_SAFE_INTEGER, [-1, 2]], [-Number.MAX_SAFE_INTEGER, [1, -2]]] as const) {
      const record = { type, index: 0, time0, dt, ...data };
      assert.equal(assistantStreamRecordSchema.safeParse(record).success, false);
      assert.throws(() => expandAssistantStream([record]));
    }
    assert.equal(assistantStreamRecordSchema.safeParse({ type, index: 0, time0: 2, dt: [-1, -1], ...data }).success, true);
  }
});
