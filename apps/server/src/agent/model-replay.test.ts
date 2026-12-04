import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SessionCommandController } from "../commands.ts";
import { Session } from "@mharness/session/server";
import { openTestSqlite } from "../test-support/sqlite.ts";
import { createMockAdapter } from "../model/providers/mock.ts";
import { LlmError, type ModelRequest } from "../model/adapter.ts";
import { LlmRuntime } from "../model/runtime.ts";
import { expandAssistantStream } from "./assistant-stream.ts";
import { AgentManager } from "./manager.ts";
import { createModelTurnDriver } from "./model-turn.ts";
import { rebuildRequestContext } from "./request-context.ts";

test("同一 SQLite 会话混存旧分片和统一内容块，重开后按正式消息重建模型历史", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mixed-stream-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "sessions.sqlite");
  const legacyStream = [
    { chunks: [{ time: 1, chunk: { type: "text", delta: "先" } }, { time: 3, chunk: { type: "text", delta: "查询" } }] },
    { time: 5, chunk: { type: "tool_call", index: 0, callId: "legacy-call", name: "lookup", argumentsDelta: '{"n":1}' } },
    { time: 8, chunk: { type: "finish", reason: { kind: "tool_calls" } } },
  ] as const;
  const route = { provider: "mock", model: "m" };
  const session = new Session({ sessionId: "mixed", createdAt: 1 });
  session.append({ type: "turn/start", data: { turn: 1 } });
  session.append({ type: "user/message", surfaceOp: "append", data: {
    turn: 1, requestId: "old", id: "old-user", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "旧问题" }],
  } });
  session.append({ type: "step/start", data: { turn: 1, step: 1 } });
  session.append({ type: "assistant/message", surfaceOp: "append", data: {
    turn: 1, step: 1, stream: legacyStream, finishReason: { kind: "tool_calls" }, includeInModelContext: true,
    message: { id: "old-assistant", role: "assistant", source: route, content: [
      { type: "text", text: "先查询" }, { type: "tool-call", id: "legacy-call", name: "lookup", arguments: '{"n":1}' },
    ] },
  } });
  const call = session.append({ type: "tool/call", data: { turn: 1, step: 1, callId: "legacy-call", name: "lookup", arguments: '{"n":1}' } });
  session.append({ type: "tool/result", surfaceOp: "append", sourceEventSeqs: [call.seq], data: {
    turn: 1, step: 1, message: {
      id: "old-result", role: "user", source: { kind: "tool", callId: "legacy-call" },
      content: [{ type: "tool-result", toolCallId: "legacy-call", isError: false, content: [{ type: "text", text: "查询结果" }] }],
    },
  } });
  session.append({ type: "step/end", data: { turn: 1, step: 1 } });
  session.append({ type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
  const runtime = new LlmRuntime({ mock: createMockAdapter(() => [
    { chunk: { type: "text", delta: "新" } },
    { chunk: { type: "text", delta: "回答" } },
    { chunk: { type: "finish", reason: { kind: "stop" } } },
  ]) });
  const drive = createModelTurnDriver({ runtime, config: () => route, systemPrompt: () => "" });
  const db = await openTestSqlite(path);
  const store = db.persistence;
  let expectedEvents: ReturnType<Session["snapshot"]>["events"];
  const manager = new AgentManager(store, drive);
  try {
    const writer = await store.create(session.header);
    await writer.append(session.snapshot().events);
    await writer.close();
    await new SessionCommandController(manager).prompt({
      sessionId: session.header.sessionId, requestId: "new", content: [{ type: "text", text: "新问题" }],
    });
    const agent = manager.get(session.header.sessionId);
    assert.ok(agent);
    await agent.waitForIdle();
    expectedEvents = agent.session.snapshot().events;
  } finally {
    try { await manager.close(); } finally { await db.close(); }
  }

  const reopenedDb = await openTestSqlite(path, { readOnly: true });
  const reopened = reopenedDb.persistence;
  try {
    const reader = await reopened.open(session.header.sessionId, "read");
    assert.ok(reader);
    const events = await reader.read();
    assert.deepEqual(events, expectedEvents);
    const settlements = events.filter((event) => event.type === "assistant/message");
    assert.equal(settlements.length, 2);
    assert.deepEqual(settlements[0]?.data.stream, legacyStream);
    assert.ok(settlements[1]);
    assert.ok(settlements[1].data.stream.some((entry) => entry !== null && typeof entry === "object" && "type" in entry && entry.type === "text-chunks"));
    assert.deepEqual(expandAssistantStream(settlements[1].data.stream).map(({ chunk }) => chunk), [
      { type: "block-start", index: 0, blockType: "text" },
      { type: "text-delta", index: 0, text: "新" },
      { type: "text-delta", index: 0, text: "回答" },
      { type: "block-end", index: 0, block: { type: "text", text: "新回答" } },
      { type: "finish", reason: { kind: "stop" } },
    ]);
    const restored = new Session(reader.header, { seed: { kind: "restore", events, inheritedEventCount: 0 } });
    assert.deepEqual(rebuildRequestContext(restored).input.messages, [
      { role: "user", text: "旧问题" },
      { role: "assistant", text: "先查询", toolCalls: [{ callId: "legacy-call", name: "lookup", arguments: '{"n":1}' }] },
      { role: "tool", callId: "legacy-call", text: JSON.stringify([{ type: "text", text: "查询结果" }]) },
      { role: "user", text: "新问题" },
      { role: "assistant", text: "新回答" },
    ]);
    await reader.close();
  } finally { await reopenedDb.close(); }
});

