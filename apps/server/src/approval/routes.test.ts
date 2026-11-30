import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventSessionApp } from "../app.ts";
import { openTestSqlite } from "../test-support/sqlite.ts";
import { ApprovalService } from "./service.ts";
import { appendToolResult } from "../tools/result-event.ts";

test("真实 HTTP 审批答复、等待期间入队、重发与重启后的已保存决定", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "approval-http-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let report!: (id: string) => void;
  const requested = new Promise<string>((resolve) => { report = resolve; });
  const approvals = new ApprovalService((asked) => { report(asked.data.id); return new Promise(() => {}); });
  const path = join(dir, "events.sqlite");
  const app = await createEventSessionApp(path, false, async ({ session, turn, step, signal }) => {
    if (turn > 1) {
      await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
      return;
    }
    await session.commit({ type: "step/start", data: { turn, step } });
    await session.commit({ type: "assistant/message", surfaceOp: "append", data: { turn, step, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true, message: { id: "a", role: "assistant", source: { provider: "p", model: "m" }, content: [{ type: "tool-call", id: "c", name: "t", arguments: "{}" }] } } });
    await session.commit({ type: "tool/call", data: { turn, step, callId: "c", name: "t", arguments: "{}" } });
    const operation = await session.commit({ type: "tool/operation", data: { turn, step, callId: "c", operationId: "o", toolName: "t", toolVersion: "1", validatedArgs: {} } });
    await approvals.request(session, operation, "r", signal);
    await appendToolResult(session, { turn, step, callId: "c", messageId: "result" }, { isError: true, error: { message: "测试" }, content: [{ type: "text", text: "测试" }] });
    await session.commit({ type: "step/end", data: { turn, step } });
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  }, { approvalService: approvals });
  let sessionId = "";
  let id = "";
  try {
    sessionId = (await app.inject({ method: "POST", url: "/api/sessions" })).json().sessionId;
    const url = `/api/sessions/${sessionId}`;
    const prompt = (requestId: string) => app.inject({ method: "POST", url: `${url}/messages`, payload: { requestId, content: [{ type: "text", text: "hello" }] } });
    assert.equal((await prompt("one")).statusCode, 202);
    id = await requested;
    assert.equal((await prompt("two")).statusCode, 202);
    const history = (await app.inject({ method: "GET", url })).json();
    assert.equal(history.records.some((record: { event: { type: string; data: { requestId?: string } } }) => record.event.type === "user/message" && record.event.data.requestId === "two"), false);
    const decision = (outcome: string) => app.inject({ method: "POST", url: `${url}/approvals/${id}/decision`, payload: { outcome } });
    assert.deepEqual((await decision("allowed-once")).json(), { id, outcome: "allowed-once" });
    assert.equal((await decision("allowed-once")).statusCode, 200);
    const conflict = await decision("rejected");
    assert.equal(conflict.statusCode, 409);
    assert.deepEqual(conflict.json(), { id, outcome: "allowed-once" });
    assert.equal((await app.inject({ method: "POST", url: `${url}/approvals/missing/decision`, payload: { outcome: "rejected" } })).statusCode, 404);
  } finally { await app.close(); }
  const reopened = await createEventSessionApp(path);
  try {
    const repeat = await reopened.inject({ method: "POST", url: `/api/sessions/${sessionId}/approvals/${id}/decision`, payload: { outcome: "allowed-once" } });
    assert.equal(repeat.statusCode, 200);
    assert.deepEqual(repeat.json(), { id, outcome: "allowed-once" });
  } finally { await reopened.close(); }
});

