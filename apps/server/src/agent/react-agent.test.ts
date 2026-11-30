import assert from "node:assert/strict";
import { test } from "node:test";
import { Session, type SessionEvent } from "@mharness/session/server";
import { AgentError, ReActAgent } from "./react-agent.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const promptReq = (requestId: string, text = `msg-${requestId}`) => ({
  requestId,
  content: [{ type: "text" as const, text }],
});

test("入队提交后确认，领取批次提交后才启动驱动", async () => {
  const session = new Session({ sessionId: "ra-1", createdAt: 1 });
  const enqueueGate = deferred<void>(); const claimGate = deferred<void>();
  const enqueueStarted = deferred<void>(); const claimStarted = deferred<void>();
  const batches: (readonly SessionEvent[])[] = [];
  session.bindCommitter({ async commit(events) {
    batches.push(events);
    if (batches.length === 1) { enqueueStarted.resolve(); await enqueueGate.promise; }
    if (batches.length === 2) { claimStarted.resolve(); await claimGate.promise; }
  } });
  let calls = 0;
  const agent = new ReActAgent(session, async () => { calls++; });
  const promise = agent.prompt(promptReq("r"));
  await enqueueStarted.promise;
  assert.equal(session.seq, 0); assert.equal(calls, 0); assert.equal(agent.busy, true);
  enqueueGate.resolve(); assert.deepEqual(await promise, { accepted: true });
  await claimStarted.promise;
  assert.deepEqual(batches.map(batch => batch.map(event => event.type)), [["agent/inbox/spliced"], ["turn/start", "agent/inbox/spliced", "user/message"]]);
  assert.equal(calls, 0); assert.equal(session.seq, 1);
  claimGate.resolve(); await agent.waitForIdle();
  assert.equal(calls, 1); assert.equal(session.seq, 4); await agent.stop();
});

test("并发同编号受理成功只写一次，回滚后编号可以重用", async () => {
  const session = new Session({ sessionId: "ra-2", createdAt: 1 });
  let fail = true; let attempts = 0;
  session.bindCommitter({ async commit(events) {
    if (events[0]?.type === "agent/inbox/spliced" && events[0].data.kind === "enqueue") {
      attempts++; if (fail) throw new Error("rollback");
    }
  } });
  const agent = new ReActAgent(session, async () => {});
  await assert.rejects(agent.prompt(promptReq("r")));
  assert.equal(session.inbox.hasRequest("r"), false);
  fail = false;
  assert.deepEqual(await Promise.all([agent.prompt(promptReq("r")), agent.prompt(promptReq("r"))]), [{ accepted: true }, { accepted: true }]);
  await agent.waitForIdle(); assert.equal(attempts, 2); await agent.stop();
});

test("入队在途时维护保持独占，新编号在提交顺序中等待", async () => {
  const session = new Session({ sessionId: "ra-3", createdAt: 1 });
  const gate = deferred<void>(); const started = deferred<void>(); let first = true;
  session.bindCommitter({ async commit() { if (first) { first = false; started.resolve(); await gate.promise; } } });
  const agent = new ReActAgent(session, async () => {});
  const a = agent.prompt(promptReq("a")); await started.promise;
  const b = agent.prompt(promptReq("b"));
  await assert.rejects(agent.runMaintenance(async () => {}), { code: "agent_busy" });
  gate.resolve(); await Promise.all([a, b]); await agent.waitForIdle();
  assert.equal(session.inbox.hasRequest("b"), true); await agent.stop();
});

