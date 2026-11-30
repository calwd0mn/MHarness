import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Session } from "@mharness/session/server";
import { rawSessionHistorySchema } from "@mharness/session/contracts";
import { createEventSessionApp } from "./app.ts";
import { loadModelsConfig } from "./model/providers/pi-ai/index.ts";
import { openTestSqlite } from "./test-support/sqlite.ts";

interface CapturedRequest {
  url: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

interface MockGateway {
  readonly baseUrl: string;
  readonly requests: CapturedRequest[];
  close(): Promise<void>;
}

const ENV_KEYS = [
  "MHARNESS_MODELS_CONFIG",
  "MHARNESS_MODEL_PROVIDER",
  "MHARNESS_MODEL_NAME",
  "MHARNESS_MODEL_MAX_TOKENS",
  "MHARNESS_MODEL_TEMPERATURE",
  "MHARNESS_MODEL_REASONING_EFFORT",
  "MHARNESS_MODEL_STOP",
  "MHARNESS_MODEL_CONTEXT_WINDOW",
  "MHARNESS_MODEL_DEFAULT_OUTPUT_TOKENS",
  "TEST_PI_GATEWAY_KEY",
] as const;

function saveAndClearEnv(): () => void {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  return () => {
    for (const key of ENV_KEYS) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function writeSseReply(res: ServerResponse, content: string, reasoning?: string): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "gw-reasoner" };
  if (reasoning) {
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { reasoning_content: reasoning }, finish_reason: null }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

async function startMockGateway(
  handler: (req: CapturedRequest, res: ServerResponse, index: number) => void,
): Promise<MockGateway> {
  const requests: CapturedRequest[] = [];
  const server: Server = createServer((req, res) => {
    void readJsonBody(req).then((body) => {
      const captured: CapturedRequest = {
        url: req.url ?? "",
        authorization: req.headers.authorization,
        body,
      };
      const index = requests.length;
      requests.push(captured);
      handler(captured, res, index);
    }).catch((error: unknown) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(error) }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function waitForTurnEnd(
  app: Awaited<ReturnType<typeof createEventSessionApp>>,
  sessionId: string,
  turn: number,
) {
  for (let i = 0; i < 300; i++) {
    const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` });
    const records = rawSessionHistorySchema.parse(res.json()).records;
    if (records.some((record) => record.event.type === "turn/end" && record.event.data.turn === turn)) {
      return records;
    }
    await setTimeout(10);
  }
  throw new Error(`等待 turn ${turn} 结束超时`);
}

describe("pi-ai 服务端装配与端到端集成", () => {
  it("默认配置文件缺失且未设 MHARNESS_MODELS_CONFIG 时正常启动并回退 mock", async (t) => {
    const restoreEnv = saveAndClearEnv();
    const dir = await mkdtemp(join(tmpdir(), "mharness-pi-fallback-"));
    t.after(async () => {
      restoreEnv();
      await rm(dir, { recursive: true, force: true });
    });

    const missingConfig = join(dir, "non-existent-models.json");
    const app = await createEventSessionApp(join(dir, "events.sqlite"), false, undefined, {
      modelsConfigPath: missingConfig,
    });
    try {
      const { sessionId } = (await app.inject({ method: "POST", url: "/api/sessions" })).json() as { sessionId: string };
      const accepted = await app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/messages`,
        payload: { requestId: "req-1", content: [{ type: "text", text: "你好" }] },
      });
      assert.equal(accepted.statusCode, 202);
      const records = await waitForTurnEnd(app, sessionId, 1);
      const assistant = records.find((r) => r.event.type === "assistant/message")?.event;
      assert.ok(assistant?.type === "assistant/message");
      assert.equal(assistant.data.message.source.provider, "mock");
      assert.match(JSON.stringify(assistant.data.message.content), /模拟回答：你好/);
    } finally {
      await app.close();
    }
  });

  it("MHARNESS_MODELS_CONFIG 含保留路由（mock/deepseek）时在打开数据库前立即拒绝且不生成数据库或锁文件", async (t) => {
    const restoreEnv = saveAndClearEnv();
    const dir = await mkdtemp(join(tmpdir(), "mharness-pi-reserved-"));
    t.after(async () => {
      restoreEnv();
      await rm(dir, { recursive: true, force: true });
    });

    for (const reserved of ["mock", "deepseek"] as const) {
      const configPath = join(dir, `models-${reserved}.json`);
      const dbDir = await mkdtemp(join(dir, `db-${reserved}-`));
      await writeFile(
        configPath,
        JSON.stringify({
          providers: {
            [reserved]: {
              api: "openai-completions",
              baseUrl: "http://127.0.0.1:9999/v1",
              models: [{ id: "m1" }],
            },
          },
        }),
        "utf8",
      );

      process.env.MHARNESS_MODELS_CONFIG = configPath;
      await assert.rejects(
        () => createEventSessionApp(join(dbDir, "events.sqlite")),
        /保留路由|冲突/,
      );
      const createdFiles = await readdir(dbDir);
      assert.deepEqual(createdFiles, [], `配置被拒绝后不应在数据库目录 ${dbDir} 生成任何文件`);
    }
  });

  it("路由选择优先级：config.default 生效，环境变量（含 trim 判空）优先覆盖 config.default", async (t) => {
    const restoreEnv = saveAndClearEnv();
    const dir = await mkdtemp(join(tmpdir(), "mharness-pi-priority-"));
    const gateway = await startMockGateway((req, res) => {
      writeSseReply(res, `reply-from-${String(req.body.model)}`);
    });
    t.after(async () => {
      restoreEnv();
      await gateway.close();
      await rm(dir, { recursive: true, force: true });
    });

    const configPath = join(dir, "models.json");
    await writeFile(
      configPath,
      JSON.stringify({
        default: { provider: "gw", model: "model-a" },
        providers: {
          gw: {
            api: "openai-completions",
            baseUrl: gateway.baseUrl,
            apiKeyEnv: "TEST_PI_GATEWAY_KEY",
            models: [{ id: "model-a" }, { id: "model-b" }],
          },
        },
      }),
      "utf8",
    );
    process.env.TEST_PI_GATEWAY_KEY = "sk-priority-key";

    const app = await createEventSessionApp(join(dir, "events.sqlite"), false, undefined, {
      modelsConfigPath: configPath,
    });
    try {
      const { sessionId } = (await app.inject({ method: "POST", url: "/api/sessions" })).json() as { sessionId: string };

      // 1. 未设环境变量（含仅空白）-> 走 config.default (gw/model-a)
      process.env.MHARNESS_MODEL_PROVIDER = "   ";
      process.env.MHARNESS_MODEL_NAME = "   ";
      assert.equal(
        (await app.inject({
          method: "POST",
          url: `/api/sessions/${sessionId}/messages`,
          payload: { requestId: "p1", content: [{ type: "text", text: "first" }] },
        })).statusCode,
        202,
      );
      await waitForTurnEnd(app, sessionId, 1);
      assert.equal(gateway.requests.at(-1)?.body.model, "model-a");
      assert.equal(gateway.requests.at(-1)?.authorization, "Bearer sk-priority-key");

      // 2. 环境变量指定带首尾空白的 provider/model -> 优先覆盖为 gw/model-b
      process.env.MHARNESS_MODEL_PROVIDER = " gw ";
      process.env.MHARNESS_MODEL_NAME = " model-b ";
      assert.equal(
        (await app.inject({
          method: "POST",
          url: `/api/sessions/${sessionId}/messages`,
          payload: { requestId: "p2", content: [{ type: "text", text: "second" }] },
        })).statusCode,
        202,
      );
      await waitForTurnEnd(app, sessionId, 2);
      assert.equal(gateway.requests.at(-1)?.body.model, "model-b");

      // 3. 环境变量覆盖为 mock -> 回退内置 mock，不发往网关
      const beforeMockCalls = gateway.requests.length;
      process.env.MHARNESS_MODEL_PROVIDER = "mock";
      delete process.env.MHARNESS_MODEL_NAME;
      assert.equal(
        (await app.inject({
          method: "POST",
          url: `/api/sessions/${sessionId}/messages`,
          payload: { requestId: "p3", content: [{ type: "text", text: "third" }] },
        })).statusCode,
        202,
      );
      const records3 = await waitForTurnEnd(app, sessionId, 3);
      assert.equal(gateway.requests.length, beforeMockCalls);
      const turn3Assistant = records3.findLast((r) => r.event.type === "assistant/message")?.event;
      assert.ok(turn3Assistant?.type === "assistant/message");
      assert.equal(turn3Assistant.data.message.source.provider, "mock");
    } finally {
      await app.close();
    }
  });

  it("端到端 Turn 与 /compact 压缩摘要自动关闭推理（不再依赖 provider === deepseek 硬编码）", async (t) => {
    const restoreEnv = saveAndClearEnv();
    const dir = await mkdtemp(join(tmpdir(), "mharness-pi-compact-"));
    const gateway = await startMockGateway((req, res) => {
      const thinking = req.body.thinking as { type?: string } | undefined;
      if (thinking?.type === "enabled") {
        writeSseReply(res, "这是非常详细的业务回复内容。".repeat(40), "先深度思考");
      } else {
        writeSseReply(res, "这是关闭推理后的压缩摘要");
      }
    });
    t.after(async () => {
      restoreEnv();
      await gateway.close();
      await rm(dir, { recursive: true, force: true });
    });

    const configPath = join(dir, "models.json");
    await writeFile(
      configPath,
      JSON.stringify({
        default: { provider: "custom-gw", model: "gw-reasoner" },
        providers: {
          "custom-gw": {
            api: "openai-completions",
            baseUrl: gateway.baseUrl,
            apiKeyEnv: "TEST_PI_GATEWAY_KEY",
            reasoning: "high",
            compat: { thinkingFormat: "deepseek" },
            models: [
              {
                id: "gw-reasoner",
                contextWindow: 10_000,
                maxTokens: 2_048,
                reasoningEfforts: { none: null, high: "high" },
              },
            ],
          },
        },
      }),
      "utf8",
    );
    process.env.TEST_PI_GATEWAY_KEY = "sk-compact-key";

    const app = await createEventSessionApp(join(dir, "events.sqlite"), false, undefined, {
      modelsConfigPath: configPath,
    });
    try {
      const { sessionId } = (await app.inject({ method: "POST", url: "/api/sessions" })).json() as { sessionId: string };
      const accepted = await app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/messages`,
        payload: { requestId: "turn-1", content: [{ type: "text", text: "请详细分析这个复杂问题。".repeat(40) }] },
      });
      assert.equal(accepted.statusCode, 202);
      const records = await waitForTurnEnd(app, sessionId, 1);
      assert.deepEqual(records.at(-1)?.event.data, { turn: 1, reason: { kind: "completed" } });
      assert.equal(gateway.requests.length, 1);
      assert.deepEqual(gateway.requests[0]?.body.thinking, { type: "enabled" });

      // 触发 /compact：验证压缩摘要请求自动关闭推理（thinking: { type: "disabled" } 或未开启 enabled）
      const compactRes = await app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/compact`,
        payload: { compactionId: randomUUID() },
      });
      assert.equal(compactRes.statusCode, 200);
      assert.equal(gateway.requests.length, 2);
      assert.notDeepEqual(gateway.requests[1]?.body.thinking, { type: "enabled" });
      assert.deepEqual(gateway.requests[1]?.body.thinking, { type: "disabled" });

      const afterCompact = rawSessionHistorySchema.parse(
        (await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` })).json(),
      ).records;
      const summaryEvent = afterCompact.find((r) => r.event.type === "compaction/summary")?.event;
      assert.ok(summaryEvent?.type === "compaction/summary");
      assert.match(summaryEvent.data.summary, /这是关闭推理后的压缩摘要/);
    } finally {
      await app.close();
    }
  });

  it("端到端 CONTEXT_WINDOW_EXCEEDED 自动压缩并在同 Step 内重试成功完成 Turn", async (t) => {
    const restoreEnv = saveAndClearEnv();
    const dir = await mkdtemp(join(tmpdir(), "mharness-pi-overflow-"));
    const database = join(dir, "events.sqlite");
    const header = { sessionId: "pi-overflow-session", createdAt: 0 };

    // 预置一轮历史对话以便溢出后有可压缩内容
    const source = new Session(header);
    source.append({ type: "turn/start", data: { turn: 1 } });
    source.append({
      type: "user/message",
      surfaceOp: "append",
      data: {
        turn: 1,
        id: "u1",
        requestId: "u1",
        role: "user",
        source: { kind: "user" },
        content: [{ type: "text", text: "第一轮历史上下文".repeat(300) }],
      },
    });
    source.append({ type: "step/start", data: { turn: 1, step: 1 } });
    source.append({
      type: "assistant/message",
      surfaceOp: "append",
      data: {
        turn: 1,
        step: 1,
        message: {
          id: "a1",
          role: "assistant",
          source: { provider: "custom-gw", model: "gw-reasoner" },
          content: [{ type: "text", text: "第一轮历史答复".repeat(300) }],
        },
        finishReason: { kind: "stop" },
        stream: [],
        includeInModelContext: true,
      },
    });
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

    const gateway = await startMockGateway((_req, res, index) => {
      if (index === 0) {
        // 首次业务请求模拟上下文窗口超限 400
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "This model's maximum context length is 10000 tokens. context_length_exceeded",
              type: "invalid_request_error",
              code: "context_length_exceeded",
            },
          }),
        );
        return;
      }
      if (index === 1) {
        // 第二次请求为自动压缩摘要
        writeSseReply(res, "溢出后的历史压缩摘要");
        return;
      }
      // 第三次请求为同 Step 重试业务请求
      writeSseReply(res, "压缩恢复后的正式回答");
    });
    t.after(async () => {
      restoreEnv();
      await gateway.close();
      await rm(dir, { recursive: true, force: true });
    });

    const configPath = join(dir, "models.json");
    await writeFile(
      configPath,
      JSON.stringify({
        default: { provider: "custom-gw", model: "gw-reasoner" },
        providers: {
          "custom-gw": {
            api: "openai-completions",
            baseUrl: gateway.baseUrl,
            apiKeyEnv: "TEST_PI_GATEWAY_KEY",
            reasoning: "high",
            compat: { thinkingFormat: "deepseek" },
            models: [
              {
                id: "gw-reasoner",
                contextWindow: 100_000,
                maxTokens: 2_048,
                reasoningEfforts: { none: null, high: "high" },
              },
            ],
          },
        },
      }),
      "utf8",
    );
    process.env.TEST_PI_GATEWAY_KEY = "sk-overflow-key";

    const app = await createEventSessionApp(database, false, undefined, {
      modelsConfigPath: configPath,
    });
    try {
      const accepted = await app.inject({
        method: "POST",
        url: `/api/sessions/${header.sessionId}/messages`,
        payload: { requestId: "turn-2", content: [{ type: "text", text: "继续回答" }] },
      });
      assert.equal(accepted.statusCode, 202);
      const records = await waitForTurnEnd(app, header.sessionId, 2);
      assert.deepEqual(records.at(-1)?.event.data, { turn: 2, reason: { kind: "completed" } });
      assert.equal(gateway.requests.length, 3);
      // 摘要请求关闭推理
      assert.deepEqual(gateway.requests[1]?.body.thinking, { type: "disabled" });
      // 重试业务请求开启推理
      assert.deepEqual(gateway.requests[2]?.body.thinking, { type: "enabled" });

      const turn2Events = records.slice(source.snapshot().events.length).map((r) => r.event);
      assert.ok(turn2Events.some((e) => e.type === "compaction/summary"));
      const finalAssistant = turn2Events.findLast((e) => e.type === "assistant/message");
      assert.ok(finalAssistant?.type === "assistant/message");
      assert.match(JSON.stringify(finalAssistant.data.message.content), /压缩恢复后的正式回答/);
    } finally {
      await app.close();
    }
  });

  it("仓库示例配置 config/models.example.json 可通过 loadModelsConfig 严格校验", async () => {
    const examplePath = fileURLToPath(new URL("../../../config/models.example.json", import.meta.url));
    const loaded = await loadModelsConfig({ defaultPath: examplePath });
    assert.deepEqual(loaded.default, { provider: "deepseek-pi", model: "deepseek-v4-pro" });
    assert.equal(loaded.providers.has("openai"), true);
    assert.equal(loaded.providers.has("deepseek-pi"), true);
    assert.equal(loaded.providers.has("custom-gateway"), true);
  });

  it("回归：config.default 指向直连 deepseek 时 modelBudgets 键一致；仅设 MHARNESS_MODEL_NAME 覆盖默认模型；空白数值环境变量不变 0；缺模型或未知 provider 报错", async (t) => {
    const restoreEnv = saveAndClearEnv();
    const prevDeepSeekKey = process.env.DEEPSEEK_API_KEY;
    const dir = await mkdtemp(join(tmpdir(), "mharness-pi-regressions-"));
    const gateway = await startMockGateway((req, res) => {
      writeSseReply(res, `reply-${String(req.body.model)}`);
    });
    t.after(async () => {
      restoreEnv();
      if (prevDeepSeekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevDeepSeekKey;
      await gateway.close();
      await rm(dir, { recursive: true, force: true });
    });

    // 1. config.default 指向直连 deepseek（自定义模型名）+ MHARNESS_MODEL_CONTEXT_WINDOW=10000 时，modelBudgets 键一致触发 pre-step 压缩
    const dsConfigPath = join(dir, "models-ds.json");
    await writeFile(
      dsConfigPath,
      JSON.stringify({
        default: { provider: "deepseek", model: "deepseek-custom-budget" },
        providers: {},
      }),
      "utf8",
    );
    const dsDbPath = join(dir, "ds.sqlite");
    const dsHeader = { sessionId: "ds-default-budget", createdAt: 0 };
    const dsSeedSession = new Session(dsHeader);
    dsSeedSession.append({ type: "turn/start", data: { turn: 1 } });
    dsSeedSession.append({
      type: "user/message",
      surfaceOp: "append",
      data: {
        turn: 1,
        id: "u1",
        requestId: "u1",
        role: "user",
        source: { kind: "user" },
        content: [{ type: "text", text: "历史".repeat(19_000) }],
      },
    });
    dsSeedSession.append({ type: "step/start", data: { turn: 1, step: 1 } });
    dsSeedSession.append({
      type: "assistant/message",
      surfaceOp: "append",
      data: {
        turn: 1,
        step: 1,
        message: {
          id: "a1",
          role: "assistant",
          source: { provider: "deepseek", model: "deepseek-custom-budget" },
          content: [{ type: "text", text: "旧答复".repeat(2_250) }],
        },
        finishReason: { kind: "stop" },
        stream: [],
        includeInModelContext: true,
      },
    });
    dsSeedSession.append({ type: "step/end", data: { turn: 1, step: 1 } });
    dsSeedSession.append({ type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
    const dsSeed = await openTestSqlite(dsDbPath);
    try {
      const writer = await dsSeed.persistence.create(dsHeader);
      await writer.append(dsSeedSession.snapshot().events);
      await writer.close();
    } finally {
      await dsSeed.close();
    }

    process.env.DEEPSEEK_API_KEY = "sk-ds-test";
    process.env.MHARNESS_MODEL_CONTEXT_WINDOW = "10000";
    process.env.MHARNESS_MODEL_MAX_TOKENS = "128";
    const dsBodies: { model?: string; max_tokens?: number }[] = [];
    const dsApp = await createEventSessionApp(dsDbPath, false, undefined, {
      modelsConfigPath: dsConfigPath,
      modelFetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { model?: string; max_tokens?: number };
        dsBodies.push(body);
        const content = body.max_tokens === 8192 ? "压缩摘要" : "正式回答";
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      },
    });
    try {
      const accepted = await dsApp.inject({
        method: "POST",
        url: `/api/sessions/${dsHeader.sessionId}/messages`,
        payload: { requestId: "t2", content: [{ type: "text", text: "新问题" }] },
      });
      assert.equal(accepted.statusCode, 202);
      const records = await waitForTurnEnd(dsApp, dsHeader.sessionId, 2);
      assert.deepEqual(records.at(-1)?.event.data, { turn: 2, reason: { kind: "completed" } });
      // 命中 modelBudgets 后触发 pre-step 摘要 + 业务请求共 2 次，且 model 均为 deepseek-custom-budget
      assert.equal(dsBodies.length, 2);
      assert.equal(dsBodies[0]?.model, "deepseek-custom-budget");
      assert.equal(dsBodies[1]?.model, "deepseek-custom-budget");
    } finally {
      await dsApp.close();
    }

    delete process.env.MHARNESS_MODEL_CONTEXT_WINDOW;
    delete process.env.MHARNESS_MODEL_MAX_TOKENS;

    // 2. 仅设 MHARNESS_MODEL_NAME 覆盖 config.default.model，且空白 MHARNESS_MODEL_TEMPERATURE 不变成 0
    const gwConfigPath = join(dir, "models-gw.json");
    await writeFile(
      gwConfigPath,
      JSON.stringify({
        default: { provider: "gw-a", model: "model-a" },
        providers: {
          "gw-a": {
            api: "openai-completions",
            baseUrl: gateway.baseUrl,
            apiKeyEnv: "TEST_PI_GATEWAY_KEY",
            models: [{ id: "model-a" }, { id: "model-b" }],
          },
          "gw-b": {
            api: "openai-completions",
            baseUrl: gateway.baseUrl,
            apiKeyEnv: "TEST_PI_GATEWAY_KEY",
            models: [{ id: "model-c" }],
          },
        },
      }),
      "utf8",
    );
    process.env.TEST_PI_GATEWAY_KEY = "sk-gw-test";

    const gwApp = await createEventSessionApp(join(dir, "gw.sqlite"), false, undefined, {
      modelsConfigPath: gwConfigPath,
    });
    try {
      const { sessionId } = (await gwApp.inject({ method: "POST", url: "/api/sessions" })).json() as { sessionId: string };
      process.env.MHARNESS_MODEL_NAME = " model-b ";
      process.env.MHARNESS_MODEL_TEMPERATURE = "   ";
      process.env.MHARNESS_MODEL_MAX_TOKENS = "   ";
      assert.equal(
        (await gwApp.inject({
          method: "POST",
          url: `/api/sessions/${sessionId}/messages`,
          payload: { requestId: "r-override", content: [{ type: "text", text: "hi" }] },
        })).statusCode,
        202,
      );
      await waitForTurnEnd(gwApp, sessionId, 1);
      assert.equal(gateway.requests.at(-1)?.body.model, "model-b");
      assert.equal(gateway.requests.at(-1)?.body.temperature, undefined);

      // 3. MHARNESS_MODEL_PROVIDER 指向 pi-ai 路由 gw-b 但缺 MHARNESS_MODEL_NAME -> 失败不发请求
      const beforeErrCalls = gateway.requests.length;
      process.env.MHARNESS_MODEL_PROVIDER = "gw-b";
      delete process.env.MHARNESS_MODEL_NAME;
      assert.equal(
        (await gwApp.inject({
          method: "POST",
          url: `/api/sessions/${sessionId}/messages`,
          payload: { requestId: "r-no-model", content: [{ type: "text", text: "hi" }] },
        })).statusCode,
        202,
      );
      const recordsNoModel = await waitForTurnEnd(gwApp, sessionId, 2);
      assert.equal(recordsNoModel.at(-1)?.event.type, "turn/end");
      assert.equal((recordsNoModel.at(-1)?.event.data as { reason: { kind: string } }).reason.kind, "error");
      assert.equal(gateway.requests.length, beforeErrCalls);

      // 4. 未知 MHARNESS_MODEL_PROVIDER -> 失败不发请求
      process.env.MHARNESS_MODEL_PROVIDER = "unknown-provider";
      assert.equal(
        (await gwApp.inject({
          method: "POST",
          url: `/api/sessions/${sessionId}/messages`,
          payload: { requestId: "r-unknown-provider", content: [{ type: "text", text: "hi" }] },
        })).statusCode,
        202,
      );
      const recordsUnknown = await waitForTurnEnd(gwApp, sessionId, 3);
      assert.equal((recordsUnknown.at(-1)?.event.data as { reason: { kind: string } }).reason.kind, "error");
      assert.equal(gateway.requests.length, beforeErrCalls);
    } finally {
      await gwApp.close();
    }
  });
});
