import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { Session, recoverInterruptedSession } from "@mharness/session/server";
import { openTestSqlite } from "../test-support/sqlite.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentManager } from "../agent/manager.ts";
import { SessionCommandController } from "../commands.ts";
import { createModelTurnDriver } from "../agent/model-turn.ts";
import { createMockAdapter } from "../model/providers/mock.ts";
import { LlmRuntime } from "../model/runtime.ts";
import { defineLocalTool, ToolRegistry } from "./registry.ts";
import { defineLocalToolOutput, HarnessError } from "./result.ts";
import { ApprovalService } from "../approval/service.ts";
import { runToolBatch } from "./batch.ts";

test("真实批次按声明顺序执行并让下一步读取已结算结果", async () => {
  const session = new Session({ sessionId: "batch", createdAt: 0 });
  const executed: number[] = [];
  const registry = new ToolRegistry();
  registry.register(defineLocalTool({ name: "read", version: "1", description: "read", input: z.strictObject({ n: z.number() }), timeoutMs: 100, sideEffect: "read-only", output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }), handler: ({ n }) => { executed.push(n); return n; } }));
  let requests = 0;
  const drive = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => ++requests === 1 ? [
    { chunk: { type: "tool_call", index: 0, callId: "a", name: "read", argumentsDelta: '{"n":1}' } },
    { chunk: { type: "tool_call", index: 1, callId: "b", name: "read", argumentsDelta: '{"n":2}' } },
    { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
  ] : [{ chunk: { type: "finish", reason: { kind: "stop" } } }]) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", toolRegistry: registry });
  await drive({ session, turn: 1, step: 1, signal: new AbortController().signal, publishStream: () => {}, reportError: () => {} });
  assert.deepEqual(executed, [1, 2]);
  assert.equal(requests, 2);
  assert.deepEqual(session.snapshot().events.filter((event) => event.type === "tool/call").map((event) => event.data.callId), ["a", "b"]);
});

function preparedSession(calls: { id: string; name: string; arguments: string }[]) {
  const session = new Session({ sessionId: `batch-${Math.random()}`, createdAt: 0 });
  session.append({ type: "assistant/message", surfaceOp: "append", data: { turn: 1, step: 1, message: { id: "assistant", role: "assistant", source: { provider: "mock", model: "m" }, content: calls.map((call) => ({ type: "tool-call" as const, ...call })) }, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true } });
  return session;
}
function makeRegistry(handler: (n: number, signal: AbortSignal) => number | Promise<number>, approvalPolicy: "allow" | "ask" = "allow", concludeTurn = false) {
  const registry = new ToolRegistry();
  registry.register(defineLocalTool({ name: "read", version: "1", description: "read", input: z.strictObject({ n: z.number() }), timeoutMs: 100, approvalPolicy, concludeTurn, output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }), handler: ({ n }, signal) => handler(n, signal) }));
  return registry;
}
const calls = [1, 2, 3].map((n) => ({ id: String(n), name: "read", arguments: JSON.stringify({ n }) }));

test("参数错误与明确业务失败只结算对应项并继续", async () => {
  const declared = [{ ...calls[0]!, arguments: "{" }, calls[1]!, calls[2]!];
  const session = preparedSession(declared);
  const ran: number[] = [];
  const result = await runToolBatch(session, makeRegistry((n) => { ran.push(n); if (n === 2) throw new HarnessError("业务失败", "BusinessError", "BUSINESS"); return n; }), new ApprovalService(null), { turn: 1, step: 1 }, declared, new AbortController().signal);
  assert.deepEqual(result, { kind: "completed", concludeTurn: false });
  assert.deepEqual(ran, [2, 3]);
  const events = session.snapshot().events;
  assert.deepEqual(events.filter((e) => e.type === "tool/result").map((e) => e.data.error?.code), ["INVALID_JSON", "BUSINESS", undefined]);
  assert.equal(events.filter((e) => e.type === "tool/operation").length, 2);
});

test("明确拒绝优先于已有结束意向，后续调用不派发", async () => {
  const session = preparedSession(calls);
  let approvalCount = 0;
  const service = new ApprovalService(async () => ++approvalCount === 1 ? "allowed-once" : "rejected");
  const ran: number[] = [];
  const result = await runToolBatch(session, makeRegistry((n) => { ran.push(n); return n; }, "ask", true), service, { turn: 1, step: 1 }, calls, new AbortController().signal);
  assert.deepEqual(result, { kind: "rejected" });
  assert.deepEqual(ran, [1]);
  assert.deepEqual(session.snapshot().events.filter((e) => e.type === "tool/result").map((e) => e.data.error?.code), [undefined, "APPROVAL_REJECTED", "TOOL_NOT_STARTED"]);
});

test("等待 tool/operation 提交期间取消不执行，派发后的取消传给正文并保留已成功项", async () => {
  for (const phase of ["commit", "running"] as const) {
    const session = preparedSession(calls);
    const controller = new AbortController();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const ran: number[] = [];
    let toolSignal: AbortSignal | undefined;
    let ops = 0;
    if (phase === "commit") {
      session.bindCommitter({
        async commit(events) {
          if (events.some((e) => e.type === "tool/operation") && ++ops === 2) {
            entered();
            await wait;
          }
        },
      });
    }
    const registry = makeRegistry(async (n, signal) => { ran.push(n); if (n === 2 && phase === "running") { toolSignal = signal; entered(); await wait; } return n; });
    const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, calls, controller.signal);
    await started; controller.abort(); release();
    assert.deepEqual(await task, { kind: "aborted" });
    assert.deepEqual(ran, phase === "running" ? [1, 2] : [1]);
    if (phase === "running") assert.equal(toolSignal?.aborted, true);
    assert.deepEqual(session.snapshot().events.filter((e) => e.type === "tool/result").map((e) => e.data.error?.code), [undefined, phase === "running" ? "ABORTED" : "ABORTED_BEFORE_DISPATCH", "ABORTED_BEFORE_DISPATCH"]);
  }
});

test("同步和异步普通异常都安全结算并阻止后续调用", async () => {
  for (const asyncFailure of [false, true]) {
    const session = preparedSession(calls);
    const ran: number[] = [];
    const result = await runToolBatch(session, makeRegistry((n) => { ran.push(n); if (n === 2) { if (asyncFailure) return Promise.reject(new Error("secret")); throw new Error("secret"); } return n; }), new ApprovalService(null), { turn: 1, step: 1 }, calls, new AbortController().signal);
    assert.deepEqual(result, { kind: "failed" });
    assert.deepEqual(ran, [1, 2]);
    assert.equal(JSON.stringify(session.snapshot().events).includes("secret"), false);
    assert.deepEqual(session.snapshot().events.filter((e) => e.type === "tool/result").map((e) => e.data.message.source.callId), ["1", "2", "3"]);
  }
});

