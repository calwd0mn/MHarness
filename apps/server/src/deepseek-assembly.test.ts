import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Session } from "@mharness/session/server";
import { rawSessionHistorySchema } from "@mharness/session/contracts";
import { createEventSessionApp } from "./app.ts";
import { openTestSqlite } from "./test-support/sqlite.ts";

for (const cancelled of [false, true]) test(
  cancelled ? "正式 pre-step 摘要期间取消，结束 Turn 且不开启 Step"
    : "正式会话装配在 pre-step 压力过高时先落盘摘要再启动业务请求",
  { timeout: 8000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-pressure-entry-"));
  const database = join(dir, "session.sqlite");
  const header = { sessionId: "pressure-production", createdAt: 0 };
  const path = `/api/sessions/${header.sessionId}`;
  const keys = ["MHARNESS_MODEL_PROVIDER", "DEEPSEEK_API_KEY", "MHARNESS_MODEL_CONTEXT_WINDOW", "MHARNESS_MODEL_MAX_TOKENS", "MHARNESS_MODEL_DEFAULT_OUTPUT_TOKENS", "MHARNESS_MODEL_REASONING_EFFORT", "MHARNESS_MODEL_TEMPERATURE", "MHARNESS_MODEL_STOP"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, {
    MHARNESS_MODEL_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "original-test-key",
    MHARNESS_MODEL_CONTEXT_WINDOW: "10000", MHARNESS_MODEL_MAX_TOKENS: "128",
  });
  t.after(async () => {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const source = new Session(header);
  const oldQuestion = "历史".repeat(19000);
  const oldAnswer = "旧答复".repeat(2250);
  source.append({ type: "turn/start", data: { turn: 1 } });
  const oldQuestionEvent = source.append({ type: "user/message", surfaceOp: "append", data: {
    turn: 1, id: "old", requestId: "old", role: "user", source: { kind: "user" }, content: [{ type: "text", text: oldQuestion }],
  } });
  source.append({ type: "step/start", data: { turn: 1, step: 1 } });
  source.append({ type: "assistant/message", surfaceOp: "append", data: {
    turn: 1, step: 1, message: { id: "old-answer", role: "assistant", source: { provider: "deepseek", model: "deepseek-v4-pro" }, content: [{ type: "text", text: oldAnswer }] },
    finishReason: { kind: "stop" }, stream: [], includeInModelContext: true,
  } });
  source.append({ type: "step/end", data: { turn: 1, step: 1 } });
  source.append({ type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
  const seed = await openTestSqlite(database);
  try {
    const writer = await seed.persistence.create(header);
    await writer.append(source.snapshot().events);
    await writer.close();
  } finally {
    await seed.close();
  }

  const observer = await openTestSqlite(database, { readOnly: true });
  let markEntered!: (signal: AbortSignal | null | undefined) => void;
  const entered = new Promise<AbortSignal | null | undefined>(resolve => { markEntered = resolve; });
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  let app: Awaited<ReturnType<typeof createEventSessionApp>> | undefined;
  try {
    const reader = await observer.persistence.open(header.sessionId, "read");
    assert.ok(reader);
    const calls: { key: string | null; body: { max_tokens?: number; messages: { content: string }[] }; types: string[] }[] = [];
    app = await createEventSessionApp(database, false, undefined, { modelFetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { max_tokens?: number; messages: { content: string }[] };
      calls.push({ key: new Headers(init?.headers).get("authorization"), body, types: (await reader.read()).map(record => record.type) });
      process.env.DEEPSEEK_API_KEY = "changed-test-key";
      if (cancelled && calls.length === 1) {
        markEntered(init?.signal);
        await released;
        init?.signal?.throwIfAborted();
      }
      const content = body.max_tokens === 8192 ? "压缩后的历史" : "业务回复";
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    } });
    const accepted = await app.inject({ method: "POST", url: `${path}/messages`, payload: { requestId: "new", content: [{ type: "text", text: "当前问题" }] } });
    assert.equal(accepted.statusCode, 202);
    if (cancelled) {
      const signal = await entered;
      assert.equal((await app.inject({ method: "POST", url: `${path}/cancel` })).statusCode, 202);
      assert.equal(signal?.aborted, true);
      release();
    }
    let records = rawSessionHistorySchema.parse((await app.inject({ method: "GET", url: path })).json()).records;
    for (let index = 0; index < 200 && !records.some(record => record.event.type === "turn/end" && record.event.data.turn === 2); index++) {
      await setTimeout(10);
      records = rawSessionHistorySchema.parse((await app.inject({ method: "GET", url: path })).json()).records;
    }
    assert.equal(records.at(-1)?.event.type, "turn/end");
    if (cancelled) {
      const events = records.map(record => record.event);
      const original = source.snapshot().events;
      const tail = events.slice(original.length);
      assert.deepEqual(events.slice(0, original.length), original);
      assert.deepEqual(tail.map(event => event.type), [
        "agent/inbox/spliced", "turn/start", "agent/inbox/spliced", "user/message", "compaction/start", "compaction/end", "turn/end",
      ]);
      const start = tail[4];
      const end = tail[5];
      assert.ok(start?.type === "compaction/start" && end?.type === "compaction/end");
      assert.equal(end.data.compactionId, start.data.compactionId);
      assert.equal(end.data.turn, 2);
      assert.equal(end.data.status, "cancelled");
      assert.deepEqual(tail.at(-1)?.data, { turn: 2, reason: { kind: "aborted", reason: "user" } });
      assert.deepEqual(calls.map(call => call.body.max_tokens), [8192]);
      assert.equal(calls[0]?.types.at(-1), "compaction/start");
      assert.deepEqual(await reader.read(), events);
      return;
    }
    assert.deepEqual(records.at(-1)?.event.data, { turn: 2, reason: { kind: "completed" } });
    assert.deepEqual(calls.map(call => [call.key, call.body.max_tokens]), [["Bearer original-test-key", 8192], ["Bearer original-test-key", 128]]);
    assert.equal(calls[0]?.types.at(-1), "compaction/start");
    assert.equal(calls[0]?.types.filter(type => type === "step/start").length, 1);
    assert.deepEqual(calls[1]?.types.slice(-5), ["compaction/summary", "user/message", "compaction/end", "step/start", "request/header"]);
    const summary = records.find(({ event }) => event.type === "compaction/summary")?.event;
    assert.ok(summary?.type === "compaction/summary");
    assert.deepEqual(summary.data.shadowedSeqs, [oldQuestionEvent.seq]);
    assert.deepEqual(calls[0]?.body.messages.slice(1).map(({ content }) => content), [oldQuestion]);
    assert.match(calls[1]?.body.messages[1]?.content ?? "", /压缩后的历史/);
    assert.deepEqual(calls[1]?.body.messages.slice(2).map(({ content }) => content), [oldAnswer, "当前问题"]);
  } finally {
    release();
    try {
      await app?.close();
    } finally {
      await observer.close();
    }
  }
});

for (const route of [
  { name: "默认路由", modelName: undefined, baseUrl: undefined, model: "deepseek-v4-pro", url: "https://api.deepseek.com/chat/completions" },
  { name: "环境变量自定义路由", modelName: " gateway/deepseek-r1 ", baseUrl: " https://gateway.example/v1/ ",
    model: "gateway/deepseek-r1", url: "https://gateway.example/v1/chat/completions" },
] as const) test(`正式 DeepSeek 会话装配使用${route.name}并保存请求头与回答`, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-deepseek-"));
  const settings = {
    MHARNESS_MODEL_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "fake-assembly-key",
    MHARNESS_MODEL_NAME: route.modelName, MHarness_BASE_URL: route.baseUrl,
  };
  const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const requests: { url: string; model: unknown; authorization: string | null; redirect: RequestInit["redirect"] }[] = [];
  const transport: typeof fetch = async (url, init) => {
    const body: { model?: unknown } = JSON.parse(String(init?.body));
    requests.push({ url: String(url), model: body.model, authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
    return new Response('data: {"choices":[{"delta":{"content":"真实装配"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  };
  const app = await createEventSessionApp(join(dir, "events.sqlite"), false, undefined, { modelFetch: transport });
  try {
    const created = await app.inject({ method: "POST", url: "/api/sessions" });
    const { sessionId } = created.json() as { sessionId: string };
    const accepted = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/messages`, payload: { requestId: "r", content: [{ type: "text", text: "你好" }] } });
    assert.equal(accepted.statusCode, 202);
    let events: ReturnType<typeof rawSessionHistorySchema.parse>["records"][number]["event"][] = [];
    for (let i = 0; i < 100; i++) {
      const history = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` });
      events = rawSessionHistorySchema.parse(history.json()).records.map(({ event }) => event);
      if (events.at(-1)?.type === "turn/end") break;
      await setTimeout(10);
    }
    assert.deepEqual(requests, [{ url: route.url, model: route.model, authorization: "Bearer fake-assembly-key", redirect: "error" }]);
    assert.equal(events.find((event) => event.type === "request/header")?.data.header.config.model, route.model);
    assert.equal(events.find((event) => event.type === "assistant/message")?.data.message.source.model, route.model);
    assert.deepEqual(events.at(-1)?.data, { turn: 1, reason: { kind: "completed" } });
    assert.match(JSON.stringify(events), /真实装配/);
    assert.doesNotMatch(JSON.stringify(events), /fake-assembly-key|gateway\.example/);
  } finally {
    await app.close();
  }
});

test("正式 DeepSeek 工具续答保留推理及配对结果", async () => {
  const { z } = await import("zod");
  const { ToolRegistry, defineLocalTool } = await import("./tools/registry.ts");
  const { defineLocalToolOutput } = await import("./tools/result.ts");
  const dir = await mkdtemp(join(tmpdir(), "mharness-deepseek-tool-"));
  const old = { provider: process.env.MHARNESS_MODEL_PROVIDER, key: process.env.DEEPSEEK_API_KEY, effort: process.env.MHARNESS_MODEL_REASONING_EFFORT };
  process.env.MHARNESS_MODEL_PROVIDER = "deepseek";
  process.env.DEEPSEEK_API_KEY = "fake-tool-key";
  process.env.MHARNESS_MODEL_REASONING_EFFORT = "high";
  const bodies: unknown[] = [];
  const transport: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(bodies.length === 1
      ? 'data: {"choices":[{"delta":{"reasoning_content":"先查询","tool_calls":[{"index":0,"id":"call-1","function":{"name":"read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
      : 'data: {"choices":[{"delta":{"content":"查询完成"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  };
  let executions = 0;
  const registry = new ToolRegistry();
  registry.register(defineLocalTool({ name: "read", version: "1", description: "读取", input: z.strictObject({}), timeoutMs: 1000,
    sideEffect: "read-only", output: defineLocalToolOutput({ schema: z.string(), render: (_args, value) => [{ type: "text", text: value }] }),
    handler: () => { executions++; return "结果"; } }));
  const app = await createEventSessionApp(join(dir, "events.sqlite"), false, undefined, { modelFetch: transport, toolRegistry: registry });
  try {
    const created = await app.inject({ method: "POST", url: "/api/sessions" });
    const { sessionId } = created.json() as { sessionId: string };
    await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/messages`, payload: { requestId: "r", content: [{ type: "text", text: "查" }] } });
    let history = "";
    for (let i = 0; i < 100; i++) {
      history = (await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` })).body;
      if (history.includes('"type":"turn/end"')) break;
      await setTimeout(10);
    }
    assert.equal(executions, 1);
    assert.equal(bodies.length, 2);
    assert.match(JSON.stringify(bodies[1]), /"reasoning_content":"先查询"/);
    assert.match(JSON.stringify(bodies[1]), /"tool_call_id":"call-1"/);
    assert.match(history, /查询完成/);
    assert.doesNotMatch(history, /fake-tool-key/);
    await app.close();
    const { Session } = await import("@mharness/session/server");
    const { rebuildRequestContext } = await import("./agent/request-context.ts");
    const store = await openTestSqlite(join(dir, "events.sqlite"));
    try {
      const read = await store.persistence.open(sessionId, "read");
      assert.ok(read);
      const events = await read.read();
      const settlements = events.filter((event) => event.type === "assistant/message" || event.type === "assistant/attempt");
      assert.equal(settlements.length, 2);
      const replay = settlements.map((event) => rebuildRequestContext(new Session(read.header, {
        seed: { kind: "restore", events: events.slice(0, event.seq), inheritedEventCount: 0 },
      })));
      assert.equal(replay[0]?.header.config.reasoningEffort, "high");
      assert.equal(replay[1]?.header.config.reasoningEffort, "high");
      assert.deepEqual(replay[1]?.input.messages.slice(-2), [
        { role: "assistant", text: "", reasoning: "先查询", toolCalls: [{ callId: "call-1", name: "read", arguments: "{}" }] },
        { role: "tool", callId: "call-1", text: JSON.stringify([{ type: "text", text: "结果" }]) },
      ]);
      assert.doesNotMatch(JSON.stringify(events), /fake-tool-key/);
      await read.close();
    } finally { await store.close(); }
  } finally {
    await app.close();
    if (old.provider === undefined) delete process.env.MHARNESS_MODEL_PROVIDER; else process.env.MHARNESS_MODEL_PROVIDER = old.provider;
    if (old.key === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = old.key;
    if (old.effort === undefined) delete process.env.MHARNESS_MODEL_REASONING_EFFORT; else process.env.MHARNESS_MODEL_REASONING_EFFORT = old.effort;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Provider 错误正文中的凭据不进入历史或 follow 快照", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-deepseek-error-"));
  const oldProvider = process.env.MHARNESS_MODEL_PROVIDER;
  const oldKey = process.env.DEEPSEEK_API_KEY;
  process.env.MHARNESS_MODEL_PROVIDER = "deepseek";
  process.env.DEEPSEEK_API_KEY = "fake-error-secret";
  const transport: typeof fetch = async () => new Response('fake-error-secret', { status: 401 });
  const app = await createEventSessionApp(join(dir, "events.sqlite"), false, undefined, { modelFetch: transport });
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const { sessionId } = (await app.inject({ method: "POST", url: "/api/sessions" })).json() as { sessionId: string };
    await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/messages`, payload: { requestId: "r", content: [{ type: "text", text: "你好" }] } });
    let history = "";
    for (let i = 0; i < 100; i++) {
      history = (await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` })).body;
      if (history.includes('"type":"turn/end"')) break;
      await setTimeout(10);
    }
    assert.match(history, /AUTH/);
    assert.doesNotMatch(history, /fake-error-secret/);
    const response = await fetch(`${origin}/api/sessions/${sessionId}/follow`);
    assert.ok(response.body);
    const reader = response.body.getReader();
    const snapshot = new TextDecoder().decode((await reader.read()).value);
    assert.doesNotMatch(snapshot, /fake-error-secret/);
    await reader.cancel();
  } finally {
    await app.close();
    if (oldProvider === undefined) delete process.env.MHARNESS_MODEL_PROVIDER; else process.env.MHARNESS_MODEL_PROVIDER = oldProvider;
    if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = oldKey;
    await rm(dir, { recursive: true, force: true });
  }
});

