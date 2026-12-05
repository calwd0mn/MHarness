import assert from "node:assert/strict";
import { test } from "node:test";
import { expandAssistantStream } from "@mharness/session/contracts";
import { AssistantStreamProjection } from "./assistant-stream-projection.ts";

const start = { type: "assistant/start", attemptId: "a", turn: 1, step: 1 } as const;

test("投影透传全部分片与时间并缓存独立冻结快照", () => {
  const projection = new AssistantStreamProjection();
  projection.accept(start);
  const chunks = [
    { type: "block-start", index: 4, blockType: "text" },
    { type: "text-delta", index: 4, text: "一" },
    { type: "text-delta", index: 4, text: "二" },
    { type: "block-end", index: 4, block: { type: "text", text: "一二" } },
    { type: "usage", usage: { inputTokens: 1, outputTokens: 2 } },
    { type: "finish", reason: { kind: "stop" } },
  ] as const;
  const first = projection.snapshot();
  assert.equal(projection.snapshot(), first);
  assert.equal(projection.accept({ type: "assistant/chunk", attemptId: "other", time: 2, chunk: chunks[0] }), undefined);
  assert.equal(projection.snapshot(), first);
  chunks.forEach((chunk, index) => assert.deepEqual(projection.accept({ type: "assistant/chunk", attemptId: "a", time: 100 + index, chunk }),
    { type: "chunk", attemptId: "a", revision: index + 2, index, time: 100 + index, chunk }));
  const snapshot = projection.snapshot();
  assert.equal(snapshot.activeAttempt?.nextIndex, chunks.length);
  assert.deepEqual(expandAssistantStream(snapshot.activeAttempt!.stream), chunks.map((chunk, index) => ({ time: 100 + index, chunk })));
  assert.equal(first.activeAttempt?.nextIndex, 0);
  assert.ok(Object.isFrozen(snapshot.activeAttempt?.stream));
  assert.deepEqual(projection.accept({ type: "assistant/end", attemptId: "a", turn: 1, step: 1, outcome: { kind: "abandoned" } }),
    { type: "end", attemptId: "a", turn: 1, step: 1, index: chunks.length, outcome: { kind: "abandoned" }, revision: chunks.length + 2 });
});

test("无活动请求时保持缓存；工具续片保持稀疏索引与字段缺省", () => {
  const projection = new AssistantStreamProjection();
  const empty = projection.snapshot();
  assert.deepEqual(empty, { revision: 0 });
  assert.equal(projection.accept({ type: "assistant/chunk", attemptId: "a", time: 1, chunk: { type: "usage", usage: { inputTokens: 1, outputTokens: 2 } } }), undefined);
  assert.equal(projection.snapshot(), empty);
  assert.deepEqual(projection.accept(start), { type: "start", attemptId: "a", turn: 1, step: 1, revision: 1 });
  assert.deepEqual(projection.snapshot(), { revision: 1, activeAttempt: { attemptId: "a", turn: 1, step: 1, nextIndex: 0, stream: [] } });
  const original = { type: "tool-call-delta", index: 10, id: "id", name: "tool", argumentsDelta: "{" } as const;
  projection.accept({ type: "assistant/chunk", attemptId: "a", time: 2, chunk: { type: "block-start", index: 10, blockType: "tool-call" } });
  const sent = projection.accept({ type: "assistant/chunk", attemptId: "a", time: 3, chunk: original });
  const continuation = { type: "tool-call-delta", index: 10, argumentsDelta: "}" } as const;
  assert.deepEqual(projection.accept({ type: "assistant/chunk", attemptId: "a", time: 4, chunk: continuation }), { type: "chunk", attemptId: "a", revision: 4, index: 2, time: 4, chunk: continuation });
  const snapshot = projection.snapshot();
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.activeAttempt));
  assert.ok(Object.isFrozen(snapshot.activeAttempt?.stream));
  assert.ok(snapshot.activeAttempt?.stream.every(Object.isFrozen));
  assert.notEqual(sent?.type === "chunk" && sent.chunk, original);
  assert.throws(() => { if (sent?.type === "chunk" && sent.chunk.type === "tool-call-delta") Object.assign(sent.chunk, { argumentsDelta: "修改" }); }, TypeError);
  assert.deepEqual(expandAssistantStream(snapshot.activeAttempt!.stream).map(item => item.chunk), [
    { type: "block-start", index: 10, blockType: "tool-call" }, original, continuation,
  ]);
  projection.accept({ type: "assistant/end", attemptId: "a", turn: 1, step: 1, outcome: { kind: "abandoned" } });
  assert.deepEqual(projection.snapshot(), { revision: 5 });
});