test("真实 Agent 与 SQLite 中审批等待取消或派发后取消均停止续答", async () => {
  for (const phase of ["approval", "running"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "mharness-batch-"));
    const db = await openTestSqlite(join(dir, "events.sqlite"));
    const store = db.persistence;
    const handle = await store.create({ sessionId: "s", createdAt: 1 }); await handle.flush(); await handle.close();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const executed: number[] = [];
    const registry = makeRegistry(async (n) => { executed.push(n); if (n === 2) { entered(); await waiting; } return n; }, phase === "approval" ? "ask" : "allow");
    const approvals = new ApprovalService(async () => { entered(); await waiting; return "allowed-once" as const; });
    let requests = 0;
    const drive = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => { requests++; return [
      { chunk: { type: "tool_call", index: 0, callId: "1", name: "read", argumentsDelta: '{"n":1}' } },
      { chunk: { type: "tool_call", index: 1, callId: "2", name: "read", argumentsDelta: '{"n":2}' } },
      { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
    ]; }) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", toolRegistry: registry, approvalService: approvals });
    const manager = new AgentManager(store, drive);
    try {
      const commands = new SessionCommandController(manager);
      await commands.prompt({ sessionId: "s", requestId: "r", content: [{ type: "text", text: "go" }] });
      await started;
      const agent = manager.get("s"); assert.ok(agent);
      await commands.cancel("s"); release(); await agent.waitForIdle();
      assert.equal(requests, 1);
      assert.deepEqual(executed, phase === "approval" ? [] : [1, 2]);
      const results = agent.session.snapshot().events.filter((e) => e.type === "tool/result");
      assert.equal(results.length, 2);
      assert.equal(results[0]?.data.error?.code, phase === "approval" ? "ABORTED_BEFORE_DISPATCH" : undefined);
      assert.equal(results[1]?.data.error?.code, phase === "approval" ? "ABORTED_BEFORE_DISPATCH" : "ABORTED");
      const reader = await store.open("s", "read"); assert.ok(reader);
      assert.equal((await reader.read()).filter((e) => e.type === "tool/result").length, 2);
      await reader.close();
    } finally { release(); await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); }
  }
});

test("不同 Step 重用调用编号时操作与结果独立并在下一请求前落盘", async () => {
  const session = new Session({ sessionId: "same-id", createdAt: 0 });
  let persisted = 0;
  session.bindCommitter({ async commit(events) { persisted = events.at(-1)!.seq + 1; } });
  let requests = 0;
  const registry = makeRegistry((n) => n, "ask");
  const drive = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => {
    requests++;
    if (requests > 1) {
      const events = session.snapshot().events;
      const priorEnd = events.findLast((e) => e.type === "step/end");
      assert.ok(priorEnd && priorEnd.seq < persisted);
    }
    return requests <= 2 ? [
      { chunk: { type: "tool_call", index: 0, callId: "same", name: "read", argumentsDelta: JSON.stringify({ n: requests }) } },
      { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
    ] : [{ chunk: { type: "finish", reason: { kind: "stop" } } }];
  }) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", toolRegistry: registry, approvalService: new ApprovalService(async () => "allowed-once" as const) });
  await drive({ session, turn: 1, step: 1, signal: new AbortController().signal, publishStream: () => {}, reportError: () => {} });
  const events = session.snapshot().events;
  const asked = events.filter((e) => e.type === "approval/asked");
  assert.equal(asked.length, 2); assert.notEqual(asked[0]?.data.id, asked[1]?.data.id);
  const operations = events.filter((e) => e.type === "tool/operation");
  assert.equal(operations.length, 2); assert.notEqual(operations[0]?.data.operationId, operations[1]?.data.operationId);
  assert.deepEqual(events.filter((e) => e.type === "tool/result").map((e) => [e.data.step, e.data.operationId]), operations.map((e) => [e.data.step, e.data.operationId]));
  assert.equal(requests, 3);
});

test("生成未完成的参数只保存失败 Attempt，不调度", async () => {
  const session = new Session({ sessionId: "incomplete", createdAt: 0 });
  let executions = 0;
  const drive = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => [
    { chunk: { type: "tool_call", index: 0, callId: "c", name: "read", argumentsDelta: '{"n":' } },
    { chunk: { type: "finish", reason: { kind: "output_limit" } } },
  ]) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", toolRegistry: makeRegistry((n) => { executions++; return n; }) });
  await drive({ session, turn: 1, step: 1, signal: new AbortController().signal, publishStream: () => {}, reportError: () => {} });
  assert.equal(executions, 0);
  assert.equal(session.snapshot().events.some((e) => e.type === "tool/call"), false);
  assert.equal(session.snapshot().events.some((e) => e.type === "assistant/attempt"), true);
});

test("带结束意向的成功后用户拒绝仍由 Turn 中止且不续答", async () => {
  const session = new Session({ sessionId: "reject-after-success", createdAt: 0 });
  let approvals = 0; let requests = 0;
  const ran: number[] = [];
  const drive = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => { requests++; return [
    ...calls.map((call, index) => ({ chunk: { type: "tool_call" as const, index, callId: call.id, name: call.name, argumentsDelta: call.arguments } })),
    { chunk: { type: "finish" as const, reason: { kind: "tool_calls" as const } } },
  ]; }) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", toolRegistry: makeRegistry((n) => { ran.push(n); return n; }, "ask", true), approvalService: new ApprovalService(async () => ++approvals === 1 ? "allowed-once" : "rejected") });
  await drive({ session, turn: 1, step: 1, signal: new AbortController().signal, publishStream: () => {}, reportError: () => {} });
  assert.equal(requests, 1); assert.deepEqual(ran, [1]);
  const events = session.snapshot().events;
  assert.deepEqual(events.filter((e) => e.type === "tool/result").map((e) => e.data.error?.code), [undefined, "APPROVAL_REJECTED", "TOOL_NOT_STARTED"]);
  const end = events.at(-1); assert.equal(end?.type === "turn/end" && end.data.reason.kind, "blocked");
});

