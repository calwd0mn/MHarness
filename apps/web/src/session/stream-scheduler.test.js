import { test } from "node:test";
import assert from "node:assert/strict";
import { createStreamFrameScheduler } from "./stream-scheduler.ts";

function harness() {
  const commits = [];
  const frames = new Map();
  const cancelled = [];
  let nextId = 1;
  const scheduler = createStreamFrameScheduler({
    commit: (value) => commits.push(value),
    scheduleFrame: (callback) => { const id = nextId++; frames.set(id, callback); return id; },
    cancelFrame: (id) => { cancelled.push(id); frames.delete(id); },
  });
  const flush = () => { const pending = [...frames.entries()]; frames.clear(); for (const [, callback] of pending) callback(); };
  return { scheduler, commits, frames, cancelled, flush };
}

test("空闲帧首个 chunk 同步直通提交并预约一帧", () => {
  const { scheduler, commits, frames } = harness();
  scheduler.push("a", "chunk");
  assert.deepEqual(commits, ["a"]);
  assert.equal(frames.size, 1);
});

test("同帧后续多个 chunk 合并为帧尾单次提交最新值", () => {
  const { scheduler, commits, frames, flush } = harness();
  scheduler.push("a", "chunk");
  scheduler.push("b", "chunk");
  scheduler.push("c", "chunk");
  assert.deepEqual(commits, ["a"]);
  assert.equal(frames.size, 1);
  flush();
  assert.deepEqual(commits, ["a", "c"]);
  scheduler.push("d", "chunk");
  assert.deepEqual(commits, ["a", "c", "d"], "帧窗口结束后下一个 chunk 再次直通");
});

test("帧窗口内无后续 chunk 时帧尾不重复提交", () => {
  const { scheduler, commits, flush } = harness();
  scheduler.push("a", "chunk");
  flush();
  assert.deepEqual(commits, ["a"]);
});

test("挂起帧期间收到 sync 立即取消帧并同步提交，不再刷出过期 chunk", () => {
  const { scheduler, commits, frames, cancelled, flush } = harness();
  scheduler.push("a", "chunk");
  scheduler.push("b", "chunk");
  scheduler.push("s", "sync");
  assert.deepEqual(commits, ["a", "s"]);
  assert.deepEqual(cancelled, [1]);
  assert.equal(frames.size, 0);
  flush();
  assert.deepEqual(commits, ["a", "s"]);
  scheduler.push("e");
  assert.deepEqual(commits, ["a", "s", "e"], "省略 kind 视为 sync");
});

test("dispose 立即取消挂起帧并丢弃待刷 chunk，且后续 push 均为 no-op", () => {
  const { scheduler, commits, frames, cancelled, flush } = harness();
  scheduler.push("a", "chunk");
  scheduler.push("b", "chunk");
  scheduler.dispose();
  assert.deepEqual(cancelled, [1]);
  assert.equal(frames.size, 0);
  scheduler.push("c", "chunk");
  scheduler.push("d", "sync");
  flush();
  assert.deepEqual(commits, ["a"]);
  assert.equal(frames.size, 0);
});

test("帧句柄为 0 时仍正确记录并支持取消", () => {
  const commits = [];
  const cancelled = [];
  const scheduler = createStreamFrameScheduler({
    commit: (value) => commits.push(value),
    scheduleFrame: () => 0,
    cancelFrame: (id) => cancelled.push(id),
  });
  scheduler.push("first", "chunk");
  scheduler.push("second", "chunk");
  scheduler.push("sync-val", "sync");
  assert.deepEqual(commits, ["first", "sync-val"]);
  assert.deepEqual(cancelled, [0]);
});