test("恢复仅保留 asked 时拒绝迟到答复且不重启审批", async (t) => {
  const { Session } = await import("@mharness/session/server");
  const dir = await mkdtemp(join(tmpdir(), "approval-recovery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "events.sqlite");
  const sqlite = await openTestSqlite(path);
  const persistence = sqlite.persistence;
  const session = new Session({ sessionId: "old", createdAt: 0 });
  const handle = await persistence.create(session.header);
  await handle.flush();
  handle.bind(session);
  await session.commit({ type: "turn/start", data: { turn: 1 } });
  await session.commit({ type: "step/start", data: { turn: 1, step: 1 } });
  await session.commit({ type: "assistant/message", surfaceOp: "append", data: { turn: 1, step: 1, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true, message: { id: "a", role: "assistant", source: { provider: "p", model: "m" }, content: [{ type: "tool-call", id: "c", name: "t", arguments: "{}" }] } } });
  await session.commit({ type: "tool/call", data: { turn: 1, step: 1, callId: "c", name: "t", arguments: "{}" } });
  await session.commit({ type: "tool/operation", data: { turn: 1, step: 1, callId: "c", operationId: "o", toolName: "t", toolVersion: "1", validatedArgs: {} } });
  await session.commit({ type: "approval/asked", data: { id: "old-approval", operationId: "o", toolName: "t", callId: "c", reason: "r" } });
  await handle.close();
  await sqlite.close();
  const app = await createEventSessionApp(path);
  const controller = new AbortController();
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const result = await app.inject({ method: "POST", url: "/api/sessions/old/approvals/old-approval/decision", payload: { outcome: "allowed-once" } });
    assert.equal(result.statusCode, 409);
    assert.deepEqual(result.json(), { code: "approval_not_active" });
    // 启动不写库，GET /:sessionId 保持物理已提交前缀
    const history = (await app.inject({ method: "GET", url: "/api/sessions/old" })).json();
    assert.equal(history.records.filter((r: { event: { type: string } }) => r.event.type === "approval/decided").length, 0);
    assert.equal(history.records.filter((r: { event: { type: string } }) => r.event.type === "tool/result").length, 0);
    // 冷 follow 返回确定性闭合视图，消除失活审批且仍不写库
    const response = await fetch(`${origin}/api/sessions/old/follow`, { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += chunk.value;
    }
    const firstFrame = JSON.parse(buffer.slice(0, buffer.indexOf("\n\n")).slice(6)) as {
      type: string;
      records: { event: { type: string } }[];
    };
    assert.equal(firstFrame.type, "snapshot");
    assert.equal(firstFrame.records.filter((r) => r.event.type === "approval/decided").length, 0);
    assert.equal(firstFrame.records.filter((r) => r.event.type === "tool/result").length, 1);
    assert.equal(firstFrame.records.at(-1)?.event.type, "turn/end");
    await reader.cancel();
  } finally { controller.abort(); await app.close(); }
});

test("无渠道结局可由批次保存配对错误且正文不执行", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "approval-unavailable-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const approvals = new ApprovalService(null);
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  let bodies = 0;
  const app = await createEventSessionApp(join(dir, "events.sqlite"), false, async ({ session, turn, step, signal }) => {
    await session.commit({ type: "step/start", data: { turn, step } });
    await session.commit({ type: "assistant/message", surfaceOp: "append", data: { turn, step, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true, message: { id: "a", role: "assistant", source: { provider: "p", model: "m" }, content: [{ type: "tool-call", id: "c", name: "t", arguments: "{}" }] } } });
    await session.commit({ type: "tool/call", data: { turn, step, callId: "c", name: "t", arguments: "{}" } });
    const operation = await session.commit({ type: "tool/operation", data: { turn, step, callId: "c", operationId: "o", toolName: "t", toolVersion: "1", validatedArgs: {} } });
    const outcome = await approvals.request(session, operation, "r", signal);
    if (outcome === "allowed-once") bodies++;
    else await appendToolResult(session, { turn, step, callId: "c", messageId: "result" }, { isError: true, error: { message: "审批不可用", info: { name: "ApprovalError", code: "APPROVAL_UNAVAILABLE" } }, content: [{ type: "text", text: "审批不可用" }] });
    await session.commit({ type: "step/end", data: { turn, step } });
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
    finish();
  }, { approvalService: approvals });
  try {
    const sessionId: string = (await app.inject({ method: "POST", url: "/api/sessions" })).json().sessionId;
    await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/messages`, payload: { requestId: "one", content: [{ type: "text", text: "hello" }] } });
    await finished;
    const history = (await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` })).json();
    const records: { event: { type: string; data: { outcome?: string; operationId?: string; error?: { code: string } } } }[] = history.records;
    assert.equal(records.find((r) => r.event.type === "approval/decided")?.event.data.outcome, "unavailable");
    const result = records.find((r) => r.event.type === "tool/result");
    assert.equal(result?.event.data.operationId, "o");
    assert.equal(result?.event.data.error?.code, "APPROVAL_UNAVAILABLE");
    assert.equal(bodies, 0);
  } finally { await app.close(); }
});