test("输出契约失败保留失败结局并继续同批后续项", async () => {
  const session = preparedSession(calls.slice(0, 2));
  const ran: number[] = [];
  const registry = new ToolRegistry();
  registry.register(defineLocalTool({ name: "read", version: "1", description: "read", input: z.strictObject({ n: z.number() }), timeoutMs: 100, sideEffect: "read-only", output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }), handler: ({ n }) => { ran.push(n); return n === 1 ? NaN : n; } }));
  const outcome = await runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, calls.slice(0, 2), new AbortController().signal);
  assert.deepEqual(outcome, { kind: "completed", concludeTurn: false }); assert.deepEqual(ran, [1, 2]);
  assert.deepEqual(session.snapshot().events.filter((e) => e.type === "tool/result").map((e) => e.data.error?.code), ["INVALID_TOOL_OUTPUT", undefined]);
});

test("tool/call 或 tool/operation 提交失败阻止工具派发且无内存脏状态", async () => {
  for (const target of ["tool/call", "tool/operation"] as const) {
    const session = preparedSession(calls);
    const fault = new Error(`${target} commit failed`);
    const reported: unknown[] = [];
    session.bindCommitter({
      async commit(events) {
        if (events.some((e) => e.type === target)) throw fault;
      },
    });
    let executions = 0;
    await assert.rejects(
      runToolBatch(session, makeRegistry((n) => { executions++; return n; }), new ApprovalService(null), { turn: 1, step: 1 }, calls, new AbortController().signal, (err) => reported.push(err)),
      (err) => err === fault,
    );
    assert.equal(executions, 0);
    assert.deepEqual(reported, [fault]);
    assert.equal(session.snapshot().events.some((e) => e.type === target), false);
    assert.equal(session.snapshot().events.some((e) => e.type === "tool/result"), false);
  }
});

test("真实 Agent 在 tool/operation 提交等待期间取消不会执行正文", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-checkpoint-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  const store = db.persistence;
  const handle = await store.create({ sessionId: "s", createdAt: 1 }); await handle.flush(); await handle.close();
  let release!: () => void; const waiting = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; });
  let executions = 0; let requests = 0;
  const drive = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => { requests++; return [
    { chunk: { type: "tool_call", index: 0, callId: "1", name: "read", argumentsDelta: '{"n":1}' } },
    { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
  ]; }) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", toolRegistry: makeRegistry((n) => { executions++; return n; }) });
  const manager = new AgentManager(store, drive);
  manager.onLoaded((agent) => {
    const original = agent.session.commit.bind(agent.session);
    agent.session.commit = (async (candidate: Parameters<typeof original>[0]) => {
      if (candidate.type === "tool/operation") { entered(); await waiting; }
      return original(candidate);
    }) as typeof agent.session.commit;
  });
  try {
    const commands = new SessionCommandController(manager);
    await commands.prompt({ sessionId: "s", requestId: "r", content: [{ type: "text", text: "go" }] });
    await started; const agent = manager.get("s"); assert.ok(agent); await commands.cancel("s"); release(); await agent.waitForIdle();
    assert.equal(executions, 0); assert.equal(requests, 1);
    assert.equal(agent.session.snapshot().events.find((e) => e.type === "tool/result")?.data.error?.code, "ABORTED_BEFORE_DISPATCH");
  } finally { release(); await manager.close(); await db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("stop 结束但携带调用时以协议错误结算且不派发", async () => {
  const session = new Session({ sessionId: "stop-call", createdAt: 0 });
  let executions = 0;
  const drive = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => [
    { chunk: { type: "tool_call", index: 0, callId: "c", name: "read", argumentsDelta: '{"n":1}' } },
    { chunk: { type: "finish", reason: { kind: "stop" } } },
  ]) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", toolRegistry: makeRegistry((n) => { executions++; return n; }) });
  await drive({ session, turn: 1, step: 1, signal: new AbortController().signal, publishStream: () => {}, reportError: () => {} });
  assert.equal(executions, 0);
  const events = session.snapshot().events;
  const attempt = events.find((event) => event.type === "assistant/attempt");
  assert.equal(attempt?.data.outcome, "failed");
  assert.deepEqual(attempt?.data.reason, { code: "PROTOCOL", message: "Provider stream violated the expected protocol" });
  assert.equal(events.some((event) => event.type === "assistant/message" || event.type === "tool/call" || event.type === "tool/result" || event.type === "approval/asked"), false);
});

test("审批 asked 与 decided 提交失败记录存储错误码，渠道失败记录 UNKNOWN", async () => {
  for (const phase of ["asked", "decided", "channel"] as const) {
    const session = new Session({ sessionId: `approval-${phase}`, createdAt: 0 });
    session.bindCommitter({
      async commit(events) {
        if ((phase === "asked" && events.some((e) => e.type === "approval/asked")) ||
          (phase === "decided" && events.some((e) => e.type === "approval/decided"))) {
          throw Object.assign(new Error("secret"), { code: "SQLITE_BUSY" });
        }
      },
    });
    let executions = 0;
    const drive = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => [
      { chunk: { type: "tool_call", index: 0, callId: "1", name: "read", argumentsDelta: '{"n":1}' } },
      { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
    ]) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", toolRegistry: makeRegistry((n) => { executions++; return n; }, "ask"), approvalService: new ApprovalService(async () => { if (phase === "channel") throw new Error("channel secret"); return "allowed-once" as const; }) });
    await drive({ session, turn: 1, step: 1, signal: new AbortController().signal, publishStream: () => {}, reportError: () => {} });
    assert.equal(executions, 0);
    const end = session.snapshot().events.at(-1);
    assert.equal(end?.type === "turn/end" && end.data.reason.kind === "error" && end.data.reason.error.code, phase === "channel" ? "UNKNOWN" : "SQLITE_BUSY");
    assert.equal(JSON.stringify(session.snapshot().events).includes("secret"), false);
  }
});

