import assert from "node:assert/strict";
import { test } from "node:test";
import { Session } from "@mharness/session/server";
import { ReActAgent } from "./react-agent.ts";
import { createModelTurnDriver } from "./model-turn.ts";
import { createMockAdapter } from "../model/providers/mock.ts";
import { LlmRuntime } from "../model/runtime.ts";

test("已受理引导在正常结束意向后进入同一 Turn 的下一 Step", async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0;
  const session = new Session({ sessionId: "steer", createdAt: 0 });
  const driver = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => { calls++; return [{ chunk: { type: "text", delta: "ok" } }, { chunk: { type: "finish", reason: { kind: "stop" } } }]; }) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", preStep: async ({ step }) => { if (step === 1) { entered(); await gate; } } });
  const agent = new ReActAgent(session, driver);
  await agent.prompt({ requestId: "first", content: [{ type: "text", text: "first" }] });
  await ready;
  await agent.prompt({ requestId: "second", content: [{ type: "text", text: "second" }] });
  const item = session.inbox.nextTurn[0]!;
  await agent.inboxAction(item.id, { operationId: "steer", action: "steer" });
  release();
  await agent.waitForIdle();
  assert.equal(calls, 2);
  assert.deepEqual(session.snapshot().events.filter(event => event.type === "user/message" && "turn" in event.data).map(event => "turn" in event.data ? event.data.turn : null), [1, 1]);
  await agent.stop();
});

test("首次领取回滚后紧随其后的新请求唤醒旧队首", async () => {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  let failed = false;
  const session = new Session({ sessionId: "retry", createdAt: 0 });
  session.bindCommitter({ async commit(events) {
    if (!failed && events.some(event => event.type === "turn/start")) { failed = true; started(); await gate; throw new Error("rollback"); }
  } });
  const calls: string[] = [];
  const agent = new ReActAgent(session, async ({ session: current, turn }) => {
    calls.push(current.deriveMessages().at(-1)?.content.map(block => "text" in block ? block.text : "").join("") ?? "");
    await current.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  });
  await agent.prompt({ requestId: "old", content: [{ type: "text", text: "old" }] });
  await ready;
  const next = agent.prompt({ requestId: "new", content: [{ type: "text", text: "new" }] });
  release();
  await next;
  await agent.waitForIdle();
  await agent.waitForIdle();
  assert.deepEqual(calls, ["old", "new"]);
  await agent.stop();
});

test("新 Turn 先领取停驻引导再领取普通队首", async () => {
  const session = new Session({ sessionId: "parked", createdAt: 0 });
  const item = (id: string) => ({ id, requestId: id, content: [{ type: "text" as const, text: id }] });
  session.append({ type: "agent/inbox/spliced", data: { kind: "enqueue", item: item("steering") } });
  session.append({ type: "agent/inbox/spliced", data: { kind: "steer", itemId: "steering", operationId: "op" } });
  let messages: string[] = [];
  const agent = new ReActAgent(session, async ({ session: current, turn }) => {
    messages = current.deriveMessages().map(message => message.content.map(block => "text" in block ? block.text : "").join(""));
    await current.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  });
  await agent.prompt({ requestId: "new", content: [{ type: "text", text: "new" }] });
  await agent.waitForIdle();
  assert.deepEqual(messages, ["steering", "new"]);
  await agent.stop();
});

test("Step 预算耗尽后只有引导队列时仍自动开启下一 Turn", async () => {
  let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0;
  const session = new Session({ sessionId: "steer-only", createdAt: 0 });
  const driver = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => { calls++; return [{ chunk: { type: "text", delta: "ok" } }, { chunk: { type: "finish", reason: { kind: "stop" } } }]; }) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", maxSteps: 1, preStep: async ({ turn }) => { if (turn === 1) { entered(); await gate; } } });
  const agent = new ReActAgent(session, driver);
  await agent.prompt({ requestId: "first", content: [{ type: "text", text: "first" }] }); await ready;
  await agent.prompt({ requestId: "second", content: [{ type: "text", text: "second" }] });
  await agent.inboxAction(session.inbox.nextTurn[0]!.id, { operationId: "s", action: "steer" });
  release(); await agent.waitForIdle();
  assert.equal(calls, 2);
  assert.deepEqual(session.snapshot().events.filter(event => event.type === "turn/start").map(event => event.data.turn), [1, 2]);
  await agent.stop();
});

