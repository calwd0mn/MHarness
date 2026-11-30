import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantStreamAttempt, type AssistantStreamFrame } from "./assistant-stream.ts";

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
    index: 2,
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
    index: 0,
    outcome: { kind: "abandoned" },
  });
});