test("审批等待的真实持久前缀在重启恢复时按结果未知结算", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-batch-recovery-"));
  const db = await openTestSqlite(join(dir, "live.sqlite"));
  const store = db.persistence;
  const recoveryDb = await openTestSqlite(join(dir, "recovery.sqlite"));
  const recoveryStore = recoveryDb.persistence;
  const initial = await store.create({ sessionId: "s", createdAt: 1 }); await initial.flush(); await initial.close();
  let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void; const waiting = new Promise<void>((resolve) => { release = resolve; });
  let executions = 0;
  const driver = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => [
    { chunk: { type: "tool_call", index: 0, callId: "1", name: "read", argumentsDelta: '{"n":1}' } },
    { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
  ]) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", toolRegistry: makeRegistry((n) => { executions++; return n; }, "ask"), approvalService: new ApprovalService(async () => { entered(); await waiting; return "allowed-once" as const; }) });
  const manager = new AgentManager(store, driver);
  try {
    const commands = new SessionCommandController(manager);
    await commands.prompt({ sessionId: "s", requestId: "r", content: [{ type: "text", text: "go" }] }); await started;
    const reader = await store.open("s", "read"); assert.ok(reader); const prefix = await reader.read(); await reader.close();
    const recovery = await recoveryStore.create({ sessionId: "s", createdAt: 1 }); await recovery.append(prefix);
    const repaired = await recoverInterruptedSession(recovery);
    assert.equal(repaired.find((e) => e.type === "tool/result")?.data.error?.code, "TOOL_OUTCOME_UNKNOWN");
    assert.equal(executions, 0); await recovery.close();
  } finally { await new SessionCommandController(manager).cancel("s"); release(); await manager.close(); await db.close(); await recoveryDb.close(); await rm(dir, { recursive: true, force: true }); }
});

test("模型可在下一 Step 修正参数，成功结束意向在批次结算后结束本轮", async () => {
  const session = new Session({ sessionId: "repair-arguments", createdAt: 0 });
  let requests = 0; const ran: number[] = [];
  const drive = createModelTurnDriver({ runtime: new LlmRuntime({ mock: createMockAdapter(() => {
    requests++;
    return requests <= 2 ? [
      { chunk: { type: "tool_call", index: 0, callId: "c", name: "read", argumentsDelta: requests === 1 ? "{" : '{"n":7}' } },
      { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
    ] : [{ chunk: { type: "finish", reason: { kind: "stop" } } }];
  }) }), config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "", toolRegistry: makeRegistry((n) => { ran.push(n); return n; }, "allow", true) });
  await drive({ session, turn: 1, step: 1, signal: new AbortController().signal, publishStream: () => {}, reportError: () => {} });
  assert.equal(requests, 2); assert.deepEqual(ran, [7]);
  const results = session.snapshot().events.filter((e) => e.type === "tool/result");
  assert.deepEqual(results.map((e) => e.data.error?.code), ["INVALID_JSON", undefined]);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("并发安全调用重叠派发正文并严格按模型声明顺序落盘", { timeout: 2000 }, async () => {
  const parallelCalls = [1, 2, 3].map((n) => ({ id: `c${n}`, name: "parallel_read", arguments: JSON.stringify({ n }) }));
  const session = preparedSession(parallelCalls);
  const gates = new Map<number, ReturnType<typeof deferred<number>>>([
    [1, deferred<number>()],
    [2, deferred<number>()],
    [3, deferred<number>()],
  ]);
  let inFlight = 0;
  let peakInFlight = 0;
  const allEntered = deferred<void>();
  let enteredCount = 0;

  const registry = new ToolRegistry();
  registry.register(defineLocalTool({
    name: "parallel_read",
    version: "1",
    description: "parallel read",
    input: z.strictObject({ n: z.number() }),
    sideEffect: "read-only",
    isConcurrencySafe: () => true,
    output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }),
    handler: async ({ n }) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      if (++enteredCount === 3) allEntered.resolve();
      try {
        return await gates.get(n)!.promise;
      } finally {
        inFlight--;
      }
    },
  }));

  const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, parallelCalls, new AbortController().signal);
  await allEntered.promise;
  assert.equal(peakInFlight, 3);

  // 乱序完成：先 2、再 3、最后 1；在 1 完成前，日志中不得提前落盘 2 或 3 的结果。
  gates.get(2)!.resolve(20);
  gates.get(3)!.resolve(30);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(session.snapshot().events.filter((e) => e.type === "tool/result"), []);

  gates.get(1)!.resolve(10);
  const outcome = await task;
  assert.deepEqual(outcome, { kind: "completed", concludeTurn: false });
  const results = session.snapshot().events.filter((e) => e.type === "tool/result");
  assert.deepEqual(results.map((e) => e.data.message.source.callId), ["c1", "c2", "c3"]);
  assert.deepEqual(
    results.map((e) => {
      const part = e.data.message.content[0];
      const textPart = part?.type === "tool-result" ? part.content[0] : undefined;
      return typeof textPart === "object" && textPart !== null && "type" in textPart && textPart.type === "text" && "text" in textPart && typeof textPart.text === "string"
        ? textPart.text
        : "";
    }),
    ["10", "20", "30"],
  );
});

test("并发池严格受 maxParallelToolCalls 上限约束并按声明序落盘", async () => {
  const fourCalls = [1, 2, 3, 4].map((n) => ({ id: `p${n}`, name: "parallel_read", arguments: JSON.stringify({ n }) }));
  const session = preparedSession(fourCalls);
  let inFlight = 0;
  let peakInFlight = 0;

  const registry = new ToolRegistry();
  registry.register(defineLocalTool({
    name: "parallel_read",
    version: "1",
    description: "parallel read",
    input: z.strictObject({ n: z.number() }),
    sideEffect: "read-only",
    isConcurrencySafe: () => true,
    output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }),
    handler: async ({ n }) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, n % 2 === 0 ? 10 : 30));
      inFlight--;
      return n;
    },
  }));

  const outcome = await runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, fourCalls, new AbortController().signal, undefined, undefined, 2);
  assert.deepEqual(outcome, { kind: "completed", concludeTurn: false });
  assert.equal(peakInFlight, 2);
  assert.deepEqual(
    session.snapshot().events.filter((e) => e.type === "tool/result").map((e) => e.data.message.source.callId),
    ["p1", "p2", "p3", "p4"],
  );
});