test("终态提交期间引导不能进入已关闭的 Turn", async () => {
  let release!: () => void; let entered!: () => void; let preEntered!: () => void; let failPre!: () => void;
  const preGate = new Promise<void>(resolve => { failPre = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const pre = new Promise<void>(resolve => { preEntered = resolve; });
  const session = new Session({ sessionId: "ending", createdAt: 0 });
  session.bindCommitter({ async commit(events) { if (events.some(event => event.type === "turn/end")) { entered(); await gate; } } });
  const driver = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => []) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", preStep: async () => { preEntered(); await preGate; throw new Error("pre-step failed"); } });
  const agent = new ReActAgent(session, driver);
  await agent.prompt({ requestId: "first", content: [{ type: "text", text: "first" }] }); await pre;
  await agent.prompt({ requestId: "second", content: [{ type: "text", text: "second" }] });
  const item = session.inbox.nextTurn[0]!;
  failPre(); await ready;
  const action = agent.inboxAction(item.id, { action: "steer", operationId: "steer" });
  release(); await assert.rejects(action, { code: "inbox/steer-unavailable" });
  await agent.waitForIdle(); await agent.stop();
});

test("终态提交失败时排队受理不能写入故障前缀", async () => {
  let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const session = new Session({ sessionId: "terminal-fault", createdAt: 0 });
  session.bindCommitter({ async commit(events) { if (events.some(event => event.type === "turn/end")) { entered(); await gate; throw new Error("rollback"); } } });
  const driver = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => [{ chunk: { type: "text", delta: "ok" } }, { chunk: { type: "finish", reason: { kind: "stop" } } }]) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "" });
  const agent = new ReActAgent(session, driver);
  await agent.prompt({ requestId: "first", content: [{ type: "text", text: "first" }] }); await ready;
  const next = agent.prompt({ requestId: "next", content: [{ type: "text", text: "next" }] });
  release(); await assert.rejects(next, { code: "agent_closed" });
  await agent.waitForIdle(); assert.equal(session.inbox.hasRequest("next"), false); await agent.stop();
});

test("取消先于首次领取提交到达时待发项保留原位且不写 turn/start", async () => {
  let releaseEdit!: () => void; let editStarted!: () => void;
  const editGate = new Promise<void>(resolve => { releaseEdit = resolve; });
  const editReady = new Promise<void>(resolve => { editStarted = resolve; });
  const session = new Session({ sessionId: "cancel-before-initial-claim", createdAt: 0 });
  session.bindCommitter({ async commit(events) {
    if (events.some(e => e.type === "agent/inbox/spliced" && e.data.kind === "edit")) {
      editStarted(); await editGate;
    }
  } });
  let calls = 0;
  const agent = new ReActAgent(session, async () => { calls++; });
  // 先在 session.on 回调里（enqueue 刚提交、#startDispatch 尚未把首次领取入队前）排队一条 edit 占住 #serialize
  let editPromise: Promise<{ accepted: true }> | undefined;
  session.on("session/event", (event) => {
    if (event.type === "agent/inbox/spliced" && event.data.kind === "enqueue" && !editPromise) {
      editPromise = agent.inboxAction(event.data.item.id, { operationId: "edit-1", action: "edit", text: "first-edited" });
    }
  });
  await agent.prompt({ requestId: "first", content: [{ type: "text", text: "first" }] });
  await editReady;
  // 此时 #startDispatch 已进入派发占位，首次领取排在 edit 之后；立即取消
  agent.cancel();
  releaseEdit();
  assert.ok(editPromise);
  await editPromise;
  await agent.waitForIdle();
  assert.equal(calls, 0);
  assert.deepEqual(session.snapshot().events.filter(e => e.type === "turn/start"), []);
  assert.deepEqual(session.inbox.nextTurn.map(item => item.requestId), ["first"]);
  await agent.stop();
});

test("Step 收尾期间取消时终态记为 aborted 且不自动派发旧队列", async () => {
  let releasePre!: () => void; let preEntered!: () => void;
  const preGate = new Promise<void>(resolve => { releasePre = resolve; });
  const preReady = new Promise<void>(resolve => { preEntered = resolve; });
  let releaseStepEnd!: () => void; let stepEndEntered!: () => void;
  const stepEndGate = new Promise<void>(resolve => { releaseStepEnd = resolve; });
  const stepEndReady = new Promise<void>(resolve => { stepEndEntered = resolve; });
  const session = new Session({ sessionId: "cancel-at-step-end", createdAt: 0 });
  let blockedStepEnd = false;
  session.bindCommitter({ async commit(events) {
    if (!blockedStepEnd && events.some(e => e.type === "step/end")) {
      blockedStepEnd = true; stepEndEntered(); await stepEndGate;
    }
  } });
  let calls = 0;
  const driver = createModelTurnDriver({
    runtime: new LlmRuntime({ mock: createMockAdapter(() => {
      calls++;
      return [{ chunk: { type: "text", delta: "ok" } }, { chunk: { type: "finish", reason: { kind: "stop" } } }];
    }) }),
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "",
    preStep: async ({ turn }) => {
      if (turn === 1) { preEntered(); await preGate; }
    },
  });
  const agent = new ReActAgent(session, driver);
  await agent.prompt({ requestId: "first", content: [{ type: "text", text: "first" }] });
  await preReady;
  await agent.prompt({ requestId: "queued", content: [{ type: "text", text: "queued" }] });
  releasePre();
  await stepEndReady;
  agent.cancel();
  releaseStepEnd();
  await agent.waitForIdle();
  assert.equal(calls, 1);
  const turnEnd = session.snapshot().events.findLast(e => e.type === "turn/end");
  assert.equal(turnEnd?.type, "turn/end");
  assert.equal(turnEnd.data.reason.kind, "aborted");
  assert.deepEqual(session.inbox.nextTurn.map(item => item.requestId), ["queued"]);
  await agent.stop();
});

