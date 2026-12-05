import { test } from "node:test";
import assert from "node:assert/strict";
import { FollowController } from "./follow-controller.ts";

test("快照安装期间增量排队，旧代次不能覆盖新会话", async () => {
  const connections = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const states = [];
  const controller = new FollowController({
    connect: (id, callbacks) => { connections.push({ id, callbacks }); return { close() {} }; },
    onState: (state) => states.push(state),
    buildSnapshot: async () => { await gate; },
    retryDelays: [0],
  });
  controller.select("a");
  connections[0].callbacks.frame({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: -1, records: [], assistantStream: { revision: 0 } });
  connections[0].callbacks.frame({ type: "event", event: { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } } });
  controller.select("b");
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(states.at(-1).sessionId, "b");
  assert.equal(states.at(-1).records.length, 0);
  controller.dispose();
});

test("非法首帧按预算重连，服务端终止错误不自动重连", async () => {
  const connections = [];
  const states = [];
  const controller = new FollowController({ connect: (id, callbacks) => { connections.push({ id, callbacks }); return { close() {} }; }, onState: (state) => states.push(state), retryDelays: [0] });
  controller.select("a");
  connections[0].callbacks.frame({ type: "agent/error", turn: 1, message: "x" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(connections.length, 2);
  connections[1].callbacks.frame({ type: "error", error: { code: "follow_sync_failed", message: "失败", details: {} } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(states.at(-1).status, "failed");
  assert.equal(connections.length, 2);
  controller.dispose();
});

test("快照构建完成后顺序应用排队增量", async () => {
  let callbacks;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const states = [];
  const controller = new FollowController({ connect: (_id, cb) => { callbacks = cb; return { close() {} }; }, onState: (state) => states.push(state), buildSnapshot: () => gate });
  controller.select("a");
  callbacks.frame({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: -1, records: [], assistantStream: { revision: 0 } });
  callbacks.frame({ type: "event", event: { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } } });
  await Promise.resolve();
  assert.equal(states.at(-1).cursor, -1);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(states.at(-1).cursor, 0);
  controller.dispose();
});

for (const endFirst of [true, false]) test(`实时草稿和结算${endFirst ? "结束帧" : "事件"}先到均复用节点`, async () => {
  let callbacks;
  const states = [];
  const controller = new FollowController({ connect: (_id, cb) => { callbacks = cb; return { close() {} }; }, onState: (state) => states.push(state) });
  controller.select("a");
  callbacks.frame({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: 1, records: [
    { type: "event", event: { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } } },
    { type: "event", event: { type: "step/start", seq: 1, time: 2, data: { turn: 1, step: 1 } } },
  ], assistantStream: { revision: 1, activeAttempt: { attemptId: "draft", turn: 1, step: 1, stream: [], nextIndex: 0 } } });
  const end = { type: "assistant-stream", frame: { type: "end", attemptId: "draft", revision: 2, turn: 1, step: 1, index: 0, outcome: { kind: "committed", eventType: "assistant/attempt", seq: 2 } } };
  const event = { type: "event", event: { type: "assistant/attempt", seq: 2, time: 3, data: { turn: 1, step: 1, outcome: "failed", reason: "fail", stream: [], includeInModelContext: false } } };
  for (const frame of endFirst ? [end, event] : [event, end]) callbacks.frame(frame);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(states.at(-1).settledNodeIds[2], "draft");
  assert.equal(states.at(-1).draft, undefined);
  assert.equal(states.at(-1).records.length, 3);
  controller.dispose();
});

test("所属 Turn 结束时缺少实时结算会保留画面并停止重试", async () => {
  let callbacks;
  const states = [];
  const controller = new FollowController({ connect: (_id, cb) => { callbacks = cb; return { close() {} }; }, onState: (state) => states.push(state), retryDelays: [] });
  controller.select("a");
  callbacks.frame({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: 1, records: [
    { type: "event", event: { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } } },
    { type: "event", event: { type: "step/start", seq: 1, time: 2, data: { turn: 1, step: 1 } } },
  ], assistantStream: { revision: 1, activeAttempt: { attemptId: "draft", turn: 1, step: 1, stream: [], nextIndex: 0 } } });
  callbacks.frame({ type: "event", event: { type: "turn/end", seq: 2, time: 3, data: { turn: 1, reason: { kind: "completed" } } } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(states.at(-1).status, "failed");
  assert.equal(states.at(-1).cursor, 1);
  assert.equal(states.at(-1).draft.attemptId, "draft");
  controller.dispose();
});

test("缺号触发恢复且旧连接关闭回调不影响新连接", async () => {
  const connections = []; const states = [];
  const controller = new FollowController({ connect: (_id, cb) => { connections.push(cb); return { close() { cb.close(); } }; }, onState: (state) => states.push(state), retryDelays: [0] });
  controller.select("a");
  connections[0].frame({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: -1, records: [], assistantStream: { revision: 0 } });
  connections[0].frame({ type: "event", event: { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(connections.length, 2);
  connections[0].error();
  connections[1].frame({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: -1, records: [], assistantStream: { revision: 0 } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(states.at(-1).status, "ready");
  controller.dispose();
});

test("快照构建失败不提交部分状态", async () => {
  let callbacks; const states = [];
  const controller = new FollowController({ connect: (_id, cb) => { callbacks = cb; return { close() {} }; }, onState: (s) => states.push(s), retryDelays: [], buildSnapshot: async () => { throw new Error("failed"); } });
  controller.select("a");
  callbacks.frame({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: 0, records: [{ type: "event", event: { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } } }], assistantStream: { revision: 0 } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(states.at(-1).status, "failed"); assert.equal(states.at(-1).cursor, -1); assert.deepEqual(states.at(-1).records, []);
  controller.dispose();
});

test("终止错误排在异步快照之后时优先于连接关闭", async () => {
  const connections = []; const states = []; let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const controller = new FollowController({ connect: (_id, cb) => { connections.push(cb); return { close() {} }; }, onState: (s) => states.push(s), retryDelays: [0], buildSnapshot: () => gate });
  controller.select("a");
  connections[0].frame({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: -1, records: [], assistantStream: { revision: 0 } });
  connections[0].frame({ type: "error", error: { code: "follow_sync_failed", message: "终止", details: {} } });
  connections[0].close(); release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(connections.length, 1); assert.equal(states.at(-1).status, "failed"); assert.equal(states.at(-1).error, "终止");
  controller.dispose();
});

test("新 Turn 清除即时执行错误并保留历史", async () => {
  let callbacks; const states = [];
  const controller = new FollowController({ connect: (_id, cb) => { callbacks = cb; return { close() {} }; }, onState: (s) => states.push(s) });
  controller.select("a");
  callbacks.frame({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: -1, records: [], assistantStream: { revision: 0 } });
  callbacks.frame({ type: "agent/error", turn: 1, message: "失败" });
  callbacks.frame({ type: "event", event: { type: "turn/start", seq: 0, time: 1, data: { turn: 2 } } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(states.at(-1).agentError, undefined); assert.equal(states.at(-1).records.length, 1);
  controller.dispose();
});

const waitFollow = () => new Promise((resolve) => setTimeout(resolve, 10));
const activeSnapshot = () => ({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: 1, records: [
  { type: "event", event: { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } } },
  { type: "event", event: { type: "step/start", seq: 1, time: 2, data: { turn: 1, step: 1 } } },
], assistantStream: { revision: 1, activeAttempt: { attemptId: "draft", turn: 1, step: 1, stream: [], nextIndex: 0 } } });
const settlementEvent = (overrides = {}) => ({ type: "event", event: { type: "assistant/attempt", seq: 2, time: 3, data: { turn: 1, step: 1, outcome: "failed", reason: "fail", stream: [], includeInModelContext: false }, ...overrides } });
const settlementEnd = (overrides = {}) => ({ type: "assistant-stream", frame: { type: "end", attemptId: "draft", revision: 2, turn: 1, step: 1, index: 0, outcome: { kind: "committed", eventType: "assistant/attempt", seq: 2 }, ...overrides } });
function followHarness(options = {}) {
  const connections = []; const states = [];
  const controller = new FollowController({ connect: (_id, callbacks) => { connections.push(callbacks); return { close() { callbacks.close(); } }; }, onState: (state) => states.push(state), retryDelays: [], ...options });
  controller.select("a");
  return { controller, connections, states };
}

test("结算任一帧先到时保留草稿，end 后不接受分片", async () => {
  for (const first of [settlementEnd(), settlementEvent()]) {
    const { controller, connections, states } = followHarness();
    connections[0].frame(activeSnapshot()); connections[0].frame(first); await waitFollow();
    assert.equal(states.at(-1).status, "ready"); assert.equal(states.at(-1).draft.attemptId, "draft");
    if (first.type === "assistant-stream") {
      connections[0].frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "draft", revision: 3, index: 0, time: 1, chunk: { type: "text-delta", index: 10, text: "迟到" } } });
      await waitFollow(); assert.equal(states.at(-1).status, "failed"); assert.equal(states.at(-1).draft.nextIndex, 0);
    }
    controller.dispose();
  }
});

test("零引用可暂存，abandoned 清除草稿", async () => {
  for (const outcome of [{ kind: "committed", eventType: "assistant/attempt", seq: 0 }, { kind: "abandoned" }]) {
    const { controller, connections, states } = followHarness();
    connections[0].frame(activeSnapshot()); connections[0].frame(settlementEnd({ outcome })); await waitFollow();
    assert.equal(states.at(-1).status, "ready");
    assert.equal(states.at(-1).draft?.attemptId, outcome.kind === "abandoned" ? undefined : "draft"); controller.dispose();
  }
});

for (const [label, change] of [
  ["类型", { eventType: "assistant/message", seq: 2 }],
  ["序号", { eventType: "assistant/attempt", seq: 3 }],
]) test(`结算引用${label}不一致时恢复`, async () => {
  const { controller, connections, states } = followHarness();
  connections[0].frame(activeSnapshot()); connections[0].frame(settlementEnd({ outcome: { kind: "committed", ...change } })); connections[0].frame(settlementEvent()); await waitFollow();
  assert.equal(states.at(-1).status, "failed"); assert.equal(states.at(-1).cursor, 1); controller.dispose();
});

for (const [label, frame] of [
  ["Attempt", settlementEnd({ attemptId: "other" })], ["结束范围", settlementEnd({ step: 2 })],
  ["结束序号", settlementEnd({ index: 1 })], ["实时版本", settlementEnd({ revision: 3 })],
  ["分片序号", { type: "assistant-stream", frame: { type: "chunk", attemptId: "draft", revision: 2, index: 1, time: 1, chunk: { type: "text-delta", index: 10, text: "x" } } }],
]) test(`${label}不一致保留窗口并恢复`, async () => {
  const { controller, connections, states } = followHarness(); connections[0].frame(activeSnapshot()); connections[0].frame(frame); await waitFollow();
  assert.equal(states.at(-1).status, "failed"); assert.equal(states.at(-1).cursor, 1); assert.equal(states.at(-1).draft.attemptId, "draft"); controller.dispose();
});

test("结算事件范围不一致时不能作为普通事件接受", async () => {
  const { controller, connections, states } = followHarness(); connections[0].frame(activeSnapshot());
  connections[0].frame(settlementEnd()); connections[0].frame(settlementEvent({ data: { turn: 2, step: 1, outcome: "failed", reason: "fail", stream: [], includeInModelContext: false } })); await waitFollow();
  assert.equal(states.at(-1).status, "failed"); assert.equal(states.at(-1).cursor, 1); controller.dispose();
});

for (const missing of ["end", "event"]) for (const boundary of ["start", "turn/end"]) test(`缺少${missing}时遇到${boundary}触发恢复`, async () => {
  const { controller, connections, states } = followHarness(); connections[0].frame(activeSnapshot());
  connections[0].frame(missing === "end" ? settlementEvent() : settlementEnd());
  connections[0].frame(boundary === "start" ? { type: "assistant-stream", frame: { type: "start", attemptId: "next", revision: missing === "end" ? 2 : 3, turn: 1, step: 1 } } : { type: "event", event: { type: "turn/end", seq: missing === "end" ? 3 : 2, time: 4, data: { turn: 1, reason: { kind: "completed" } } } });
  await waitFollow(); assert.equal(states.at(-1).status, "failed"); controller.dispose();
});

test("重连快照从已接受结算重建并替换旧草稿", async () => {
  const { controller, connections, states } = followHarness({ retryDelays: [0] });
  connections[0].frame(activeSnapshot()); await waitFollow(); connections[0].close(); await waitFollow();
  const snapshot = activeSnapshot(); snapshot.records.push(settlementEvent()); snapshot.cursor = 2; snapshot.assistantStream = { revision: 2 };
  connections[1].frame(snapshot); await waitFollow();
  assert.equal(states.at(-1).status, "ready"); assert.equal(states.at(-1).cursor, 2); assert.equal(states.at(-1).draft, undefined); controller.dispose();
});

test("集中恢复策略限制次数和单次等待，新连接不重置预算", async () => {
  const { controller, connections, states } = followHarness({ retryDelays: undefined, retry: { delaysMs: [100, 100], maxDelayMs: 1, maxAttempts: 2 } });
  for (let index = 0; index < 3; index++) {
    connections[index].frame({ type: "agent/error", turn: 1, message: "首帧错误" }); await waitFollow();
  }
  assert.equal(connections.length, 3); assert.equal(states.at(-1).status, "failed"); controller.dispose();
});

test("服务端终止错误保留已安装窗口，关闭不重连，主动重试恢复", async () => {
  const { controller, connections, states } = followHarness({ retryDelays: [0] });
  connections[0].frame(activeSnapshot()); await waitFollow();
  connections[0].frame({ type: "error", error: { code: "follow_sync_failed", message: "终止", details: {} } }); connections[0].close(); await waitFollow();
  assert.equal(connections.length, 1); assert.equal(states.at(-1).status, "failed"); assert.equal(states.at(-1).cursor, 1); assert.equal(states.at(-1).draft.attemptId, "draft");
  controller.retry(); assert.equal(connections.length, 2); connections[1].frame(activeSnapshot()); await waitFollow(); assert.equal(states.at(-1).status, "ready"); controller.dispose();
});

test("旧重连计时器和旧连接回调不影响切换后的会话", async () => {
  const { controller, connections, states } = followHarness({ retryDelays: [30] });
  connections[0].frame(activeSnapshot()); await waitFollow(); connections[0].error(); await waitFollow();
  controller.select("b"); connections[0].close(); connections[0].error(); connections[0].frame(activeSnapshot()); await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(connections.length, 2); assert.equal(states.at(-1).sessionId, "b"); assert.equal(states.at(-1).status, "syncing"); controller.dispose();
});

test("首帧终止错误等待主动重试", async () => {
  const { controller, connections, states } = followHarness({ retryDelays: [0] });
  connections[0].frame({ type: "error", error: { code: "follow_sync_failed", message: "打开失败", details: {} } }); connections[0].close(); await waitFollow();
  assert.equal(states.at(-1).status, "failed"); assert.equal(states.at(-1).error, "打开失败"); assert.equal(connections.length, 1);
  controller.retry(); connections[1].frame(activeSnapshot()); await waitFollow(); assert.equal(states.at(-1).status, "ready"); controller.dispose();
});

test("重连快照构建失败保留旧窗口和排队增量", async () => {
  let count = 0; const { controller, connections, states } = followHarness({ retryDelays: [0], buildSnapshot: async () => { if (++count === 2) throw new Error("失败"); } });
  connections[0].frame(activeSnapshot()); await waitFollow(); connections[0].close(); await waitFollow();
  const replacement = activeSnapshot(); replacement.records.push(settlementEvent()); replacement.cursor = 2; replacement.assistantStream = { revision: 2 };
  connections[1].frame(replacement); connections[1].frame({ type: "event", event: { type: "turn/end", seq: 3, time: 4, data: { turn: 1, reason: { kind: "completed" } } } }); await waitFollow();
  assert.equal(states.at(-1).status, "failed"); assert.equal(states.at(-1).cursor, 1); assert.equal(states.at(-1).draft.attemptId, "draft"); controller.dispose();
});

test("旧会话延迟构建失败不能触发新会话恢复", async () => {
  let reject; const gate = new Promise((_resolve, fail) => { reject = fail; });
  const { controller, connections, states } = followHarness({ retryDelays: [0], buildSnapshot: () => gate });
  connections[0].frame(activeSnapshot()); await Promise.resolve(); controller.select("b"); reject(new Error("旧构建失败")); await waitFollow();
  assert.equal(connections.length, 2); assert.equal(states.at(-1).sessionId, "b"); assert.equal(states.at(-1).status, "syncing"); controller.dispose();
});

test("无效恢复配置在构造时拒绝", () => {
  const base = { connect: () => ({ close() {} }), onState() {} };
  for (const retry of [
    { delaysMs: [1], maxDelayMs: 1, maxAttempts: Infinity },
    { delaysMs: [1], maxDelayMs: 1, maxAttempts: -1 },
    { delaysMs: [1], maxDelayMs: 1, maxAttempts: 1.5 },
    { delaysMs: [], maxDelayMs: 1, maxAttempts: 1 },
    { delaysMs: [NaN], maxDelayMs: 1, maxAttempts: 1 },
    { delaysMs: [-1], maxDelayMs: 1, maxAttempts: 1 },
    { delaysMs: [2147483648], maxDelayMs: 1, maxAttempts: 1 },
    { delaysMs: [1], maxDelayMs: Infinity, maxAttempts: 1 },
    { delaysMs: [1], maxDelayMs: 1.5, maxAttempts: 1 },
  ]) assert.throws(() => new FollowController({ ...base, retry }), RangeError);
  for (const retryDelays of [[Infinity], [NaN], [-1], [2147483648]])
    assert.throws(() => new FollowController({ ...base, retryDelays }), RangeError);
});

test("恢复配置在构造时复制，不受调用方后续修改影响", async () => {
  const retry = { delaysMs: [0], maxDelayMs: 0, maxAttempts: 1 };
  const { controller, connections, states } = followHarness({ retryDelays: undefined, retry });
  retry.maxAttempts = Infinity; retry.delaysMs[0] = Infinity;
  connections[0].error(); await waitFollow(); connections[1].error(); await waitFollow();
  assert.equal(connections.length, 2); assert.equal(states.at(-1).status, "failed"); controller.dispose();
  const retryDelays = [0]; const legacy = followHarness({ retryDelays }); retryDelays.push(0);
  legacy.connections[0].error(); await waitFollow(); legacy.connections[1].error(); await waitFollow();
  assert.equal(legacy.connections.length, 2); assert.equal(legacy.states.at(-1).status, "failed"); legacy.controller.dispose();
});

test("零重试次数和空的旧延迟列表立即停止", async () => {
  for (const options of [{ retryDelays: [] }, { retryDelays: undefined, retry: { delaysMs: [0], maxDelayMs: 0, maxAttempts: 0 } }]) {
    const { controller, connections, states } = followHarness(options); connections[0].error(); await waitFollow();
    assert.equal(connections.length, 1); assert.equal(states.at(-1).status, "failed"); controller.dispose();
  }
});

test("执行错误保持连接并且不消耗后续同步重连预算", async () => {
  const outcomes = [];
  for (const withError of [false, true]) {
    const { controller, connections, states } = followHarness({ retryDelays: [0, 0] });
    try {
      connections[0].frame({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: -1, records: [], assistantStream: { revision: 0 } });
      await waitFollow();
      connections[0].frame({ type: "event", event: { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } } });
      await waitFollow();
      if (withError) {
        connections[0].frame({ type: "agent/error", turn: 1, message: "安全错误" });
        await waitFollow();
        assert.equal(states.at(-1).agentError, "安全错误");
        assert.equal(states.at(-1).status, "ready");
        assert.equal(connections.length, 1);
      }
      connections[0].frame({ type: "event", event: { type: "turn/end", seq: 1, time: 2, data: { turn: 1, reason: { kind: "error", error: { code: "UNKNOWN", message: "失败" } } } } });
      await waitFollow();
      assert.equal(connections.length, 1);
      assert.equal(states.at(-1).status, "ready");
      assert.equal(states.at(-1).records.at(-1).event.type, "turn/end");
      connections[0].close();
      await waitFollow();
      connections[1].error();
      await waitFollow();
      connections[2].error();
      await waitFollow();
      outcomes.push({ count: connections.length, status: states.at(-1).status });
    } finally { controller.dispose(); }
  }
  assert.deepEqual(outcomes, [{ count: 3, status: "failed" }, { count: 3, status: "failed" }]);
});

const chunkFrame = (revision, index, chunk) => ({ type: "assistant-stream", frame: { type: "chunk", attemptId: "draft", revision, index, time: index, chunk } });
function metaHarness(options = {}) {
  const connections = []; const calls = [];
  const controller = new FollowController({
    connect: (_id, callbacks) => { connections.push(callbacks); return { close() { callbacks.close(); } }; },
    onState: (state, meta) => calls.push({ state, meta }),
    retryDelays: [],
    ...options,
  });
  controller.select("a");
  return { controller, connections, calls };
}

test("快照活动草稿初始化 text/reasoning，后续分片增量维护并标记 chunk，结构化提交标记 sync", async () => {
  const { controller, connections, calls } = metaHarness();
  assert.equal(calls.at(-1).meta?.kind, "sync");
  const snapshot = activeSnapshot();
  snapshot.assistantStream.activeAttempt.stream = [
    { type: "chunk", time: 1, chunk: { type: "text-delta", index: 10, text: "你" } },
    { type: "chunk", time: 1, chunk: { type: "reasoning-delta", index: 11, text: "想" } },
    { type: "chunk", time: 1, chunk: { type: "tool-call-delta", index: 0, id: "c1", name: "read", argumentsDelta: "{" } },
  ];
  snapshot.assistantStream.activeAttempt.nextIndex = 3;
  connections[0].frame(snapshot); await waitFollow();
  assert.equal(calls.at(-1).meta?.kind, "sync");
  assert.equal(calls.at(-1).state.draft.text, "你");
  assert.equal(calls.at(-1).state.draft.reasoning, "想");

  connections[0].frame(chunkFrame(2, 3, { type: "text-delta", index: 10, text: "好" }));
  connections[0].frame(chunkFrame(3, 4, { type: "reasoning-delta", index: 11, text: "过" }));
  connections[0].frame(chunkFrame(4, 5, { type: "tool-call-delta", index: 0, argumentsDelta: "}" }));
  await waitFollow();
  const chunkCalls = calls.slice(-3);
  assert.deepEqual(chunkCalls.map((call) => call.meta?.kind), ["chunk", "chunk", "chunk"]);
  assert.equal(calls.at(-1).state.status, "ready");
  assert.equal(calls.at(-1).state.draft.text, "你好");
  assert.equal(calls.at(-1).state.draft.reasoning, "想过");
  assert.equal(calls.at(-1).state.draft.nextIndex, 6);

  connections[0].frame({ type: "agent/error", turn: 1, message: "x" }); await waitFollow();
  assert.equal(calls.at(-1).meta?.kind, "sync");
  connections[0].frame(settlementEnd({ revision: 5, index: 6 })); await waitFollow();
  assert.equal(calls.at(-1).meta?.kind, "sync");
  connections[0].frame(settlementEvent()); await waitFollow();
  assert.equal(calls.at(-1).meta?.kind, "sync");
  assert.equal(calls.at(-1).state.draft, undefined);
  connections[0].frame({ type: "assistant-stream", frame: { type: "start", attemptId: "next", revision: 6, turn: 1, step: 1 } }); await waitFollow();
  assert.equal(calls.at(-1).meta?.kind, "sync");
  assert.equal(calls.at(-1).state.draft.text, "");
  assert.equal(calls.at(-1).state.draft.reasoning, "");
  controller.select("b");
  assert.equal(calls.at(-1).meta?.kind, "sync");
  controller.dispose();
});

for (const [label, bad] of [
  ["首片缺少标识", { type: "tool-call-delta", index: 1, argumentsDelta: "x" }],
  ["中途变更 callId", { type: "tool-call-delta", index: 0, id: "other", argumentsDelta: "x" }],
  ["中途变更 name", { type: "tool-call-delta", index: 0, name: "write", argumentsDelta: "x" }],
]) test(`工具分片${label}时报错回滚草稿且内部映射不被污染`, async () => {
  const { controller, connections, calls } = metaHarness({ retryDelays: [0] });
  connections[0].frame(activeSnapshot());
  connections[0].frame(chunkFrame(2, 0, { type: "text-delta", index: 10, text: "前" }));
  connections[0].frame(chunkFrame(3, 1, { type: "tool-call-delta", index: 0, id: "c1", name: "read", argumentsDelta: "{" }));
  await waitFollow();
  assert.equal(calls.at(-1).state.draft.text, "前");
  connections[0].frame(chunkFrame(4, 2, bad));
  await waitFollow();
  const failed = calls.find((call, index) => index > 0 && call.state.status === "syncing" && call.state.draft?.nextIndex === 2);
  assert.ok(failed, "应回滚至坏分片之前并进入恢复");
  assert.equal(failed.state.draft.text, "前");
  assert.equal(failed.state.draft.reasoning, "");
  assert.equal(connections.length, 2);
  // 重连快照从已提交分片重建工具映射，合法续片与新工具首片继续通过增量校验。
  const replacement = activeSnapshot();
  replacement.assistantStream = { revision: 3, activeAttempt: { attemptId: "draft", turn: 1, step: 1, nextIndex: 2, stream: [
    { type: "chunk", time: 1, chunk: { type: "text-delta", index: 10, text: "前" } },
    { type: "chunk", time: 1, chunk: { type: "tool-call-delta", index: 0, id: "c1", name: "read", argumentsDelta: "{" } },
  ] } };
  connections[1].frame(replacement);
  connections[1].frame(chunkFrame(4, 2, { type: "tool-call-delta", index: 0, id: "c1", name: "read", argumentsDelta: "}" }));
  connections[1].frame(chunkFrame(5, 3, { type: "tool-call-delta", index: 1, id: "c2", name: "write", argumentsDelta: "{}" }));
  await waitFollow();
  assert.equal(calls.at(-1).state.status, "ready");
  assert.equal(calls.at(-1).state.draft.nextIndex, 4);
  controller.dispose();
});

test("turn 为 null 的 agent/error 在同会话自动重连无新 turn/start 快照时保留，新 turn/start 或切会话时清除", async () => {
  const { controller, connections, calls } = metaHarness({ retryDelays: [0] });
  const emptySnap = {
    type: "snapshot",
    sessionId: "a",
    cursor: -1,
    inheritedEventCount: 0,
    records: [],
    assistantStream: { revision: 0 },
  };
  connections[0].frame(emptySnap);
  await waitFollow();
  connections[0].frame({ type: "agent/error", turn: null, message: "消息已排队，但启动执行失败" });
  await waitFollow();
  assert.equal(calls.at(-1).state.agentError, "消息已排队，但启动执行失败");

  // 卸载关闭连接触发自动重连，收到仍无新 turn/start 的冷快照时应保留该错误提示
  connections[0].close();
  await waitFollow();
  assert.equal(connections.length, 2);
  connections[1].frame(emptySnap);
  await waitFollow();
  assert.equal(calls.at(-1).state.status, "ready");
  assert.equal(calls.at(-1).state.agentError, "消息已排队，但启动执行失败");

  // 收到新的 turn/start 后清除错误提示
  connections[1].frame({
    type: "event",
    event: { seq: 0, time: 1, type: "turn/start", data: { turn: 1 } },
  });
  await waitFollow();
  assert.equal(calls.at(-1).state.agentError, undefined);

  // 再次收到 turn: null 错误后切换会话应清除
  connections[1].frame({ type: "agent/error", turn: null, message: "再次失败" });
  await waitFollow();
  assert.equal(calls.at(-1).state.agentError, "再次失败");
  controller.select("b");
  assert.equal(calls.at(-1).state.agentError, undefined);
  controller.dispose();
});

test("结构化块按首次出现顺序保留时间并接受最终文本修正", async () => {
  const { controller, connections, calls } = metaHarness();
  const snapshot = activeSnapshot();
  snapshot.assistantStream.activeAttempt.stream = [];
  connections[0].frame(snapshot);
  const chunks = [
    { type: "block-start", index: 9, blockType: "text" },
    { type: "text-delta", index: 9, text: "" },
    { type: "text-delta", index: 2, text: "乙" },
    { type: "text-delta", index: 9, text: "甲" },
    { type: "block-end", index: 9, block: { type: "text", text: "修正" } },
    { type: "text-delta", index: 9, text: "迟到" },
    { type: "usage", usage: { inputTokens: 1, outputTokens: 2 } },
    { type: "usage", usage: { inputTokens: 3, outputTokens: 4 } },
    { type: "finish", reason: { kind: "stop" } },
  ];
  chunks.forEach((chunk, index) => connections[0].frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "draft", revision: index + 2, index, time: 100 + index, chunk } }));
  await waitFollow();
  const draft = calls.at(-1).state.draft;
  assert.deepEqual(draft.blocks.map((block) => block.index), [9, 2]);
  assert.equal(draft.blocks[0].startedAt, 100);
  assert.equal(draft.blocks[0].endedAt, 104);
  assert.equal(draft.firstTokenAt, 102);
  assert.equal(draft.text, "修正乙");
  assert.deepEqual(draft.usage, { inputTokens: 3, outputTokens: 4 });
  assert.equal(draft.nextIndex, chunks.length);
  controller.dispose();
});

test("重连快照展开条数不匹配时保留已发布草稿", async () => {
  const { controller, connections, calls } = metaHarness({ retryDelays: [0, 0] });
  connections[0].frame(activeSnapshot());
  connections[0].frame(chunkFrame(2, 0, { type: "text-delta", index: 7, text: "保留" }));
  await waitFollow();
  const published = calls.at(-1).state.draft;
  connections[0].close(); await waitFollow();
  const invalid = activeSnapshot();
  invalid.assistantStream.activeAttempt.stream = [{ type: "text-chunks", time0: 10, index: 7, dt: [2], texts: ["甲", "乙"] }];
  invalid.assistantStream.activeAttempt.nextIndex = 1;
  connections[1].frame(invalid); await waitFollow();
  assert.strictEqual(calls.at(-1).state.draft, published);
  assert.equal(calls.at(-1).state.draft.text, "保留");
  controller.dispose();
});

test("快照与实时折叠一致，已发布块不可变并保留规范索引", async () => {
  const { controller, connections, calls } = metaHarness();
  connections[0].frame(activeSnapshot());
  const chunks = [
    { type: "block-start", index: 8, blockType: "text" },
    { type: "text-delta", index: 8, text: "原" },
    { type: "block-end", index: 8, block: { type: "text", text: "最终", index: 99 } },
    { type: "block-end", index: 8, block: { type: "text", text: "重复" } },
    { type: "text-delta", index: 8, text: "迟到" },
  ];
  connections[0].frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "draft", revision: 2, index: 0, time: 10, chunk: chunks[0] } });
  await waitFollow();
  const prior = calls.at(-1).state.draft;
  chunks.slice(1).forEach((chunk, i) => connections[0].frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "draft", revision: i + 3, index: i + 1, time: i + 11, chunk } }));
  await waitFollow();
  const live = calls.at(-1).state.draft;
  assert.equal(prior.blocks[0].closed, false);
  assert.equal(prior.blocks[0].text, "");
  assert.equal(live.blocks[0].index, 8);
  assert.equal(live.blocks[0].text, "最终");
  assert.equal(live.nextIndex, 5);
  const other = metaHarness();
  const snapshot = activeSnapshot();
  snapshot.assistantStream.activeAttempt.stream = chunks.map((chunk, i) => ({ type: "chunk", time: i + 10, chunk }));
  snapshot.assistantStream.activeAttempt.nextIndex = chunks.length;
  other.connections[0].frame(snapshot); await waitFollow();
  assert.deepEqual(other.calls.at(-1).state.draft, live);
  controller.dispose(); other.controller.dispose();
});