test("独占调用形成屏障：先排空前序并发池并落盘，再单独执行独占调用", { timeout: 2000 }, async () => {
  const mixedCalls = [
    { id: "p1", name: "parallel_read", arguments: '{"n":1}' },
    { id: "p2", name: "parallel_read", arguments: '{"n":2}' },
    { id: "e3", name: "exclusive_op", arguments: '{"n":3}' },
    { id: "p4", name: "parallel_read", arguments: '{"n":4}' },
  ];
  const session = preparedSession(mixedCalls);
  const timeline: string[] = [];
  const p1Gate = deferred<number>();
  const p2Gate = deferred<number>();
  const bothParallelEntered = deferred<void>();
  let parallelEntered = 0;
  let resultsBeforeExclusive: string[] = [];
  let resultsBeforeP4: string[] = [];

  const registry = new ToolRegistry();
  registry.registerMany([
    defineLocalTool({
      name: "parallel_read",
      version: "1",
      description: "parallel",
      input: z.strictObject({ n: z.number() }),
      sideEffect: "read-only",
      isConcurrencySafe: () => true,
      output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }),
      handler: async ({ n }) => {
        timeline.push(`start:p${n}`);
        if (n === 4) {
          resultsBeforeP4 = session.snapshot().events.filter((e) => e.type === "tool/result").map((e) => e.data.message.source.callId);
          return 4;
        }
        if (++parallelEntered === 2) bothParallelEntered.resolve();
        return n === 1 ? p1Gate.promise : p2Gate.promise;
      },
    }),
    defineLocalTool({
      name: "exclusive_op",
      version: "1",
      description: "exclusive",
      input: z.strictObject({ n: z.number() }),
      sideEffect: "read-only",
      output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }),
      handler: ({ n }) => {
        timeline.push(`start:e${n}`);
        resultsBeforeExclusive = session.snapshot().events.filter((e) => e.type === "tool/result").map((e) => e.data.message.source.callId);
        return n;
      },
    }),
  ]);

  const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, mixedCalls, new AbortController().signal);
  await bothParallelEntered.promise;
  assert.deepEqual(timeline, ["start:p1", "start:p2"]);
  p2Gate.resolve(2);
  p1Gate.resolve(1);

  assert.deepEqual(await task, { kind: "completed", concludeTurn: false });
  assert.deepEqual(resultsBeforeExclusive, ["p1", "p2"]);
  assert.deepEqual(resultsBeforeP4, ["p1", "p2", "e3"]);
  assert.deepEqual(timeline, ["start:p1", "start:p2", "start:e3", "start:p4"]);
});

test("fillPool 期间前序调用改变外部状态时，后续调用动态重分类为独占屏障", { timeout: 2000 }, async () => {
  const dynamicCalls = [
    { id: "d1", name: "dynamic_tool", arguments: '{"n":1}' },
    { id: "d2", name: "dynamic_tool", arguments: '{"n":2}' },
    { id: "d3", name: "dynamic_tool", arguments: '{"n":3}' },
  ];
  const session = preparedSession(dynamicCalls);
  let allowD3Parallel = true;
  const d1Gate = deferred<number>();
  const d2Gate = deferred<number>();
  const firstTwoStarted = deferred<void>();
  let startedCount = 0;
  let resultsBeforeD3: string[] = [];

  const registry = new ToolRegistry();
  registry.register(defineLocalTool({
    name: "dynamic_tool",
    version: "1",
    description: "dynamic",
    input: z.strictObject({ n: z.number() }),
    sideEffect: "read-only",
    isConcurrencySafe: ({ n }) => n === 3 ? allowD3Parallel : true,
    output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }),
    handler: async ({ n }) => {
      if (n === 1) {
        if (++startedCount === 2) firstTwoStarted.resolve();
        const res = await d1Gate.promise;
        allowD3Parallel = false;
        return res;
      }
      if (n === 2) {
        if (++startedCount === 2) firstTwoStarted.resolve();
        return d2Gate.promise;
      }
      resultsBeforeD3 = session.snapshot().events.filter((e) => e.type === "tool/result").map((e) => e.data.message.source.callId);
      return n;
    },
  }));

  const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, dynamicCalls, new AbortController().signal, undefined, undefined, 2);
  await firstTwoStarted.promise;
  // d1 先完成并将 d3 的并发安全判定翻转为 false；此时 d2 仍在途，d3 不得并发启动，必须等 d2 排空落盘后才作为独占执行。
  d1Gate.resolve(1);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(resultsBeforeD3, []);
  d2Gate.resolve(2);

  assert.deepEqual(await task, { kind: "completed", concludeTurn: false });
  assert.deepEqual(resultsBeforeD3, ["d1", "d2"]);
});

test("isConcurrencySafe 抛错时不崩溃并安全降级为独占屏障", async () => {
  const declared = [
    { id: "t1", name: "throwing_safe", arguments: '{"n":1}' },
    { id: "t2", name: "throwing_safe", arguments: '{"n":2}' },
  ];
  const session = preparedSession(declared);
  let inFlight = 0;
  let peakInFlight = 0;

  const registry = new ToolRegistry();
  registry.register(defineLocalTool({
    name: "throwing_safe",
    version: "1",
    description: "throws in predicate",
    input: z.strictObject({ n: z.number() }),
    sideEffect: "read-only",
    isConcurrencySafe: () => { throw new Error("predicate failure"); },
    output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }),
    handler: async ({ n }) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      return n;
    },
  }));

  const outcome = await runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, declared, new AbortController().signal);
  assert.deepEqual(outcome, { kind: "completed", concludeTurn: false });
  assert.equal(peakInFlight, 1);
  assert.deepEqual(session.snapshot().events.filter((e) => e.type === "tool/result").map((e) => e.data.message.source.callId), ["t1", "t2"]);
});

test("并发池内单个调用返回普通业务错误不强杀同池其他在途调用", { timeout: 2000 }, async () => {
  for (const errorKind of ["harness-error", "result-is-error"] as const) {
    const declared = [
      { id: "b1", name: "biz_tool", arguments: '{"n":1}' },
      { id: "b2", name: "biz_tool", arguments: '{"n":2}' },
    ];
    const session = preparedSession(declared);
    const b1Gate = deferred<number>();
    const b2Gate = deferred<number>();
    const bothStarted = deferred<void>();
    let started = 0;
    let b1Signal: AbortSignal | undefined;

    const registry = new ToolRegistry();
    registry.register(defineLocalTool({
      name: "biz_tool",
      version: "1",
      description: "biz",
      input: z.strictObject({ n: z.number() }),
      sideEffect: "read-only",
      isConcurrencySafe: () => true,
      output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }),
      handler: async ({ n }, signal) => {
        if (n === 1) b1Signal = signal;
        if (++started === 2) bothStarted.resolve();
        if (n === 2) {
          await b2Gate.promise;
          if (errorKind === "harness-error") throw new HarnessError("业务失败", "BusinessError", "BUSINESS");
          return NaN;
        }
        return b1Gate.promise;
      },
    }));

    const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, declared, new AbortController().signal);
    await bothStarted.promise;
    // b2 先触发普通业务失败，b1 仍在途不得被取消。
    b2Gate.resolve(2);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(b1Signal?.aborted, false);

    b1Gate.resolve(1);
    const outcome = await task;
    assert.deepEqual(outcome, { kind: "completed", concludeTurn: false });
    const results = session.snapshot().events.filter((e) => e.type === "tool/result");
    assert.deepEqual(results.map((e) => e.data.message.source.callId), ["b1", "b2"]);
    assert.deepEqual(results.map((e) => e.data.error?.code), [undefined, errorKind === "harness-error" ? "BUSINESS" : "INVALID_TOOL_OUTPUT"]);
  }
});

