import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantStreamProjection } from "./assistant-stream-projection.ts";

const start = { type: "assistant/start", attemptId: "a", turn: 1, step: 1 } as const;

test("投影连续版本和展示序号，并保持草稿与外发分片隔离", () => {
  const projection = new AssistantStreamProjection();
  assert.deepEqual(projection.accept(start), { type: "start", attemptId: "a", turn: 1, step: 1, revision: 1 });
  const text = projection.accept({ type: "assistant/chunk", attemptId: "a", chunk: { type: "text-delta", index: 0, text: "你好" } });
  const reasoning = projection.accept({ type: "assistant/chunk", attemptId: "a", chunk: { type: "reasoning-delta", index: 1, text: "想" } });
  assert.deepEqual(text, { type: "chunk", attemptId: "a", index: 0, chunk: { type: "text", delta: "你好" }, revision: 2 });
  assert.deepEqual(reasoning, { type: "chunk", attemptId: "a", index: 1, chunk: { type: "reasoning", delta: "想" }, revision: 3 });
  const snapshot = projection.snapshot();
  assert.deepEqual(snapshot.activeAttempt?.chunks, [{ type: "text", delta: "你好" }, { type: "reasoning", delta: "想" }]);
  assert.equal(snapshot.activeAttempt?.nextIndex, 2);
  assert.notEqual(text?.type === "chunk" && text.chunk, snapshot.activeAttempt?.chunks[0]);
  if (text?.type === "chunk" && text.chunk.type === "text") text.chunk.delta = "改动";
  assert.equal(snapshot.activeAttempt?.chunks[0]?.type === "text" && snapshot.activeAttempt.chunks[0].delta, "你好");
  assert.deepEqual(projection.accept({ type: "assistant/end", attemptId: "a", turn: 1, step: 1, outcome: { kind: "abandoned" } }),
    { type: "end", attemptId: "a", turn: 1, step: 1, index: 2, outcome: { kind: "abandoned" }, revision: 4 });
  assert.deepEqual(projection.snapshot(), { revision: 4 });
});

test("工具块按开启顺序分配稠密索引并保留续片属性缺省", () => {
  const projection = new AssistantStreamProjection();
  projection.accept(start);
  for (const index of [10, 3]) projection.accept({ type: "assistant/chunk", attemptId: "a", chunk: { type: "block-start", index, blockType: "tool-call" } });
  assert.deepEqual(projection.accept({ type: "assistant/chunk", attemptId: "a", chunk: { type: "tool-call-delta", index: 10, id: "id", name: "tool", argumentsDelta: "{" } }),
    { type: "chunk", attemptId: "a", index: 0, revision: 2, chunk: { type: "tool-call-delta", toolIndex: 0, callId: "id", name: "tool", argumentsDelta: "{" } });
  assert.deepEqual(projection.accept({ type: "assistant/chunk", attemptId: "a", chunk: { type: "tool-call-delta", index: 3, id: "id2", name: "other", argumentsDelta: "{" } }),
    { type: "chunk", attemptId: "a", index: 1, revision: 3, chunk: { type: "tool-call-delta", toolIndex: 1, callId: "id2", name: "other", argumentsDelta: "{" } });
  assert.deepEqual(projection.accept({ type: "assistant/chunk", attemptId: "a", chunk: { type: "tool-call-delta", index: 3, argumentsDelta: "}" } }),
    { type: "chunk", attemptId: "a", index: 2, revision: 4, chunk: { type: "tool-call-delta", toolIndex: 1, argumentsDelta: "}" } });
});

test("未展示分片不使缓存失效，快照冻结且更新后旧快照不变", () => {
  const projection = new AssistantStreamProjection();
  const empty = projection.snapshot();
  assert.equal(projection.accept({ type: "assistant/chunk", attemptId: "a", chunk: { type: "text-delta", index: 0, text: "无草稿" } }), undefined);
  assert.equal(projection.snapshot(), empty);
  projection.accept(start);
  const started = projection.snapshot();
  assert.equal(projection.snapshot(), started);
  assert.equal(projection.accept({ type: "assistant/chunk", attemptId: "a", chunk: { type: "usage", usage: { inputTokens: 1, outputTokens: 2 } } }), undefined);
  assert.equal(projection.snapshot(), started);
  projection.accept({ type: "assistant/chunk", attemptId: "a", chunk: { type: "text-delta", index: 0, text: "一" } });
  const first = projection.snapshot();
  assert.notEqual(first, started);
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.activeAttempt));
  assert.ok(Object.isFrozen(first.activeAttempt?.chunks));
  assert.ok(Object.isFrozen(first.activeAttempt?.chunks[0]));
  projection.accept({ type: "assistant/chunk", attemptId: "a", chunk: { type: "text-delta", index: 0, text: "二" } });
  assert.notEqual(projection.snapshot(), first);
  assert.deepEqual(first.activeAttempt?.chunks, [{ type: "text", delta: "一" }]);
});