test("移除最后一条引导与续步领取竞争时不会开启无引导输入的额外 Step", async () => {
  let releasePre!: () => void; let preEntered!: () => void;
  const preGate = new Promise<void>(resolve => { releasePre = resolve; });
  const preReady = new Promise<void>(resolve => { preEntered = resolve; });
  const session = new Session({ sessionId: "remove-last-steer", createdAt: 0 });
  let calls = 0;
  let removePromise: Promise<{ accepted: true }> | undefined;
  let steerItemId = "";
  const driver = createModelTurnDriver({
    runtime: new LlmRuntime({ mock: createMockAdapter(() => {
      calls++;
      return [{ chunk: { type: "text", delta: "ok" } }, { chunk: { type: "finish", reason: { kind: "stop" } } }];
    }) }),
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "",
    preStep: async ({ step }) => {
      if (step === 1) { preEntered(); await preGate; }
    },
  });
  // continueForSteering 裁决返回 true 时引导已原子领取，此时移除必须报 inbox/item-unavailable，不能出现无引导的空 Step 2。
  const agent = new ReActAgent(session, (ctx) => driver({
    ...ctx,
    continueForSteering: async (canContinue) => {
      const ok = await ctx.continueForSteering!(canContinue);
      if (ok && steerItemId && !removePromise) {
        removePromise = agent.inboxAction(steerItemId, { operationId: "rm-steer", action: "remove" });
      }
      return ok;
    },
  }));
  await agent.prompt({ requestId: "first", content: [{ type: "text", text: "first" }] });
  await preReady;
  await agent.prompt({ requestId: "second", content: [{ type: "text", text: "second" }] });
  steerItemId = session.inbox.nextTurn[0]!.id;
  await agent.inboxAction(steerItemId, { operationId: "steer-op", action: "steer" });
  releasePre();
  await agent.waitForIdle();
  assert.ok(removePromise);
  await assert.rejects(removePromise, { code: "inbox/item-unavailable" });
  assert.equal(calls, 2);
  assert.deepEqual(session.inbox.nextStep, []);
  await agent.stop();
});

test("取消先于后续 Step 引导领取提交到达时引导项留原位且零额外模型调用", async () => {
  let releasePre!: () => void; let preEntered!: () => void;
  const preGate = new Promise<void>(resolve => { releasePre = resolve; });
  const preReady = new Promise<void>(resolve => { preEntered = resolve; });
  const session = new Session({ sessionId: "cancel-before-steer-claim", createdAt: 0 });
  let calls = 0;
  let steerItemId = "";
  const driver = createModelTurnDriver({
    runtime: new LlmRuntime({ mock: createMockAdapter(() => {
      calls++;
      return [{ chunk: { type: "text", delta: "ok" } }, { chunk: { type: "finish", reason: { kind: "stop" } } }];
    }) }),
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "",
    preStep: async ({ step }) => {
      if (step === 1) { preEntered(); await preGate; }
    },
  });
  const agent = new ReActAgent(session, (ctx) => driver({
    ...ctx,
    continueForSteering: async (canContinue) => {
      agent.cancel();
      return await ctx.continueForSteering!(canContinue);
    },
  }));
  await agent.prompt({ requestId: "first", content: [{ type: "text", text: "first" }] });
  await preReady;
  await agent.prompt({ requestId: "second", content: [{ type: "text", text: "second" }] });
  steerItemId = session.inbox.nextTurn[0]!.id;
  await agent.inboxAction(steerItemId, { operationId: "steer-op", action: "steer" });
  releasePre();
  await agent.waitForIdle();
  assert.equal(calls, 1);
  assert.deepEqual(session.inbox.nextStep.map(item => item.requestId), ["second"]);
  await agent.stop();
});