test("并发池运行期间触发取消：排空在途调用、停止填充并按声明序补齐 ABORTED_BEFORE_DISPATCH", { timeout: 2000 }, async () => {
  const fourCalls = [1, 2, 3, 4].map((n) => ({ id: `a${n}`, name: "coop_read", arguments: JSON.stringify({ n }) }));
  const session = preparedSession(fourCalls);
  const controller = new AbortController();
  const bothStarted = deferred<void>();
  let started = 0;
  const ran: number[] = [];
  const abortSignals: AbortSignal[] = [];

  const registry = new ToolRegistry();
  registry.register(defineLocalTool({
    name: "coop_read",
    version: "1",
    description: "coop",
    input: z.strictObject({ n: z.number() }),
    sideEffect: "read-only",
    cancellationGuarantee: "cooperative-exit",
    timeoutMs: undefined,
    isConcurrencySafe: () => true,
    output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }),
    handler: async ({ n }, signal) => {
      ran.push(n);
      abortSignals.push(signal);
      if (++started === 2) bothStarted.resolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      // 模拟清理后返回明确结果
      return n * 10;
    },
  }));

  const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, fourCalls, controller.signal, undefined, undefined, 2);
  await bothStarted.promise;
  controller.abort();
  const outcome = await task;
  assert.deepEqual(outcome, { kind: "aborted" });
  assert.deepEqual(ran, [1, 2]);
  assert.equal(abortSignals.every((s) => s.aborted), true);
  const results = session.snapshot().events.filter((e) => e.type === "tool/result");
  assert.deepEqual(results.map((e) => e.data.message.source.callId), ["a1", "a2", "a3", "a4"]);
  assert.deepEqual(results.map((e) => e.data.error?.code), [undefined, undefined, "ABORTED_BEFORE_DISPATCH", "ABORTED_BEFORE_DISPATCH"]);
});

test("并发池 fillPool 在 prepare 期间发生取消时仍保持声明序落盘", { timeout: 2000 }, async () => {
  const twoCalls = [1, 2].map((n) => ({ id: `q${n}`, name: "parallel_read", arguments: JSON.stringify({ n }) }));
  const session = preparedSession(twoCalls);
  const controller = new AbortController();
  const q1Gate = deferred<number>();
  const q2OpEntered = deferred<void>();
  const q2OpRelease = deferred<void>();
  let opCount = 0;
  const ran: number[] = [];

  session.bindCommitter({
    async commit(events) {
      if (events.some((e) => e.type === "tool/operation") && ++opCount === 2) {
        q2OpEntered.resolve();
        await q2OpRelease.promise;
      }
    },
  });

  const registry = new ToolRegistry();
  registry.register(defineLocalTool({
    name: "parallel_read",
    version: "1",
    description: "parallel",
    input: z.strictObject({ n: z.number() }),
    sideEffect: "read-only",
    cancellationGuarantee: "cooperative-exit",
    timeoutMs: undefined,
    isConcurrencySafe: () => true,
    output: defineLocalToolOutput({ schema: z.number(), render: (_args, value) => [{ type: "text", text: String(value) }] }),
    handler: async ({ n }) => {
      ran.push(n);
      return q1Gate.promise;
    },
  }));

  const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, twoCalls, controller.signal, undefined, undefined, 2);
  await q2OpEntered.promise;
  controller.abort();
  q2OpRelease.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
  // q1 尚未完成前，q2 的 ABORTED_BEFORE_DISPATCH 不得抢先落盘。
  assert.deepEqual(session.snapshot().events.filter((e) => e.type === "tool/result"), []);
  q1Gate.resolve(1);

  assert.deepEqual(await task, { kind: "aborted" });
  assert.deepEqual(ran, [1]);
  const results = session.snapshot().events.filter((e) => e.type === "tool/result");
  assert.deepEqual(results.map((e) => e.data.message.source.callId), ["q1", "q2"]);
  assert.deepEqual(results.map((e) => e.data.error?.code), [undefined, "ABORTED_BEFORE_DISPATCH"]);
});