test("follow 与持久历史交付相同的原始操作和审批事件", async (t) => {
  const { Session } = await import("@mharness/session/server");
  const { ReActAgent } = await import("../agent/react-agent.ts");
  const { followSession } = await import("../session/follow.ts");
  const dir = await mkdtemp(join(tmpdir(), "approval-follow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sqlite = await openTestSqlite(join(dir, "events.sqlite"));
  const persistence = sqlite.persistence;
  const session = new Session({ sessionId: "s", createdAt: 0 });
  const handle = await persistence.create(session.header);
  await handle.flush();
  handle.bind(session);
  const agent = new ReActAgent(session, async () => {}, handle);
  const abort = new AbortController();
  const follow = followSession({ get: () => agent, onLoaded: () => () => {} }, async () => undefined, "s", abort.signal);
  try {
    await follow.next();
    await session.commit({ type: "assistant/message", surfaceOp: "append", data: { turn: 1, step: 1, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true, message: { id: "a", role: "assistant", source: { provider: "p", model: "m" }, content: [{ type: "tool-call", id: "c", name: "t", arguments: "{}" }] } } });
    await session.commit({ type: "tool/call", data: { turn: 1, step: 1, callId: "c", name: "t", arguments: "{}" } });
    const operation = await session.commit({ type: "tool/operation", data: { turn: 1, step: 1, callId: "c", operationId: "o", toolName: "t", toolVersion: "v1", validatedArgs: { x: 1 } } });
    await new ApprovalService(null).request(session, operation, "r", abort.signal);
    const live = [];
    for (let i = 0; i < session.seq; i++) {
      const frame = await follow.next();
      live.push(JSON.parse((frame.value ?? "").slice(6)).event);
    }
    assert.deepEqual(live, await handle.read());
    assert.deepEqual(live.filter((e: { type: string }) => ["tool/operation", "approval/asked", "approval/decided"].includes(e.type)).map((e: { type: string }) => e.type), ["tool/operation", "approval/asked", "approval/decided"]);
  } finally {
    abort.abort();
    await follow.return(undefined);
    await agent.stop();
    await handle.close();
    await sqlite.close();
  }
});

test("已提交决定的 HTTP 重发不排空失败的在线尾部", async (t) => {
  const { Session } = await import("@mharness/session/server");
  const { ReActAgent } = await import("../agent/react-agent.ts");
  const { registerApprovalRoutes } = await import("./routes.ts");
  const { default: Fastify } = await import("fastify");
  const dir = await mkdtemp(join(tmpdir(), "approval-prefix-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sqlite = await openTestSqlite(join(dir, "events.sqlite"));
  const persistence = sqlite.persistence;
  const session = new Session({ sessionId: "s", createdAt: 0 });
  const handle = await persistence.create(session.header);
  await handle.flush();
  let fail = false;
  let failedCommits = 0;
  session.bindCommitter({
    async commit(events) {
      if (fail) { failedCommits++; throw new Error("tail"); }
      await handle.append(events);
    },
  });
  await session.commit({ type: "assistant/message", surfaceOp: "append", data: { turn: 1, step: 1, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true, message: { id: "a", role: "assistant", source: { provider: "p", model: "m" }, content: [{ type: "tool-call", id: "c", name: "t", arguments: "{}" }] } } });
  await session.commit({ type: "tool/call", data: { turn: 1, step: 1, callId: "c", name: "t", arguments: "{}" } });
  const operation = await session.commit({ type: "tool/operation", data: { turn: 1, step: 1, callId: "c", operationId: "o", toolName: "t", toolVersion: "1", validatedArgs: {} } });
  const service = new ApprovalService(() => Promise.resolve("allowed-once"));
  await service.request(session, operation, "r", new AbortController().signal);
  const asked = session.snapshot().events.find((e) => e.type === "approval/asked");
  assert.ok(asked && asked.type === "approval/asked");
  fail = true;
  const app = Fastify();
  const agent = new ReActAgent(session, async () => {}, handle);
  let current = agent;
  registerApprovalRoutes(app, "/api/sessions", persistence, { get: () => current }, service);
  try {
    const url = `/api/sessions/s/approvals/${asked.data.id}/decision`;
    for (const [outcome, status] of [["allowed-once", 200], ["rejected", 409]] as const) {
      const response = await app.inject({ method: "POST", url, payload: { outcome } });
      assert.equal(response.statusCode, status);
      assert.deepEqual(response.json(), { id: asked.data.id, outcome: "allowed-once" });
    }
    assert.equal(failedCommits, 0);
    const restored = new Session(session.header, { seed: { kind: "restore", events: await handle.read(), inheritedEventCount: 0 } });
    restored.bindCommitter({ async commit() { throw new Error("tail"); } });
    current = new ReActAgent(restored, async () => {}, handle);
    const reopened = await app.inject({ method: "POST", url, payload: { outcome: "allowed-once" } });
    assert.equal(reopened.statusCode, 200);
    assert.deepEqual(reopened.json(), { id: asked.data.id, outcome: "allowed-once" });
    await current.stop();
  } finally { await app.close(); await agent.stop(); await handle.close(); await sqlite.close(); }
});

test("HTTP 不能把仅内存接受的决定当成已提交", async (t) => {
  const { Session } = await import("@mharness/session/server");
  const { ReActAgent } = await import("../agent/react-agent.ts");
  const { registerApprovalRoutes } = await import("./routes.ts");
  const { default: Fastify } = await import("fastify");
  const dir = await mkdtemp(join(tmpdir(), "approval-uncommitted-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sqlite = await openTestSqlite(join(dir, "events.sqlite"));
  const persistence = sqlite.persistence;
  const session = new Session({ sessionId: "s", createdAt: 0 });
  const handle = await persistence.create(session.header);
  await handle.flush();
  let fail = false;
  session.bindCommitter({
    async commit(events) {
      if (fail) throw new Error("disk");
      await handle.append(events);
    },
  });
  await session.commit({ type: "assistant/message", surfaceOp: "append", data: { turn: 1, step: 1, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true, message: { id: "a", role: "assistant", source: { provider: "p", model: "m" }, content: [{ type: "tool-call", id: "c", name: "t", arguments: "{}" }] } } });
  await session.commit({ type: "tool/call", data: { turn: 1, step: 1, callId: "c", name: "t", arguments: "{}" } });
  const operation = await session.commit({ type: "tool/operation", data: { turn: 1, step: 1, callId: "c", operationId: "o", toolName: "t", toolVersion: "1", validatedArgs: {} } });
  let ready!: () => void;
  const requested = new Promise<void>((resolve) => { ready = resolve; });
  const service = new ApprovalService(() => { ready(); return new Promise(() => {}); });
  const waiting = service.request(session, operation, "r", new AbortController().signal);
  await requested;
  const asked = session.snapshot().events.find((e) => e.type === "approval/asked");
  assert.ok(asked && asked.type === "approval/asked");
  fail = true;
  const app = Fastify();
  const agent = new ReActAgent(session, async () => {}, handle);
  registerApprovalRoutes(app, "/api/sessions", persistence, { get: () => agent }, service);
  try {
    const url = `/api/sessions/s/approvals/${asked.data.id}/decision`;
    const first = await app.inject({ method: "POST", url, payload: { outcome: "allowed-once" } });
    assert.equal(first.statusCode, 500);
    await assert.rejects(waiting);
    // Commit-Before-Publish 下决定提交失败后内存无 decided 且 pending 已清理，再次答复返回 409 approval_not_active
    assert.equal((await app.inject({ method: "POST", url, payload: { outcome: "allowed-once" } })).statusCode, 409);
    assert.equal((await handle.read()).some((e) => e.type === "approval/decided"), false);
    assert.equal(session.snapshot().events.some((e) => e.type === "approval/decided"), false);
  } finally { await app.close(); await agent.stop(); await handle.close(); await sqlite.close(); }
});

test("持久读取截点与在线决定竞争时重新核验已提交决定", async (t) => {
  const { Session } = await import("@mharness/session/server");
  const { ReActAgent } = await import("../agent/react-agent.ts");
  const { registerApprovalRoutes } = await import("./routes.ts");
  const { default: Fastify } = await import("fastify");
  for (const [outcome, expected] of [["allowed-once", 200], ["rejected", 409]] as const) {
    const dir = await mkdtemp(join(tmpdir(), "approval-race-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const sqlite = await openTestSqlite(join(dir, "events.sqlite"));
    const persistence = sqlite.persistence;
    const session = new Session({ sessionId: "s", createdAt: 0 });
    const handle = await persistence.create(session.header);
    await handle.flush();
    let fail = false;
    session.bindCommitter({
      async commit(events) {
        if (fail) throw new Error("tail");
        await handle.append(events);
      },
    });
    await session.commit({ type: "assistant/message", surfaceOp: "append", data: { turn: 1, step: 1, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true, message: { id: "a", role: "assistant", source: { provider: "p", model: "m" }, content: [{ type: "tool-call", id: "c", name: "t", arguments: "{}" }] } } });
    await session.commit({ type: "tool/call", data: { turn: 1, step: 1, callId: "c", name: "t", arguments: "{}" } });
    const operation = await session.commit({ type: "tool/operation", data: { turn: 1, step: 1, callId: "c", operationId: "o", toolName: "t", toolVersion: "1", validatedArgs: {} } });
    let reply!: (value: "allowed-once") => void;
    let requested!: () => void;
    const channelStarted = new Promise<void>((resolve) => { requested = resolve; });
    const service = new ApprovalService(() => { requested(); return new Promise((resolve) => { reply = resolve; }); });
    const waiting = service.request(session, operation, "r", new AbortController().signal);
    await channelStarted;
    const asked = session.snapshot().events.find((e) => e.type === "approval/asked");
    assert.ok(asked && asked.type === "approval/asked");
    let captured!: () => void;
    let release!: () => void;
    const readCaptured = new Promise<void>((resolve) => { captured = resolve; });
    const readReleased = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    const reader: Pick<typeof persistence, "open"> = { open: async (id, access) => {
      const readHandle = await persistence.open(id, access);
      if (!readHandle) return undefined;
      return new Proxy(readHandle, { get(target, property) {
        if (property === "read") return async () => {
          const events = await target.read();
          if (first) { first = false; captured(); await readReleased; }
          return events;
        };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    } };
    const app = Fastify();
    const agent = new ReActAgent(session, async () => {}, handle);
    registerApprovalRoutes(app, "/api/sessions", reader, { get: () => agent }, service);
    try {
      const pending = app.inject({ method: "POST", url: `/api/sessions/s/approvals/${asked.data.id}/decision`, payload: { outcome } });
      await readCaptured;
      reply("allowed-once");
      assert.equal(await waiting, "allowed-once");
      await session.commit({ type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
      fail = true;
      release();
      const response = await pending;
      assert.equal(response.statusCode, expected);
      assert.deepEqual(response.json(), { id: asked.data.id, outcome: "allowed-once" });
    } finally { release(); await app.close(); await agent.stop(); await handle.close(); await sqlite.close(); }
  }
});