test("正式 DeepSeek 配置非法容量时不发送请求", async () => {
  for (const [name, value] of ["MHARNESS_MODEL_CONTEXT_WINDOW", "MHARNESS_MODEL_DEFAULT_OUTPUT_TOKENS"].flatMap((name) => ["0", "99999.9999999999999999", "1e3", "0x10", "9007199254740992"].map((value) => [name, value] as const))) {
    const dir = await mkdtemp(join(tmpdir(), "mharness-budget-"));
    const names = ["MHARNESS_MODEL_PROVIDER", "DEEPSEEK_API_KEY", "MHARNESS_MODEL_CONTEXT_WINDOW", "MHARNESS_MODEL_DEFAULT_OUTPUT_TOKENS", "MHARNESS_MODEL_MAX_TOKENS", "MHARNESS_MODEL_REASONING_EFFORT", "MHARNESS_MODEL_TEMPERATURE", "MHARNESS_MODEL_STOP"];
    const old = Object.fromEntries(names.map((key) => [key, process.env[key]]));
    process.env.MHARNESS_MODEL_PROVIDER = "deepseek"; process.env.DEEPSEEK_API_KEY = "key";
    for (const key of names.slice(2)) delete process.env[key];
    process.env[name] = value;
    let calls = 0;
    const app = await createEventSessionApp(join(dir, "events.sqlite"), false, undefined, { modelFetch: async () => { calls++; return new Response('data: {"choices":[{"delta":{"content":"wrong"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'); } });
    try {
      const { sessionId } = (await app.inject({ method: "POST", url: "/api/sessions" })).json() as { sessionId: string };
      const response = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/messages`, payload: { requestId: "r", content: [{ type: "text", text: "你好" }] } });
      assert.equal(response.statusCode, 202);
      let history = "";
      for (let i = 0; i < 100; i++) { history = (await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` })).body; if (history.includes('"type":"turn/end"')) break; await setTimeout(10); }
      assert.match(history, /"kind":"error"/); assert.doesNotMatch(history, /"type":"request\/header"/); assert.equal(calls, 0);
    } finally {
      await app.close();
      for (const key of names) { const value = old[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("真实配置的容量声明不改变生成上限", async () => {
  for (const [window, output, max] of [[undefined, undefined, undefined], ["100000", "2000", undefined], [" 00100000 ", " 002000 ", undefined], ["100000", "2000", "64"]] as const) {
    const dir = await mkdtemp(join(tmpdir(), "mharness-budget-success-"));
    const names = ["MHARNESS_MODEL_PROVIDER", "DEEPSEEK_API_KEY", "MHARNESS_MODEL_CONTEXT_WINDOW", "MHARNESS_MODEL_DEFAULT_OUTPUT_TOKENS", "MHARNESS_MODEL_MAX_TOKENS", "MHARNESS_MODEL_REASONING_EFFORT", "MHARNESS_MODEL_TEMPERATURE", "MHARNESS_MODEL_STOP"];
    const old = Object.fromEntries(names.map((key) => [key, process.env[key]]));
    process.env.MHARNESS_MODEL_PROVIDER = "deepseek"; process.env.DEEPSEEK_API_KEY = "key";
    for (const [key, value] of [[names[2]!, window], [names[3]!, output], [names[4]!, max], [names[5]!, undefined], [names[6]!, undefined], [names[7]!, undefined]] as const) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    const bodies: { model: string; max_tokens?: number; messages: unknown[] }[] = [];
    const app = await createEventSessionApp(join(dir, "events.sqlite"), false, undefined, { modelFetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'); } });
    try {
      const { sessionId } = (await app.inject({ method: "POST", url: "/api/sessions" })).json() as { sessionId: string };
      const response = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/messages`, payload: { requestId: "r", content: [{ type: "text", text: "你好" }] } });
      assert.equal(response.statusCode, 202);
      let history = "";
      for (let i = 0; i < 100; i++) { history = (await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` })).body; if (history.includes('"type":"turn/end"')) break; await setTimeout(10); }
      assert.match(history, /"kind":"completed"/); assert.equal(bodies.length, 1);
      assert.equal(bodies[0]?.model, "deepseek-v4-pro"); assert.equal(bodies[0]?.max_tokens, max === undefined ? undefined : Number(max));
      assert.deepEqual(bodies[0]?.messages, [{ role: "system", content: "你是一个中文助手。" }, { role: "user", content: "你好" }]);
      if (max === undefined) assert.doesNotMatch(history, /"maxTokens"/); else assert.match(history, /"maxTokens":64/);
    } finally {
      await app.close();
      for (const key of names) { const value = old[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("正式 DeepSeek 装配前置拒绝新图片提交并降级历史图片", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-deepseek-image-"));
  const database = join(dir, "events.sqlite");
  const keys = ["MHARNESS_MODEL_PROVIDER", "DEEPSEEK_API_KEY", "MHARNESS_MODEL_NAME"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.MHARNESS_MODEL_PROVIDER = "deepseek";
  process.env.DEEPSEEK_API_KEY = "fake-deepseek-image-key";
  delete process.env.MHARNESS_MODEL_NAME;
  t.after(async () => {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  // 预置一条含历史图片块的会话，验证切换到直连 DeepSeek 后继续发纯文本消息时自动降级而非报 PROTOCOL。
  const historySessionId = "deepseek-seeded-image";
  const seeded = new Session({ sessionId: historySessionId, createdAt: 0 });
  seeded.append({ type: "turn/start", data: { turn: 1 } });
  seeded.append({
    type: "user/message",
    surfaceOp: "append",
    data: {
      turn: 1,
      id: "u-img",
      requestId: "r-img",
      role: "user",
      source: { kind: "user" },
      content: [
        { type: "text", text: "之前发的图" },
        {
          type: "image",
          attachment: {
            attachmentId: `sha256:${"b".repeat(64)}`,
            mediaType: "image/png",
            bytes: 67,
            width: 1,
            height: 1,
            name: "old.png",
          },
        },
      ],
    },
  });
  seeded.append({ type: "step/start", data: { turn: 1, step: 1 } });
  seeded.append({
    type: "assistant/message",
    surfaceOp: "append",
    data: {
      turn: 1,
      step: 1,
      message: { id: "a-1", role: "assistant", source: { provider: "vision", model: "v1" }, content: [{ type: "text", text: "已收到" }] },
      finishReason: { kind: "stop" },
      stream: [],
      includeInModelContext: true,
    },
  });
  seeded.append({ type: "step/end", data: { turn: 1, step: 1 } });
  seeded.append({ type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
  const seedDb = await openTestSqlite(database);
  try {
    const writer = await seedDb.persistence.create({ sessionId: historySessionId, createdAt: 0 });
    await writer.append(seeded.snapshot().events);
    await writer.close();
  } finally {
    await seedDb.close();
  }

  // 最小合法 1x1 PNG 字节
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const requests: { messages: { role: string; content: string }[] }[] = [];
  const app = await createEventSessionApp(database, false, undefined, {
    modelFetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] });
      return new Response('data: {"choices":[{"delta":{"content":"继续处理"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    },
  });
  try {
    // 1. 新图片上传后提交，应被 DeepSeek 纯文本模态声明前置拒绝 400 且不触发模型请求
    const created = await app.inject({ method: "POST", url: "/api/sessions" });
    const { sessionId } = created.json() as { sessionId: string };
    const upload = await app.inject({
      method: "POST",
      url: "/api/attachments",
      headers: {
        "content-type": "image/png",
        "x-attachment-kind": "image",
        "x-attachment-name": encodeURIComponent("test.png"),
      },
      payload: pngBytes,
    });
    assert.equal(upload.statusCode, 201);
    const { receiptId } = upload.json() as { receiptId: string };

    const blocked = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/messages`,
      payload: {
        requestId: "req-img-blocked",
        content: [
          { type: "text", text: "分析一下这张图片" },
          { type: "attachment", receiptId },
        ],
      },
    });
    assert.equal(blocked.statusCode, 400);
    assert.equal((blocked.json() as { code?: string }).code, "attachment/image-unsupported");
    assert.equal(requests.length, 0);
    const blockedHistory = rawSessionHistorySchema.parse(
      (await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` })).json(),
    ).records;
    assert.deepEqual(blockedHistory, []);

    // 2. 含历史图片的会话继续发纯文本消息，应自动降级历史图片并正常完成
    const accepted = await app.inject({
      method: "POST",
      url: `/api/sessions/${historySessionId}/messages`,
      payload: { requestId: "req-follow-up", content: [{ type: "text", text: "接着聊" }] },
    });
    assert.equal(accepted.statusCode, 202);
    let records = rawSessionHistorySchema.parse((await app.inject({ method: "GET", url: `/api/sessions/${historySessionId}` })).json()).records;
    for (let i = 0; i < 100 && !records.some((r) => r.event.type === "turn/end" && r.event.data.turn === 2); i++) {
      await setTimeout(10);
      records = rawSessionHistorySchema.parse((await app.inject({ method: "GET", url: `/api/sessions/${historySessionId}` })).json()).records;
    }
    assert.deepEqual(records.at(-1)?.event.data, { turn: 2, reason: { kind: "completed" } });
    assert.equal(requests.length, 1);
    assert.match(requests[0]?.messages[1]?.content ?? "", new RegExp(`\\[历史图片已省略 id=sha256:${"b".repeat(64)} name="old\\.png"`));
  } finally {
    await app.close();
  }
});