test("recordBusyCommand 在 prompt 落盘在途期间调用时等待新 Turn 退出后再原子提交", async () => {
  const session = new Session({ sessionId: "ra-4", createdAt: 1 });
  const promptCommitGate = deferred<void>();
  const promptCommitStarted = deferred<void>();
  const committedBatches: (readonly SessionEvent[])[] = [];

  session.bindCommitter({
    async commit(events) {
      committedBatches.push(events);
      if (committedBatches.length === 1) {
        promptCommitStarted.resolve();
        await promptCommitGate.promise;
      }
    },
  });

  const turnGate = deferred<void>();
  const turnStarted = deferred<void>();
  const agent = new ReActAgent(session, async (ctx) => {
    turnStarted.resolve();
    await turnGate.promise;
    await ctx.session.commit({ type: "turn/end", data: { turn: ctx.turn, reason: { kind: "completed" } } });
  });

  const promptPromise = Promise.resolve(agent.prompt(promptReq("req-1")));
  await promptCommitStarted.promise;

  // 在 prompt 落盘尚未完成时调用 recordBusyCommand
  let busyDone = false;
  const busyPromise = agent.recordBusyCommand(
    { commandId: "cmd-1", name: "compact", source: { kind: "user" } },
    "会话正忙",
  ).then(() => { busyDone = true; });

  // 放行 prompt 落盘 -> 启动 Turn
  promptCommitGate.resolve();
  await promptPromise;
  await turnStarted.promise;

  // Turn 运行中，busy 命令仍未写入
  await Promise.resolve();
  assert.equal(busyDone, false);
  assert.deepEqual(session.snapshot().events.map((e) => e.type), ["agent/inbox/spliced", "turn/start", "agent/inbox/spliced", "user/message"]);

  // 放行 Turn 退出 -> busy 命令原子落盘
  turnGate.resolve();
  await busyPromise;
  assert.equal(busyDone, true);
  assert.deepEqual(
    session.snapshot().events.map((e) => e.type),
    ["agent/inbox/spliced", "turn/start", "agent/inbox/spliced", "user/message", "turn/end", "command/run", "command/done"],
  );
  assert.deepEqual(committedBatches.at(-1)?.map((e) => e.type), ["command/run", "command/done"]);
  await agent.stop();
});

test("关闭发生在入队提交期间时保留队列并停止派发", async () => {
  const session = new Session({ sessionId: "ra-5", createdAt: 1 });
  const gate = deferred<void>(); const started = deferred<void>();
  session.bindCommitter({ async commit() { started.resolve(); await gate.promise; } });
  let calls = 0; const agent = new ReActAgent(session, async () => { calls++; });
  const prompt = agent.prompt(promptReq("r")); await started.promise;
  const stop = agent.stop(); gate.resolve(); await prompt; await stop;
  assert.equal(calls, 0); assert.equal(session.inbox.nextTurn.length, 1);
});

test("Turn 终态提交失败触发驱逐时，排队中的 recordBusyCommand 拒绝且不向未闭合前缀写入", async () => {
  const { TerminalCommitError } = await import("./model-turn.ts");
  const session = new Session({ sessionId: "ra-6", createdAt: 1 });
  const turnGate = deferred<void>();
  const turnStarted = deferred<void>();
  const faultTriggered = deferred<void>();

  const agent = new ReActAgent(session, async () => {
    turnStarted.resolve();
    await turnGate.promise;
    throw new TerminalCommitError("turn/end", new Error("SQLITE_FULL"));
  });
  agent.onFatalFault(() => {
    faultTriggered.resolve();
    void agent.stop();
  });

  await agent.prompt(promptReq("req-fault"));
  await turnStarted.promise;

  const busyPromise = agent.recordBusyCommand(
    { commandId: "cmd-busy-fault", name: "compact", source: { kind: "user" } },
    "会话正忙",
  );

  turnGate.resolve();
  await assert.rejects(
    busyPromise,
    (error: unknown) => error instanceof AgentError && error.code === "agent_closed",
  );
  await faultTriggered.promise;
  await agent.stop();
  assert.deepEqual(
    session.snapshot().events.map((e) => e.type),
    ["agent/inbox/spliced", "turn/start", "agent/inbox/spliced", "user/message"],
  );
});