test("阻断级 stop 与存储提交故障均向在途无超时协作工具传播组级取消并等待排空", { timeout: 2000 }, async () => {
  // 场景 1：未知非 HarnessError 异常触发阻断级 stop = "failed"
  {
    const declared = [
      { id: "f1", name: "fail_fast", arguments: "{}" },
      { id: "c2", name: "coop_long", arguments: "{}" },
    ];
    const session = preparedSession(declared);
    const f1Gate = deferred<void>();
    const bothStarted = deferred<void>();
    let started = 0;
    let coopDrained = false;

    const registry = new ToolRegistry();
    registry.registerMany([
      defineLocalTool({
        name: "fail_fast",
        version: "1",
        description: "fails with unknown error",
        input: z.strictObject({}),
        sideEffect: "read-only",
        isConcurrencySafe: () => true,
        output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
        handler: async () => {
          if (++started === 2) bothStarted.resolve();
          await f1Gate.promise;
          throw new Error("unexpected boom");
        },
      }),
      defineLocalTool({
        name: "coop_long",
        version: "1",
        description: "coop without timeout",
        input: z.strictObject({}),
        sideEffect: "read-only",
        cancellationGuarantee: "cooperative-exit",
        timeoutMs: undefined,
        isConcurrencySafe: () => true,
        output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
        handler: async (_args, signal) => {
          if (++started === 2) bothStarted.resolve();
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          coopDrained = true;
          return "drained";
        },
      }),
    ]);

    const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, declared, new AbortController().signal);
    await bothStarted.promise;
    f1Gate.resolve();
    const outcome = await task;
    assert.equal(coopDrained, true);
    assert.deepEqual(outcome, { kind: "failed" });
    assert.deepEqual(
      session.snapshot().events.filter((e) => e.type === "tool/result").map((e) => e.data.message.source.callId),
      ["f1", "c2"],
    );
  }

  // 场景 2：tool/result 存储提交故障触发组级取消并排空在途无超时协作工具后再抛错
  {
    const declared = [
      { id: "s1", name: "ok_fast", arguments: "{}" },
      { id: "c2", name: "coop_long", arguments: "{}" },
    ];
    const session = preparedSession(declared);
    const fault = new Error("sqlite disk full");
    const reported: unknown[] = [];
    session.bindCommitter({
      async commit(events) {
        if (events.some((e) => e.type === "tool/result")) throw fault;
      },
    });
    const s1Gate = deferred<void>();
    const bothStarted = deferred<void>();
    let started = 0;
    let coopDrained = false;

    const registry = new ToolRegistry();
    registry.registerMany([
      defineLocalTool({
        name: "ok_fast",
        version: "1",
        description: "fast",
        input: z.strictObject({}),
        sideEffect: "read-only",
        isConcurrencySafe: () => true,
        output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
        handler: async () => {
          if (++started === 2) bothStarted.resolve();
          await s1Gate.promise;
          return "ok";
        },
      }),
      defineLocalTool({
        name: "coop_long",
        version: "1",
        description: "coop without timeout",
        input: z.strictObject({}),
        sideEffect: "read-only",
        cancellationGuarantee: "cooperative-exit",
        timeoutMs: undefined,
        isConcurrencySafe: () => true,
        output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
        handler: async (_args, signal) => {
          if (++started === 2) bothStarted.resolve();
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          coopDrained = true;
          return "drained";
        },
      }),
    ]);

    const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, declared, new AbortController().signal, (err) => reported.push(err));
    await bothStarted.promise;
    s1Gate.resolve();
    await assert.rejects(task, (err) => err === fault);
    assert.equal(coopDrained, true);
    assert.deepEqual(reported, [fault]);
  }
});

test("非法 maxParallelToolCalls 立即抛出 RangeError", async () => {
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const session = preparedSession([]);
    await assert.rejects(
      runToolBatch(session, new ToolRegistry(), new ApprovalService(null), { turn: 1, step: 1 }, [], new AbortController().signal, undefined, undefined, invalid),
      RangeError,
    );
  }
});

test("乱序阻断故障后立即进入 draining，不再向并发池填充后续调用", { timeout: 2000 }, async () => {
  const declared = [
    { id: "c0", name: "slow_coop", arguments: "{}" },
    { id: "c1", name: "fail_fast", arguments: "{}" },
    { id: "c2", name: "should_not_run", arguments: "{}" },
  ];
  const session = preparedSession(declared);
  const c0Started = deferred<void>();
  const c1Gate = deferred<void>();
  const c1Started = deferred<void>();
  let c2Ran = false;

  const registry = new ToolRegistry();
  registry.registerMany([
    defineLocalTool({
      name: "slow_coop",
      version: "1",
      description: "slow coop",
      input: z.strictObject({}),
      sideEffect: "read-only",
      cancellationGuarantee: "cooperative-exit",
      timeoutMs: undefined,
      isConcurrencySafe: () => true,
      output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
      handler: async (_args, signal) => {
        c0Started.resolve();
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return "c0-drained";
      },
    }),
    defineLocalTool({
      name: "fail_fast",
      version: "1",
      description: "fails",
      input: z.strictObject({}),
      sideEffect: "read-only",
      isConcurrencySafe: () => true,
      output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
      handler: async () => {
        c1Started.resolve();
        await c1Gate.promise;
        throw new Error("unexpected boom");
      },
    }),
    defineLocalTool({
      name: "should_not_run",
      version: "1",
      description: "must not run",
      input: z.strictObject({}),
      sideEffect: "read-only",
      isConcurrencySafe: () => true,
      output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
      handler: () => {
        c2Ran = true;
        return "unexpected";
      },
    }),
  ]);

  const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, declared, new AbortController().signal, undefined, undefined, 2);
  await Promise.all([c0Started.promise, c1Started.promise]);
  c1Gate.resolve();

  const outcome = await task;
  assert.equal(c2Ran, false);
  assert.deepEqual(outcome, { kind: "failed" });
  const results = session.snapshot().events.filter((e) => e.type === "tool/result");
  assert.deepEqual(results.map((e) => e.data.message.source.callId), ["c0", "c1", "c2"]);
  assert.equal(results[2]?.data.error?.code, "TOOL_NOT_STARTED");
});

test("内部组级连带取消（cancellationGuarantee=none）不覆写后续槽位的真实阻断原因", { timeout: 2000 }, async () => {
  const declared = [
    { id: "c0", name: "non_coop", arguments: "{}" },
    { id: "c1", name: "fail_fast", arguments: "{}" },
    { id: "c2", name: "trailing", arguments: "{}" },
  ];
  const session = preparedSession(declared);
  const c0Gate = deferred<string>();
  const c0Started = deferred<void>();
  const c1Gate = deferred<void>();
  const c1Started = deferred<void>();
  let c2Ran = false;

  const registry = new ToolRegistry();
  registry.registerMany([
    defineLocalTool({
      name: "non_coop",
      version: "1",
      description: "non-cooperative",
      input: z.strictObject({}),
      sideEffect: "read-only",
      cancellationGuarantee: "none",
      isConcurrencySafe: () => true,
      output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
      handler: () => {
        c0Started.resolve();
        return c0Gate.promise;
      },
    }),
    defineLocalTool({
      name: "fail_fast",
      version: "1",
      description: "fails",
      input: z.strictObject({}),
      sideEffect: "read-only",
      isConcurrencySafe: () => true,
      output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
      handler: async () => {
        c1Started.resolve();
        await c1Gate.promise;
        throw new Error("unexpected boom");
      },
    }),
    defineLocalTool({
      name: "trailing",
      version: "1",
      description: "trailing",
      input: z.strictObject({}),
      sideEffect: "read-only",
      isConcurrencySafe: () => true,
      output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
      handler: () => {
        c2Ran = true;
        return "unexpected";
      },
    }),
  ]);

  const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, declared, new AbortController().signal, undefined, undefined, 2);
  await Promise.all([c0Started.promise, c1Started.promise]);
  c1Gate.resolve();

  const outcome = await task;
  c0Gate.resolve("late");
  assert.equal(c2Ran, false);
  assert.deepEqual(outcome, { kind: "failed" });
  const results = session.snapshot().events.filter((e) => e.type === "tool/result");
  assert.deepEqual(results.map((e) => e.data.message.source.callId), ["c0", "c1", "c2"]);
  assert.equal(results[0]?.data.error?.code, "ABORTED");
  assert.equal(results[2]?.data.error?.code, "TOOL_NOT_STARTED");
});

