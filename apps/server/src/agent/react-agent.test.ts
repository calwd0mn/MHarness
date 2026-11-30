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

test("prompt() 通过单次 commitBatch 原子落盘 [turn/start, user/message] 后才启动 runTurn 并返回 accepted", async () => {
  const session = new Session({ sessionId: "ra-1", createdAt: 1 });
  const gate = deferred<void>();
  const committedBatches: (readonly SessionEvent[])[] = [];
  let commitStarted!: () => void;
  const started = new Promise<void>((resolve) => { commitStarted = resolve; });

  session.bindCommitter({
    async commit(events) {
      committedBatches.push(events);
      if (committedBatches.length === 1) {
        commitStarted();
        await gate.promise;
      }
    },
  });

  let runTurnCalls = 0;
  let seqAtRunTurn = -1;
  const turnDone = deferred<void>();
  const agent = new ReActAgent(session, async (ctx) => {
    runTurnCalls++;
    seqAtRunTurn = ctx.session.seq;
    turnDone.resolve();
  });

  const promptPromise = Promise.resolve(agent.prompt(promptReq("req-1")));
  await started;

  // 落盘未确认前：不启动 runTurn、内存无事件、但 agent.busy 为 true
  assert.equal(runTurnCalls, 0);
  assert.equal(session.seq, 0);
  assert.equal(agent.busy, true);
  assert.equal(committedBatches.length, 1);
  assert.deepEqual(committedBatches[0]!.map((e) => e.type), ["turn/start", "user/message"]);

  gate.resolve();
  const result = await promptPromise;
  assert.deepEqual(result, { accepted: true });

  await turnDone.promise;
  await agent.waitForIdle();
  assert.equal(runTurnCalls, 1);
  assert.equal(seqAtRunTurn, 2);
  assert.equal(session.seq, 2);
  await agent.stop();
});

test("并发相同 requestId 合并为单次 commitBatch 与单次 runTurn，失败时双双拒绝且不占编号", async () => {
  const session = new Session({ sessionId: "ra-2", createdAt: 1 });
  let gate = deferred<void>();
  let shouldFail = true;
  const storageError = new Error("SQLITE_BUSY");
  let commitCalls = 0;
  let onCommitStart = () => {};

  session.bindCommitter({
    async commit() {
      commitCalls++;
      onCommitStart();
      await gate.promise;
      if (shouldFail) throw storageError;
    },
  });

  let runTurnCalls = 0;
  const agent = new ReActAgent(session, async () => {
    runTurnCalls++;
  });

  // 1) 失败场景：并发两个同 requestId
  const started1 = deferred<void>();
  onCommitStart = () => started1.resolve();
  const p1 = Promise.resolve(agent.prompt(promptReq("dup-req")));
  const p2 = Promise.resolve(agent.prompt(promptReq("dup-req")));
  await started1.promise;

  assert.equal(commitCalls, 1);
  gate.resolve();

  await assert.rejects(p1, (err) => err === storageError);
  await assert.rejects(p2, (err) => err === storageError);
  assert.equal(runTurnCalls, 0);
  assert.equal(session.seq, 0);
  assert.equal(agent.busy, false);

  // 2) 存储恢复后同 requestId 可重新提交，再次并发仍合并为一次
  shouldFail = false;
  gate = deferred<void>();
  const started2 = deferred<void>();
  onCommitStart = () => started2.resolve();
  const p3 = Promise.resolve(agent.prompt(promptReq("dup-req")));
  const p4 = Promise.resolve(agent.prompt(promptReq("dup-req")));
  await started2.promise;

  assert.equal(commitCalls, 2);
  gate.resolve();

  assert.deepEqual(await Promise.all([p3, p4]), [{ accepted: true }, { accepted: true }]);
  await agent.waitForIdle();
  assert.equal(runTurnCalls, 1);
  assert.equal(session.seq, 2);
  await agent.stop();
});

test("commitBatch 在途期间收到不同 requestId 的 prompt 或 runMaintenance 立即拒绝为 agent_busy", async () => {
  const session = new Session({ sessionId: "ra-3", createdAt: 1 });
  const gate = deferred<void>();
  const started = deferred<void>();
  session.bindCommitter({
    async commit() {
      started.resolve();
      await gate.promise;
    },
  });

  const agent = new ReActAgent(session, async () => {});
  const inFlight = Promise.resolve(agent.prompt(promptReq("req-a")));
  await started.promise;

  await assert.rejects(
    Promise.resolve().then(() => agent.prompt(promptReq("req-b"))),
    (err) => err instanceof AgentError && err.code === "agent_busy",
  );
  await assert.rejects(
    agent.runMaintenance(async () => "ok"),
    (err) => err instanceof AgentError && err.code === "agent_busy",
  );

  gate.resolve();
  await inFlight;
  await agent.waitForIdle();
  await agent.stop();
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
  assert.deepEqual(session.snapshot().events.map((e) => e.type), ["turn/start", "user/message"]);

  // 放行 Turn 退出 -> busy 命令原子落盘
  turnGate.resolve();
  await busyPromise;
  assert.equal(busyDone, true);
  assert.deepEqual(
    session.snapshot().events.map((e) => e.type),
    ["turn/start", "user/message", "turn/end", "command/run", "command/done"],
  );
  assert.deepEqual(committedBatches.at(-1)?.map((e) => e.type), ["command/run", "command/done"]);
  await agent.stop();
});

test("beginStop 在 prompt 落盘在途时触发：落盘成功后立即中止新 Turn 且 stop() 等待其退出", async () => {
  const session = new Session({ sessionId: "ra-5", createdAt: 1 });
  const commitGate = deferred<void>();
  const commitStarted = deferred<void>();
  session.bindCommitter({
    async commit() {
      commitStarted.resolve();
      await commitGate.promise;
    },
  });

  let observedAborted = false;
  const turnExitGate = deferred<void>();
  const turnStarted = deferred<void>();
  const agent = new ReActAgent(session, async (ctx) => {
    observedAborted = ctx.signal.aborted;
    turnStarted.resolve();
    await turnExitGate.promise;
  });

  const promptPromise = Promise.resolve(agent.prompt(promptReq("req-stop")));
  await commitStarted.promise;

  let stopFinished = false;
  const stopPromise = agent.stop().then(() => { stopFinished = true; });

  // 放行落盘，Turn 应立即看到 aborted=true，且 stop() 必须等 Turn 退出
  commitGate.resolve();
  await promptPromise;
  await turnStarted.promise;
  assert.equal(observedAborted, true);
  assert.equal(stopFinished, false);

  turnExitGate.resolve();
  await stopPromise;
  assert.equal(stopFinished, true);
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
    ["turn/start", "user/message"],
  );
});