test("SQLite 重开后按每个结算前缀重建真实请求", async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-replay-"));
  const path = join(dir, "sessions.sqlite");
  const requests: ModelRequest[] = [];
  const messageArrays: ModelRequest["messages"][] = [];
  const adapter = {
    ...createMockAdapter((request) => {
      requests.push(structuredClone(request));
      messageArrays.push(request.messages);
      return [
        { chunk: { type: "reasoning", delta: "想" } },
        { chunk: { type: "text", delta: "答" } },
        { chunk: { type: "finish", reason: { kind: "stop" } } },
      ];
    }),
    modelInfo: { defaultMaxTokens: 128, supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" },
  };
  const runtime = new LlmRuntime({ mock: adapter });
  let db = await openTestSqlite(path);
  let store = db.persistence;
  try {
    const handle = await store.create({ sessionId: "s", createdAt: 1 });
    const session = new Session(handle.header);
    session.append({ type: "user/message", surfaceOp: "append", data: {
      turn: 1, requestId: "r1", id: "u1", role: "user", source: { kind: "user" },
      content: [{ type: "text", text: "原文" }],
    } });
    await handle.append(session.snapshot().events);
    let config = { provider: "mock", model: "m", params: { temperature: 0.2, stop: ["结束"] } };
    let prompt = "系统一";
    let tools: { name: string; inputSchema: Record<string, unknown> }[] = [{ name: "lookup", inputSchema: { type: "object" } }];
    let firstCommit = true;
    session.bindCommitter({
      async commit(events) {
        if (firstCommit) {
          config.params.temperature = 0.4;
          tools[0]!.inputSchema.type = "string";
          firstCommit = false;
        }
        await handle.append(events);
        await handle.flush();
      },
    });
    const drive = createModelTurnDriver({ runtime, config: () => config, systemPrompt: () => prompt, tools: () => tools });
    const run = (turn: number) => drive({
      session, turn, step: 1, signal: new AbortController().signal,
      publishStream: () => {}, reportError: () => {},
    });
    await run(1);
    assert.equal(requests[0]?.effectiveParams.temperature, 0.2);
    assert.deepEqual(requests[0]?.tools, [{ name: "lookup", inputSchema: { type: "object" } }]);
    await run(2);
    const headerCount = session.snapshot().events.filter((event) => event.type === "request/header").length;
    assert.equal(headerCount, 2);
    await run(3);
    assert.equal(session.snapshot().events.filter((event) => event.type === "request/header").length, headerCount);
    await session.commit({ type: "user/message", surfaceOp: { op: "replace", start: 0, end: 0 }, sourceEventSeqs: [0], data: {
      id: "summary", role: "user", source: { kind: "compact", compactionId: "c1" },
      content: [{ type: "text", text: "摘要" }],
    } });
    await run(4);
    const summary = session.snapshot().events.find((event) => event.type === "user/message" && event.data.id === "summary");
    assert.ok(summary);
    await session.commit({ type: "user/message", surfaceOp: { op: "replace", start: summary.seq, end: summary.seq }, sourceEventSeqs: [summary.seq], data: {
      id: "summary2", role: "user", source: { kind: "compact", compactionId: "c2" },
      content: [{ type: "text", text: "新摘要" }],
    } });
    config = { provider: "mock", model: "m2", params: { temperature: 0.7, stop: ["停止"] } };
    prompt = "系统二";
    tools = [{ name: "search", inputSchema: { type: "object", properties: { q: { type: "string" } } } }];
    await run(5);
    await handle.close();
    await db.close();

    db = await openTestSqlite(path);
    store = db.persistence;
    const resumedHandle = await store.open("s", "write");
    assert.ok(resumedHandle);
    const priorEvents = await resumedHandle.read();
    const resumed = new Session(resumedHandle.header, { seed: { kind: "restore", events: priorEvents, inheritedEventCount: 0 } });
    resumedHandle.bind(resumed);
    await drive({ session: resumed, turn: 6, step: 1, signal: new AbortController().signal,
      publishStream: () => {}, reportError: () => {} });
    await resumedHandle.close();
    const read = await store.open("s", "read");
    assert.ok(read);
    const events = await read.read();
    const settlements = events.filter((event) => event.type === "assistant/message");
    assert.equal(settlements.length, requests.length);
    assert.equal(new Set(messageArrays).size, requests.length);
    assert.deepEqual(events.filter((event) => event.type === "request/header").map((event) => event.data.reason), ["initial", "change", "series", "change", "resume"]);
    const headers = events.filter((event) => event.type === "request/header");
    assert.equal(headers[3]?.data.startsSeries, true);
    const initial = headers[0];
    assert.deepEqual(initial?.data.header.adapterDefaults, { maxTokens: 128, reasoningEffort: "low" });
    const expectedMessages = [
      [{ role: "user", text: "原文" }],
      [{ role: "user", text: "原文" }, { role: "assistant", text: "答", reasoning: "想" }],
      [{ role: "user", text: "原文" }, { role: "assistant", text: "答", reasoning: "想" }, { role: "assistant", text: "答", reasoning: "想" }],
      [{ role: "user", text: "摘要" }, { role: "assistant", text: "答", reasoning: "想" }, { role: "assistant", text: "答", reasoning: "想" }, { role: "assistant", text: "答", reasoning: "想" }],
      [{ role: "user", text: "新摘要" }, { role: "assistant", text: "答", reasoning: "想" }, { role: "assistant", text: "答", reasoning: "想" }, { role: "assistant", text: "答", reasoning: "想" }, { role: "assistant", text: "答", reasoning: "想" }],
      [{ role: "user", text: "新摘要" }, { role: "assistant", text: "答", reasoning: "想" }, { role: "assistant", text: "答", reasoning: "想" }, { role: "assistant", text: "答", reasoning: "想" }, { role: "assistant", text: "答", reasoning: "想" }, { role: "assistant", text: "答", reasoning: "想" }],
    ];
    for (const [index, settlement] of settlements.entries()) {
      const prefix = new Session(read.header, { seed: { kind: "restore", events: events.slice(0, settlement.seq), inheritedEventCount: 0 } });
      const { header, input } = rebuildRequestContext(prefix);
      const request = requests[index];
      assert.ok(request);
      assert.deepEqual(request.messages, expectedMessages[index]);
      assert.deepEqual(input.messages, expectedMessages[index]);
      assert.deepEqual(input, { messages: request.messages, systemPrompt: request.systemPrompt, tools: request.tools });
      assert.deepEqual(request.effectiveParams, {
        temperature: index === 0 ? 0.2 : index < 4 ? 0.4 : 0.7,
        maxOutputTokens: 128, reasoningEffort: "low", stop: index < 4 ? ["结束"] : ["停止"],
      });
      assert.deepEqual(header.config, {
        provider: request.route.provider, model: request.route.model,
        temperature: request.effectiveParams.temperature, maxTokens: request.effectiveParams.maxOutputTokens,
        reasoningEffort: request.effectiveParams.reasoningEffort, stop: request.effectiveParams.stop,
      });
    }
    await read.close();
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("模型调用前已提交的未闭合范围在重开时修复且不续跑", async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-crash-"));
  const path = join(dir, "sessions.sqlite");
  const crash = `
    import { Session } from "@mharness/session/server";
    import { SqliteSessionDatabase, SqliteSessionPersistence } from "@mharness/session-sqlite";
    const db = await SqliteSessionDatabase.open(process.argv[1]);
    const store = new SqliteSessionPersistence(db);
    const handle = await store.create({ sessionId: "s", createdAt: 1 });
    await handle.flush();
    const session = new Session(handle.header);
    handle.bind(session);
    await session.commit({ type: "turn/start", data: { turn: 1 } });
    await session.commit({ type: "step/start", data: { turn: 1, step: 1 } });
    await session.commit({ type: "user/message", surfaceOp: "append", data: {
      turn: 1, requestId: "r", id: "u", role: "user", source: { kind: "user" },
      content: [{ type: "text", text: "待处理" }],
    } });
    await session.commit({ type: "request/header", data: {
      reason: "initial", header: { config: { provider: "mock", model: "m" }, system: "系统" },
    } });
    process.exit(0);
  `;
  await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", crash, path]);
  const db = await openTestSqlite(path);
  const store = db.persistence;
  try {
    let calls = 0;
    const manager = new AgentManager(store, async () => { calls++; });
    const agent = await manager.load("s");
    assert.equal(calls, 0);
    assert.deepEqual(agent.session.snapshot().events.slice(-2).map((event) => event.type), ["step/end", "turn/end"]);
    const end = agent.session.snapshot().events.at(-1);
    assert.deepEqual(end?.type === "turn/end" && end.data.reason, { kind: "interrupted" });
    await manager.close();
    const read = await store.open("s", "read");
    assert.ok(read);
    assert.deepEqual((await read.read()).slice(-2).map((event) => event.type), ["step/end", "turn/end"]);
    await read.close();
    assert.equal(calls, 0);
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});


test("SQLite 写入失败阻止模型并提交错误终态，内存与数据库保持一致", async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-fault-"));
  const path = join(dir, "sessions.sqlite");
  const sqlite = await openTestSqlite(path);
  const store = sqlite.persistence;
  const handle = await store.create({ sessionId: "s", createdAt: 1 });
  await handle.flush();
  await handle.close();
  const db = new DatabaseSync(path);
  db.exec("CREATE TRIGGER reject_step_start BEFORE INSERT ON mh_events WHEN NEW.event_json LIKE '%\"step/start\"%' BEGIN SELECT RAISE(ABORT, 'private storage detail'); END");
  let calls = 0;
  const runtime = new LlmRuntime({ mock: createMockAdapter(() => { calls++; return []; }) });
  const manager = new AgentManager(store, createModelTurnDriver({ runtime, config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "系统" }));
  const notices: string[] = [];
  manager.onLoaded((agent) => agent.onObservation((notice) => {
    if (notice.type === "agent/error") notices.push(notice.message);
  }));
  try {
    const commands = new SessionCommandController(manager);
    await commands.prompt({ sessionId: "s", requestId: "r", content: [{ type: "text", text: "输入" }] });
    const agent = manager.get("s");
    assert.ok(agent);
    await agent.waitForIdle();
    assert.equal(calls, 0);
    assert.deepEqual(notices, ["本轮执行失败"]);
    assert.equal(agent.session.snapshot().events.some((event) => event.type === "step/start"), false);
    const ends = agent.session.snapshot().events.filter((event) => event.type === "turn/end");
    assert.equal(ends.length, 1);
    assert.deepEqual(ends[0]?.data.reason, { kind: "error", error: { code: "ERR_SQLITE_ERROR", message: "本轮执行失败" } });
    const read = await store.open("s", "read");
    assert.ok(read);
    assert.deepEqual(await read.read(), agent.session.snapshot().events);
    await read.close();
    assert.equal(calls, 0);
  } finally {
    db.exec("DROP TRIGGER IF EXISTS reject_step_start");
    db.close();
    await manager.close();
    await sqlite.close();
    await rm(dir, { recursive: true, force: true });
  }
});







test("取消与截断后保留正式工具配对，重放流不重复派生消息", async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-context-"));
  const path = join(dir, "sessions.sqlite");
  let db = await openTestSqlite(path);
  let store = db.persistence;
  const created = await store.create({ sessionId: "s", createdAt: 1 });
  await created.flush();
  await created.close();
  const requests: ModelRequest[] = [];
  let now = 1000;
  const realNow = Date.now;
  Date.now = () => now;
  const runtime = new LlmRuntime({ mock: {
    async *generate(request) {
      requests.push(structuredClone(request));
      if (requests.length === 1) {
        now = 1002; yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: "先" };
        now = 1005; yield { type: "text-delta", index: 0, text: "查" };
        now = 1009; yield { type: "block-start", index: 1, blockType: "reasoning" };
        yield { type: "reasoning-delta", index: 1, text: "想" };
        now = 1014; yield { type: "text-delta", index: 0, text: "再查" };
        now = 1020; yield { type: "block-start", index: 2, blockType: "tool-call" };
        yield { type: "tool-call-delta", index: 2, id: "c", name: "lookup", argumentsDelta: "{" };
        now = 1024; yield { type: "tool-call-delta", index: 2, argumentsDelta: "}" };
        now = 1030; yield { type: "block-end", index: 0, block: { type: "text", text: "先查再查" } };
        yield { type: "block-end", index: 1, block: { type: "reasoning", text: "想" } };
        yield { type: "block-end", index: 2, block: { type: "tool-call", id: "c", name: "lookup", arguments: "{}" } };
        yield { type: "finish", reason: { kind: "tool-calls" } };
      } else if (requests.length === 2) {
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: "截断片段" };
        yield { type: "finish", reason: { kind: "max-tokens" } };
      } else if (requests.length === 3) {
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: "取消片段" };
        throw new LlmError("ABORTED");
      } else if (requests.length === 4) {
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: "失败片段" };
      } else {
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: "最终" };
        yield { type: "block-end", index: 0, block: { type: "text", text: "最终" } };
        yield { type: "finish", reason: { kind: "stop" } };
      }
    },
  } });
  const manager = new AgentManager(store, createModelTurnDriver({ runtime, config: () => ({ provider: "mock", model: "m" }), systemPrompt: () => "" }));
  try {
    const commands = new SessionCommandController(manager);
    for (let turn = 1; turn <= 5; turn++) {
      await commands.prompt({ sessionId: "s", requestId: `r${turn}`, content: [{ type: "text", text: `问题${turn}` }] });
      const agent = manager.get("s");
      assert.ok(agent);
      await agent.waitForIdle();
    }
    assert.equal(requests.length, 5);
    assert.deepEqual(requests[4]?.messages, [
      { role: "user", text: "问题1" },
      { role: "assistant", text: "先查再查", reasoning: "想", toolCalls: [{ callId: "c", name: "lookup", arguments: "{}" }] },
      { role: "tool", callId: "c", text: JSON.stringify([{ type: "text", text: "工具尚未派发" }]) },
      { role: "user", text: "问题2" }, { role: "user", text: "问题3" }, { role: "user", text: "问题4" }, { role: "user", text: "问题5" },
    ]);
    await manager.close();
    await db.close();
    db = await openTestSqlite(path);
    store = db.persistence;
    const read = await store.open("s", "read");
    assert.ok(read);
    const events = await read.read();
    const first = events.find((event) => event.type === "assistant/message");
    assert.ok(first);
    const timed = expandAssistantStream(first.data.stream);
    assert.deepEqual(timed, [
      { time: 1002, chunk: { type: "block-start", index: 0, blockType: "text" } },
      { time: 1002, chunk: { type: "text-delta", index: 0, text: "先" } },
      { time: 1005, chunk: { type: "text-delta", index: 0, text: "查" } },
      { time: 1009, chunk: { type: "block-start", index: 1, blockType: "reasoning" } },
      { time: 1009, chunk: { type: "reasoning-delta", index: 1, text: "想" } },
      { time: 1014, chunk: { type: "text-delta", index: 0, text: "再查" } },
      { time: 1020, chunk: { type: "block-start", index: 2, blockType: "tool-call" } },
      { time: 1020, chunk: { type: "tool-call-delta", index: 2, id: "c", name: "lookup", argumentsDelta: "{" } },
      { time: 1024, chunk: { type: "tool-call-delta", index: 2, argumentsDelta: "}" } },
      { time: 1030, chunk: { type: "block-end", index: 0, block: { type: "text", text: "先查再查" } } },
      { time: 1030, chunk: { type: "block-end", index: 1, block: { type: "reasoning", text: "想" } } },
      { time: 1030, chunk: { type: "block-end", index: 2, block: { type: "tool-call", id: "c", name: "lookup", arguments: "{}" } } },
      { time: 1030, chunk: { type: "finish", reason: { kind: "tool-calls" } } },
    ]);
    const attempts = events.filter((event) => event.type === "assistant/attempt");
    assert.deepEqual(attempts.map((event) => [event.data.outcome, event.data.text, event.data.includeInModelContext]), [
      ["truncated", "截断片段", false], ["cancelled", "取消片段", false], ["failed", undefined, false],
    ]);
    const failedMessages = [
      { role: "user", text: "问题1" },
      { role: "assistant", text: "先查再查", reasoning: "想", toolCalls: [{ callId: "c", name: "lookup", arguments: "{}" }] },
      { role: "tool", callId: "c", text: JSON.stringify([{ type: "text", text: "工具尚未派发" }]) },
      { role: "user", text: "问题2" }, { role: "user", text: "问题3" }, { role: "user", text: "问题4" },
    ];
    assert.deepEqual(requests[3]?.messages, failedMessages);
    const failed = attempts[2];
    assert.ok(failed);
    const failedPrefix = new Session(read.header, { seed: { kind: "restore", events: events.slice(0, failed.seq), inheritedEventCount: 0 } });
    assert.deepEqual(rebuildRequestContext(failedPrefix).input.messages, failedMessages);
    assert.deepEqual(expandAssistantStream(failed.data.stream), [
      { time: 1030, chunk: { type: "block-start", index: 0, blockType: "text" } },
      { time: 1030, chunk: { type: "text-delta", index: 0, text: "失败片段" } },
      { time: 1030, chunk: { type: "finish", reason: { kind: "error", failure: { code: "STREAM_CLOSED", message: "Provider stream ended without a finish event" } } } },
    ]);
    assert.deepEqual(attempts[2]?.data.reason, { code: "STREAM_CLOSED", message: "Provider stream ended without a finish event" });
    assert.equal(events.filter((event) => event.type === "assistant/message").length, 2);
    const settlements = events.filter((event) => event.type === "assistant/message" || event.type === "assistant/attempt");
    assert.equal(settlements.length, requests.length);
    for (const [index, settlement] of settlements.entries()) {
      const prefix = new Session(read.header, { seed: { kind: "restore", events: events.slice(0, settlement.seq), inheritedEventCount: 0 } });
      const rebuilt = rebuildRequestContext(prefix);
      const request = requests[index];
      assert.ok(request);
      assert.deepEqual(rebuilt.input, { systemPrompt: request.systemPrompt, messages: request.messages, tools: request.tools });
      assert.deepEqual(rebuilt.header.config, { provider: request.route.provider, model: request.route.model });
      assert.deepEqual(request.effectiveParams, {});
    }
    const last = events.findLast((event) => event.type === "assistant/message");
    assert.ok(last);
    const prefix = new Session(read.header, { seed: { kind: "restore", events: events.slice(0, last.seq), inheritedEventCount: 0 } });
    assert.deepEqual(rebuildRequestContext(prefix).input.messages, requests[4]?.messages);
    await read.close();
  } finally {
    Date.now = realNow;
    await manager.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("同一步超限重试的两个 SQLite 前缀分别重建实际请求", async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-overflow-replay-")); const path = join(dir, "sessions.sqlite");
  const requests: ModelRequest[] = [];
  const adapter = { ...createMockAdapter((request) => { requests.push(structuredClone(request)); if (requests.length === 1) throw new LlmError("CONTEXT_WINDOW_EXCEEDED"); return [{ chunk: { type: "text", delta: "完成" } }, { chunk: { type: "finish", reason: { kind: "stop" } } }]; }), modelInfo: { defaultMaxTokens: 128 } };
  let db = await openTestSqlite(path);
  let store = db.persistence;
  const driver = createModelTurnDriver({ runtime: new LlmRuntime({ mock: adapter }), config: () => ({ provider: "mock", model: "m", params: { temperature: 0.4 } }), systemPrompt: () => "系统", tools: () => [{ name: "t", inputSchema: { type: "object" } }],
    recoverOverflow: async ({ session }) => {
      const user = session.snapshot().events.find((event) => event.type === "user/message"); assert.ok(user);
      await session.commit({ type: "user/message", surfaceOp: { op: "replace", start: user.seq, end: user.seq }, sourceEventSeqs: [user.seq], data: { id: "summary", role: "user", source: { kind: "compact", compactionId: "c" }, content: [{ type: "text", text: "摘要" }] } });
      return true;
    },
  });
  try {
    const handle = await store.create({ sessionId: "s", createdAt: 1 }); await handle.flush(); await handle.close();
    const manager = new AgentManager(store, driver); const commands = new SessionCommandController(manager);
    await commands.prompt({ sessionId: "s", requestId: "r", content: [{ type: "text", text: "原文" }] });
    const agent = manager.get("s"); assert.ok(agent); await agent.waitForIdle(); await manager.close(); await db.close();
    db = await openTestSqlite(path); store = db.persistence; const read = await store.open("s", "read"); assert.ok(read); const events = await read.read();
    const settlements = events.filter((event) => event.type === "assistant/attempt" || event.type === "assistant/message"); assert.equal(settlements.length, 2);
    for (const [index, settlement] of settlements.entries()) {
      const replay = new Session(read.header, { seed: { kind: "restore", events: events.slice(0, settlement.seq), inheritedEventCount: 0 } });
      const { header, input } = rebuildRequestContext(replay); const request = requests[index]; assert.ok(request);
      assert.deepEqual(input, { messages: request.messages, systemPrompt: request.systemPrompt, tools: request.tools });
      assert.deepEqual(header.config, { provider: request.route.provider, model: request.route.model, temperature: 0.4, maxTokens: request.effectiveParams.maxOutputTokens });
      assert.deepEqual(header.adapterDefaults, { maxTokens: 128 });
    }
    assert.deepEqual(requests.map((request) => request.messages), [[{ role: "user", text: "原文" }], [{ role: "user", text: "摘要" }]]);
    assert.deepEqual(events.filter((event) => event.type === "request/header").map((event) => event.data.reason), ["initial", "series"]);
    await read.close();
  } finally { await db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("旧首步前缀、新受理前缀和步间前缀按实际范围修复", async () => {
  for (const kind of ["old", "new", "between"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "model-prefix-")); const db = await openTestSqlite(join(dir, "db.sqlite")); const store = db.persistence;
    try {
      const handle = await store.create({ sessionId: "s", createdAt: 1 }); const session = new Session(handle.header);
      session.append({ type: "turn/start", data: { turn: 1 } });
      if (kind === "old") session.append({ type: "step/start", data: { turn: 1, step: 1 } });
      session.append({ type: "user/message", surfaceOp: "append", data: { turn: 1, requestId: "r", id: "u", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "输入" }] } });
      if (kind === "between") { session.append({ type: "step/start", data: { turn: 1, step: 1 } }); session.append({ type: "step/end", data: { turn: 1, step: 1 } }); }
      const prefix = session.snapshot().events; await handle.append(prefix); await handle.close();
      let calls = 0; const manager = new AgentManager(store, async () => { calls++; }); const agent = await manager.load("s");
      const events = agent.session.snapshot().events; assert.deepEqual(events.slice(0, prefix.length), prefix);
      assert.deepEqual(events.slice(prefix.length).map((event) => event.type), kind === "old" ? ["step/end", "turn/end"] : ["turn/end"]);
      const end = events.at(-1); assert.equal(end?.type === "turn/end" && end.data.reason.kind, "interrupted"); assert.equal(calls, 0);
      await manager.close();
    } finally { await db.close(); await rm(dir, { recursive: true, force: true }); }
  }
});