test("工具最终块身份变化时回滚，合法关闭保留参数与精确时间", async () => {
  const { controller, connections, calls } = metaHarness({ retryDelays: [0] });
  connections[0].frame(activeSnapshot());
  connections[0].frame(chunkFrame(2, 0, { type: "tool-call-delta", index: 4, id: "id", name: "read", argumentsDelta: "{" }));
  await waitFollow();
  const previous = calls.at(-1).state.draft;
  connections[0].frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "draft", revision: 3, index: 1, time: 42, chunk: { type: "block-end", index: 4, block: { type: "tool-call", id: "other", name: "read", arguments: "{}" } } } });
  await waitFollow();
  assert.strictEqual(calls.at(-1).state.draft, previous);
  const snapshot = activeSnapshot();
  snapshot.assistantStream.activeAttempt.nextIndex = 2;
  snapshot.assistantStream.activeAttempt.stream = [
    { type: "chunk", time: 20, chunk: { type: "tool-call-delta", index: 4, id: "id", name: "read", argumentsDelta: "{" } },
    { type: "chunk", time: 42, chunk: { type: "block-end", index: 4, block: { type: "tool-call", id: "id", name: "read", arguments: "{}" } } },
  ];
  connections[1].frame(snapshot); await waitFollow();
  assert.deepEqual(calls.at(-1).state.draft.blocks[0], { index: 4, type: "tool-call", id: "id", name: "read", arguments: "{}", startedAt: 20, endedAt: 42, closed: true });
  controller.dispose();
});