test("step/end 提交失败发布错误通知时已关闭准入，错误观察者不能再落盘新入队", async () => {
  const session = new Session({ sessionId: "step-end-fault", createdAt: 0 });
  session.bindCommitter({ async commit(events) {
    if (events.some(e => e.type === "step/end")) throw new Error("step-end-failed");
  } });
  const driver = createModelTurnDriver({
    runtime: new LlmRuntime({ mock: createMockAdapter(() => [
      { chunk: { type: "text", delta: "ok" } },
      { chunk: { type: "finish", reason: { kind: "stop" } } },
    ]) }),
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "",
  });
  const agent = new ReActAgent(session, driver);
  let afterFaultPromise: Promise<{ accepted: true }> | undefined;
  agent.onObservation((notice) => {
    if (notice.type === "agent/error" && !afterFaultPromise) {
      afterFaultPromise = agent.prompt({ requestId: "after-fault", content: [{ type: "text", text: "after-fault" }] });
    }
  });
  await agent.prompt({ requestId: "first", content: [{ type: "text", text: "first" }] });
  await agent.waitForIdle();
  assert.ok(afterFaultPromise);
  await assert.rejects(afterFaultPromise, { code: "agent_closed" });
  assert.equal(session.inbox.hasRequest("after-fault"), false);
  await agent.stop();
});

test("error 终态提交期间新入队的普通消息仍能触发后续唤醒", async () => {
  let releaseTurnEnd!: () => void; let turnEndEntered!: () => void;
  const turnEndGate = new Promise<void>(resolve => { releaseTurnEnd = resolve; });
  const turnEndReady = new Promise<void>(resolve => { turnEndEntered = resolve; });
  const session = new Session({ sessionId: "error-finish-wake", createdAt: 0 });
  let blocked = false;
  session.bindCommitter({ async commit(events) {
    if (!blocked && events.some(e => e.type === "turn/end" && e.data.reason.kind === "error")) {
      blocked = true; turnEndEntered(); await turnEndGate;
    }
  } });
  let calls = 0;
  const driver = createModelTurnDriver({
    runtime: new LlmRuntime({ mock: createMockAdapter(() => {
      calls++;
      if (calls === 1) return [];
      return [{ chunk: { type: "text", delta: "recovered" } }, { chunk: { type: "finish", reason: { kind: "stop" } } }];
    }) }),
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "",
  });
  const agent = new ReActAgent(session, driver);
  await agent.prompt({ requestId: "first", content: [{ type: "text", text: "first" }] });
  await turnEndReady;
  // turn/end(error) 提交期间排队新消息，提交完成后应立即唤醒启动 Turn 2
  const next = agent.prompt({ requestId: "second", content: [{ type: "text", text: "second" }] });
  releaseTurnEnd();
  await next;
  await agent.waitForIdle();
  assert.equal(calls, 2);
  assert.deepEqual(session.inbox.nextTurn, []);
  await agent.stop();
});

test("移除最后一条引导先于续步裁决完成时正常结束且零额外模型调用", async () => {
  let releasePre!: () => void; let preEntered!: () => void;
  const preGate = new Promise<void>(resolve => { releasePre = resolve; });
  const preReady = new Promise<void>(resolve => { preEntered = resolve; });
  const session = new Session({ sessionId: "remove-before-continue", createdAt: 0 });
  let calls = 0;
  let steerItemId = "";
  let removePromise: Promise<{ accepted: true }> | undefined;
  const driver = createModelTurnDriver({
    runtime: new LlmRuntime({ mock: createMockAdapter(() => {
      calls++;
      return [{ chunk: { type: "text", delta: "ok" } }, { chunk: { type: "finish", reason: { kind: "stop" } } }];
    }) }),
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "",
    preStep: async ({ step }) => {
      if (step === 1) { preEntered(); await preGate; }
    },
  });
  const agent = new ReActAgent(session, driver);
  session.on("session/event", (event) => {
    if (event.type === "step/end" && event.data.step === 1 && steerItemId && !removePromise) {
      removePromise = agent.inboxAction(steerItemId, { operationId: "rm-before", action: "remove" });
    }
  });
  await agent.prompt({ requestId: "first", content: [{ type: "text", text: "first" }] });
  await preReady;
  await agent.prompt({ requestId: "second", content: [{ type: "text", text: "second" }] });
  steerItemId = session.inbox.nextTurn[0]!.id;
  await agent.inboxAction(steerItemId, { operationId: "steer-op", action: "steer" });
  releasePre();
  await agent.waitForIdle();
  assert.ok(removePromise);
  await removePromise;
  assert.equal(calls, 1);
  assert.deepEqual(session.inbox.nextStep, []);
  await agent.stop();
});