test("fillPool 等待 prepare 提交期间前序在途调用触发阻断级故障时，不派发新调用并按序记为 TOOL_NOT_STARTED", { timeout: 2000 }, async () => {
  const declared = [
    { id: "c0", name: "fail_fast", arguments: "{}" },
    { id: "c1", name: "should_not_run", arguments: "{}" },
  ];
  const session = preparedSession(declared);
  const c0Gate = deferred<void>();
  const c1OpEntered = deferred<void>();
  const c1OpRelease = deferred<void>();
  let opCount = 0;
  let c1Ran = false;

  session.bindCommitter({
    async commit(events) {
      if (events.some((e) => e.type === "tool/operation") && ++opCount === 2) {
        c1OpEntered.resolve();
        await c1OpRelease.promise;
      }
    },
  });

  const registry = new ToolRegistry();
  registry.registerMany([
    defineLocalTool({
      name: "fail_fast",
      version: "1",
      description: "fails",
      input: z.strictObject({}),
      sideEffect: "read-only",
      isConcurrencySafe: () => true,
      output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
      handler: async () => {
        await c0Gate.promise;
        throw new Error("unexpected boom");
      },
    }),
    defineLocalTool({
      name: "should_not_run",
      version: "1",
      description: "must not run",
      input: z.strictObject({}),
      sideEffect: "read-only",
      isConcurrencySafe: () => true,
      output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
      handler: () => {
        c1Ran = true;
        return "unexpected";
      },
    }),
  ]);

  const task = runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, declared, new AbortController().signal, undefined, undefined, 2);
  await c1OpEntered.promise;
  // c1 正卡在 tool/operation 提交期间，c0 触发阻断级故障进入 draining。
  c0Gate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
  c1OpRelease.resolve();

  const outcome = await task;
  assert.equal(c1Ran, false);
  assert.deepEqual(outcome, { kind: "failed" });
  const results = session.snapshot().events.filter((e) => e.type === "tool/result");
  assert.deepEqual(results.map((e) => e.data.message.source.callId), ["c0", "c1"]);
  assert.equal(results[1]?.data.error?.code, "TOOL_NOT_STARTED");
});

test("并发池内乱序只读超时耗尽预算时提前排空停止填充，且 concludeTurn 正确传播不跳过同批剩余调用", { timeout: 2000 }, async () => {
  // 子场景 1：乱序只读超时耗尽预算
  {
    const declared = [
      { id: "c0", name: "slow_coop", arguments: "{}" },
      { id: "c1", name: "fast_timeout", arguments: "{}" },
      { id: "c2", name: "trailing", arguments: "{}" },
    ];
    const session = preparedSession(declared);
    let c2Ran = false;
    let c0Drained = false;

    const registry = new ToolRegistry();
    registry.registerMany([
      defineLocalTool({
        name: "slow_coop",
        version: "1",
        description: "slow coop",
        input: z.strictObject({}),
        sideEffect: "read-only",
        cancellationGuarantee: "cooperative-exit",
        timeoutMs: undefined,
        isConcurrencySafe: () => true,
        output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
        handler: async (_args, signal) => {
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          c0Drained = true;
          return "drained";
        },
      }),
      defineLocalTool({
        name: "fast_timeout",
        version: "1",
        description: "times out quickly",
        input: z.strictObject({}),
        sideEffect: "read-only",
        timeoutMs: 20,
        isConcurrencySafe: () => true,
        output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
        handler: () => new Promise<string>(() => {}),
      }),
      defineLocalTool({
        name: "trailing",
        version: "1",
        description: "trailing",
        input: z.strictObject({}),
        sideEffect: "read-only",
        isConcurrencySafe: () => true,
        output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
        handler: () => {
          c2Ran = true;
          return "unexpected";
        },
      }),
    ]);

    const outcome = await runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, declared, new AbortController().signal, undefined, { count: 0, max: 1 }, 2);
    assert.equal(c0Drained, true);
    assert.equal(c2Ran, false);
    assert.deepEqual(outcome, { kind: "read-only-timeout-budget" });
    const results = session.snapshot().events.filter((e) => e.type === "tool/result");
    assert.deepEqual(results.map((e) => e.data.message.source.callId), ["c0", "c1", "c2"]);
    assert.equal(results[1]?.data.error?.code, "TOOL_TIMEOUT");
    assert.equal(results[2]?.data.error?.code, "TOOL_NOT_STARTED");
  }

  // 子场景 2：并发池中 concludeTurn: true 正确传播且不跳过同批剩余调用
  {
    const declared = [
      { id: "k0", name: "concluding", arguments: "{}" },
      { id: "k1", name: "normal", arguments: "{}" },
      { id: "k2", name: "normal", arguments: "{}" },
    ];
    const session = preparedSession(declared);
    const ran: string[] = [];

    const registry = new ToolRegistry();
    registry.registerMany([
      defineLocalTool({
        name: "concluding",
        version: "1",
        description: "concludes turn",
        input: z.strictObject({}),
        sideEffect: "read-only",
        concludeTurn: true,
        isConcurrencySafe: () => true,
        output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
        handler: () => { ran.push("k0"); return "done"; },
      }),
      defineLocalTool({
        name: "normal",
        version: "1",
        description: "normal",
        input: z.strictObject({}),
        sideEffect: "read-only",
        isConcurrencySafe: () => true,
        output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
        handler: () => { ran.push("normal"); return "ok"; },
      }),
    ]);

    const outcome = await runToolBatch(session, registry, new ApprovalService(null), { turn: 1, step: 1 }, declared, new AbortController().signal, undefined, undefined, 2);
    assert.deepEqual(outcome, { kind: "completed", concludeTurn: true });
    assert.equal(ran.length, 3);
    assert.deepEqual(session.snapshot().events.filter((e) => e.type === "tool/result").map((e) => e.data.message.source.callId), ["k0", "k1", "k2"]);
  }
});