for (const type of ["text", "reasoning"]) test(`${type} 交错分片和终态修正始终按块首次出现顺序聚合`, async () => {
  const { controller, connections, calls } = metaHarness();
  connections[0].frame(activeSnapshot());
  const chunks = [
    { type: "block-start", index: 7, blockType: type },
    { type: "block-start", index: 3, blockType: type },
    { type: `${type}-delta`, index: 3, text: "B" },
    { type: `${type}-delta`, index: 7, text: "A" },
    { type: "block-end", index: 7, block: { type, text: "A" } },
    { type: "block-end", index: 3, block: { type, text: "B" } },
    { type: "block-start", index: 9, blockType: type },
    { type: "block-start", index: 1, blockType: type },
    { type: `${type}-delta`, index: 9, text: "C" },
    { type: `${type}-delta`, index: 1, text: "D" },
    { type: "block-end", index: 1, block: { type, text: "修正" } },
    { type: `${type}-delta`, index: 9, text: "续" },
  ];
  for (let index = 0; index < chunks.length; index++) {
    connections[0].frame({ type: "assistant-stream", frame: { type: "chunk", attemptId: "draft", revision: index + 2, index, time: index + 100, chunk: chunks[index] } });
    if (index === 5 || index === chunks.length - 1) {
      await waitFollow();
      assert.equal(calls.at(-1).state.draft[type], index === 5 ? "AB" : "ABC续修正");
    }
  }
  const live = calls.at(-1).state.draft;
  assert.equal(live.firstTokenAt, 102);
  const other = metaHarness();
  const snapshot = activeSnapshot();
  snapshot.assistantStream.activeAttempt.stream = chunks.map((chunk, index) => ({ type: "chunk", time: index + 100, chunk }));
  snapshot.assistantStream.activeAttempt.nextIndex = chunks.length;
  other.connections[0].frame(snapshot); await waitFollow();
  assert.deepEqual(other.calls.at(-1).state.draft, live);
  controller.dispose(); other.controller.dispose();
});
