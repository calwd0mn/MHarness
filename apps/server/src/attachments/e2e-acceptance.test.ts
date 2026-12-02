import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, it } from "node:test";
import { rawSessionHistorySchema } from "@mharness/session/contracts";
import { createEventSessionApp } from "../app.ts";
import { LocalAttachmentStore } from "./store.ts";

function makePng(width = 32, height = 24): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

interface CapturedGatewayRequest {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function writeOpenAiTextSse(res: ServerResponse, model: string, content: string): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const base = { id: "chatcmpl-e2e", object: "chat.completion.chunk", created: 1, model };
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeOpenAiToolCallSse(
  res: ServerResponse,
  model: string,
  callId: string,
  name: string,
  args: Record<string, unknown>,
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const base = { id: "chatcmpl-tool", object: "chat.completion.chunk", created: 1, model };
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

async function startMockGateway(
  handler: (req: CapturedGatewayRequest, res: ServerResponse, index: number) => void | Promise<void>,
) {
  const requests: CapturedGatewayRequest[] = [];
  const errors: string[] = [];
  const server: Server = createServer((req, res) => {
    void readJsonBody(req)
      .then(async (body) => {
        const captured: CapturedGatewayRequest = { url: req.url ?? "", body };
        const index = requests.length;
        requests.push(captured);
        await handler(captured, res, index);
      })
      .catch((error: unknown) => {
        errors.push(String(error));
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
        }
        res.end(JSON.stringify({ error: String(error) }));
      });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    errors,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

const ENV_KEYS = [
  "MHARNESS_MODELS_CONFIG",
  "MHARNESS_MODEL_PROVIDER",
  "MHARNESS_MODEL_NAME",
  "TEST_E2E_KEY",
] as const;

function saveAndClearEnv(): () => void {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  return () => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  };
}

async function writeModelsConfig(path: string, baseUrl: string, defaultModel: "vision-model" | "text-only-model") {
  await writeFile(
    path,
    JSON.stringify({
      default: { provider: "gw", model: defaultModel },
      providers: {
        gw: {
          api: "openai-completions",
          baseUrl,
          apiKeyEnv: "TEST_E2E_KEY",
          models: [
            { id: "vision-model", input: ["text", "image"], contextWindow: 64000, maxTokens: 4096 },
            { id: "text-only-model", input: ["text"], contextWindow: 64000, maxTokens: 4096 },
          ],
        },
      },
    }),
    "utf8",
  );
}

async function openSseCollector(url: string) {
  const streamController = new AbortController();
  const response = await fetch(url, {
    headers: { Accept: "text/event-stream" },
    signal: streamController.signal,
  });
  assert.equal(response.status, 200);
  assert.ok(response.body);

  const frames: unknown[] = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let streamEnded = false;

  const waitUntil = async (predicate: (collected: readonly unknown[]) => boolean, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(frames)) {
      if (streamEnded) {
        throw new Error(`SSE 流已提前结束，仍未满足等待条件（已收到 ${frames.length} 帧）`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`等待 SSE 帧超时，已收到 ${frames.length} 帧`);
      }
      const timerController = new AbortController();
      const timeoutPromise = delay(remaining, { timedOut: true as const }, { signal: timerController.signal })
        .catch(() => ({ timedOut: false as const }));
      const result = await Promise.race([
        reader.read().then((chunk) => ({ timedOut: false as const, chunk })),
        timeoutPromise,
      ]);
      timerController.abort();

      if (result.timedOut) {
        throw new Error(`等待 SSE 帧超时，已收到 ${frames.length} 帧`);
      }
      if (!("chunk" in result)) {
        continue;
      }
      const { chunk } = result;
      if (chunk.done) {
        streamEnded = true;
        break;
      }
      if (!chunk.value) continue;

      buffer += decoder.decode(chunk.value, { stream: true });
      let idx = buffer.indexOf("\n\n");
      while (idx >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLines = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim());
        if (dataLines.length > 0) {
          const raw = dataLines.join("\n");
          try {
            frames.push(JSON.parse(raw));
          } catch {
            /* 忽略非 JSON 心跳 */
          }
        }
        idx = buffer.indexOf("\n\n");
      }
    }
    if (!predicate(frames)) {
      throw new Error(`SSE 流已结束，但未满足等待条件（已收到 ${frames.length} 帧）`);
    }
    return frames;
  };

  return {
    frames,
    waitUntil,
    close: () => {
      streamController.abort();
      void reader.cancel().catch(() => {});
    },
  };
}

async function waitForHistoryCondition(
  baseUrl: string,
  sessionId: string,
  check: (records: ReturnType<typeof rawSessionHistorySchema.parse>["records"]) => boolean,
  timeoutMs = 8000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}`);
    assert.equal(res.status, 200);
    const parsed = rawSessionHistorySchema.parse(await res.json());
    if (check(parsed.records)) return parsed.records;
    await delay(25);
  }
  throw new Error(`等待会话 ${sessionId} 历史条件超时`);
}

describe("session-attachments 真实 HTTP/SSE/SQLite 全链路联合验收", () => {
  it("1. 欢迎态惰性上传闭环、真实 SSE follow 交付双轨块、会话授权读取与跨会话 404 隔离", async (t) => {
    const restoreEnv = saveAndClearEnv();
    process.env.MHARNESS_MODEL_PROVIDER = "mock";
    const dir = await mkdtemp(join(tmpdir(), "mharness-att-e2e-1-"));
    const dbPath = join(dir, "sessions.sqlite");
    const attDir = join(dir, "attachments");
    const app = await createEventSessionApp(dbPath, false, undefined, {
      attachmentStore: new LocalAttachmentStore({ rootDir: attDir }),
    });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    t.after(async () => {
      await app.close();
      restoreEnv();
      await rm(dir, { recursive: true, force: true });
    });

    const pngBytes = makePng(48, 36);
    const txtBytes = Buffer.from("hello attachment\nline 2\n", "utf8");

    // 欢迎态上传（无 sessionId）
    const imgUp = await fetch(`${baseUrl}/api/attachments?filename=${encodeURIComponent("首页.png")}`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: new Uint8Array(pngBytes),
    });
    assert.equal(imgUp.status, 201);
    const imgReceipt = (await imgUp.json()) as { receiptId: string; attachment: { attachmentId: string } };

    const fileUp = await fetch(`${baseUrl}/api/attachments?filename=${encodeURIComponent("说明.txt")}`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: new Uint8Array(txtBytes),
    });
    assert.equal(fileUp.status, 201);
    const fileReceipt = (await fileUp.json()) as { receiptId: string; attachment: { attachmentId: string } };

    // 建会话 A 与会话 B
    const s1 = ((await (await fetch(`${baseUrl}/api/sessions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as { sessionId: string }).sessionId;
    const s2 = ((await (await fetch(`${baseUrl}/api/sessions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as { sessionId: string }).sessionId;

    // 订阅真实 SSE follow 并等待初始 snapshot 帧就绪，避免依赖固定 sleep
    const sse = await openSseCollector(`${baseUrl}/api/sessions/${encodeURIComponent(s1)}/follow`);
    t.after(() => sse.close());
    await sse.waitUntil((frames) =>
      frames.some((f) => typeof f === "object" && f !== null && (f as { type?: string }).type === "snapshot"),
    );

    const promptRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(s1)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req-e2e-1",
        content: [
          { type: "attachment", receiptId: imgReceipt.receiptId },
          { type: "attachment", receiptId: fileReceipt.receiptId },
        ],
      }),
    });
    assert.equal(promptRes.status, 202);

    await sse.waitUntil(
      (frames) =>
        frames.some((f) => typeof f === "object" && f !== null && "event" in f && (f as { event?: { type?: string } }).event?.type === "agent/inbox/spliced") &&
        frames.some((f) => typeof f === "object" && f !== null && "event" in f && (f as { event?: { type?: string } }).event?.type === "user/message") &&
        frames.some((f) => typeof f === "object" && f !== null && "event" in f && (f as { event?: { type?: string } }).event?.type === "turn/end"),
    );
    sse.close();

    const events = sse.frames
      .filter((f): f is { event: { type: string; data: Record<string, unknown> } } => typeof f === "object" && f !== null && "event" in f)
      .map((f) => f.event);

    const enqueueEvt = events.find((e) => e.type === "agent/inbox/spliced" && e.data.kind === "enqueue");
    assert.ok(enqueueEvt, "SSE 应交付 agent/inbox/spliced enqueue 事件");
    const enqueueContent = (enqueueEvt.data.item as { content: Array<{ type: string }> }).content;
    assert.deepEqual(enqueueContent.map((b) => b.type), ["image", "file"]);

    const userEvt = events.find((e) => e.type === "user/message");
    assert.ok(userEvt, "SSE 应交付 user/message 事件");
    const userContent = userEvt.data.content as Array<{ type: string }>;
    assert.deepEqual(userContent.map((b) => b.type), ["image", "file"]);

    // 授权下载返回 200 与安全头
    const dlImg = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(s1)}/attachments/${encodeURIComponent(imgReceipt.attachment.attachmentId)}`);
    assert.equal(dlImg.status, 200);
    assert.equal(dlImg.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await dlImg.arrayBuffer()), pngBytes);

    const dlFile = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(s1)}/attachments/${encodeURIComponent(fileReceipt.attachment.attachmentId)}`);
    assert.equal(dlFile.status, 200);
    assert.equal(dlFile.headers.get("x-content-type-options"), "nosniff");
    assert.match(dlFile.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.deepEqual(Buffer.from(await dlFile.arrayBuffer()), txtBytes);

    // 他会话越权读取返回 404
    const crossImg = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(s2)}/attachments/${encodeURIComponent(imgReceipt.attachment.attachmentId)}`);
    assert.equal(crossImg.status, 404);
  });

  it("2. 运行中纯附件入队、步间引导、纯附件编辑拒绝 409 与丢响应同 requestId 幂等重试", async (t) => {
    const restoreEnv = saveAndClearEnv();
    process.env.TEST_E2E_KEY = "test-key";
    const dir = await mkdtemp(join(tmpdir(), "mharness-att-e2e-2-"));
    const dbPath = join(dir, "sessions.sqlite");
    const attDir = join(dir, "attachments");
    const configPath = join(dir, "models.json");

    let releaseFirstStep!: () => void;
    const firstStepEntered = new Promise<void>((resolve) => {
      releaseFirstStep = resolve;
    });
    let allowFirstStepFinish!: () => void;
    const firstStepGate = new Promise<void>((resolve) => {
      allowFirstStepFinish = resolve;
    });

    const gateway = await startMockGateway(async (req, res, idx) => {
      if (idx === 0) {
        releaseFirstStep();
        await firstStepGate;
      }
      writeOpenAiTextSse(res, String(req.body.model), `turn-reply-${idx}`);
    });
    await writeModelsConfig(configPath, gateway.baseUrl, "vision-model");

    const app = await createEventSessionApp(dbPath, false, undefined, {
      modelsConfigPath: configPath,
      attachmentStore: new LocalAttachmentStore({ rootDir: attDir }),
    });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    t.after(async () => {
      allowFirstStepFinish();
      await app.close();
      await gateway.close();
      restoreEnv();
      await rm(dir, { recursive: true, force: true });
    });

    const sessionId = ((await (await fetch(`${baseUrl}/api/sessions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as { sessionId: string }).sessionId;

    // 启动 Turn 1 并阻塞在模型请求中
    const firstRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: "req-turn1", content: [{ type: "text", text: "开始长任务" }] }),
    });
    assert.equal(firstRes.status, 202);
    await firstStepEntered;

    // 运行期间上传纯图片并入队
    const imgUp = await fetch(`${baseUrl}/api/attachments?sessionId=${encodeURIComponent(sessionId)}&filename=queued.png`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: new Uint8Array(makePng(20, 20)),
    });
    assert.equal(imgUp.status, 201);
    const { receiptId } = (await imgUp.json()) as { receiptId: string };

    const enqueueBody = JSON.stringify({
      requestId: "req-queued-img",
      content: [{ type: "attachment", receiptId }],
    });
    const enqueueRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: enqueueBody,
    });
    assert.equal(enqueueRes.status, 202);

    // 丢响应同 requestId + 已退休 receiptId 重试：幂等返回 202
    const retryRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: enqueueBody,
    });
    assert.equal(retryRes.status, 202);

    // 读取入队条目 ID
    const history = await waitForHistoryCondition(baseUrl, sessionId, (records) =>
      records.some((r) => r.event.type === "agent/inbox/spliced" && r.event.data.kind === "enqueue" && r.event.data.item.requestId === "req-queued-img"),
    );
    const queuedEvt = history.find((r) => r.event.type === "agent/inbox/spliced" && r.event.data.kind === "enqueue" && r.event.data.item.requestId === "req-queued-img")!;
    assert.equal(queuedEvt.event.type, "agent/inbox/spliced");
    assert.equal(queuedEvt.event.data.kind, "enqueue");
    const itemId = queuedEvt.event.data.item.id;

    // 纯附件 edit 必须返回 409 inbox/edit-unsupported
    const editRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(itemId)}/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operationId: "op-edit-pure", action: "edit", text: "强行改字" }),
    });
    assert.equal(editRes.status, 409);
    const editErr = (await editRes.json()) as { code?: string; error?: { code?: string } };
    assert.equal(editErr.code ?? editErr.error?.code, "inbox/edit-unsupported");

    // steer 步间引导生效
    const steerRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(itemId)}/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operationId: "op-steer-pure", action: "steer" }),
    });
    assert.equal(steerRes.status, 202);

    // 放行 Turn 1，确认步间引导被 next-step 领取、落盘为含图 user/message，且后续模型步骤真实收到该图片
    allowFirstStepFinish();
    const settled = await waitForHistoryCondition(baseUrl, sessionId, (records) =>
      records.some((r) => r.event.type === "agent/inbox/spliced" && r.event.data.kind === "steer" && r.event.data.itemId === itemId) &&
      records.some((r) => r.event.type === "agent/inbox/spliced" && r.event.data.kind === "claim" && r.event.data.queue === "next-step" && r.event.data.itemIds.includes(itemId)) &&
      records.some((r) => r.event.type === "turn/end"),
    );
    assert.ok(settled.some((r) => r.event.type === "agent/inbox/spliced" && r.event.data.kind === "steer" && r.event.data.itemId === itemId));
    assert.ok(
      settled.some(
        (r) =>
          r.event.type === "agent/inbox/spliced" &&
          r.event.data.kind === "claim" &&
          r.event.data.queue === "next-step" &&
          r.event.data.itemIds.includes(itemId),
      ),
      "steer 条目应由 next-step 队列领取",
    );
    const steeredUserMsg = settled.find(
      (r) =>
        r.event.type === "user/message" &&
        r.event.data.source.kind === "user" &&
        "requestId" in r.event.data &&
        r.event.data.requestId === "req-queued-img",
    );
    assert.ok(steeredUserMsg && steeredUserMsg.event.type === "user/message", "应存在步间引导对应的 user/message");
    assert.equal(steeredUserMsg.event.data.content.some((b) => b.type === "image"), true, "步间引导 user/message 应包含 image 块");

    assert.ok(gateway.requests.length >= 2, `期望模型至少收到 2 步请求，实际 ${gateway.requests.length}`);
    const step2MessagesJson = JSON.stringify(gateway.requests[1]!.body.messages);
    assert.match(step2MessagesJson, /image_url|data:image\/png;base64/, "步间引导后的模型请求应包含被引导的图片载荷");
  });

  it("3. 视觉路由前置拒绝新图（400 attachment/image-unsupported 且不落盘）与历史图片切纯文本路由降级", async (t) => {
    const restoreEnv = saveAndClearEnv();
    process.env.TEST_E2E_KEY = "test-key";
    const dir = await mkdtemp(join(tmpdir(), "mharness-att-e2e-3-"));
    const dbPath = join(dir, "sessions.sqlite");
    const attDir = join(dir, "attachments");
    const configPath = join(dir, "models.json");

    const gateway = await startMockGateway((req, res) => {
      writeOpenAiTextSse(res, String(req.body.model), "ok");
    });

    t.after(async () => {
      await gateway.close();
      restoreEnv();
      await rm(dir, { recursive: true, force: true });
    });

    // 阶段 A：视觉模型路由写入历史图片
    await writeModelsConfig(configPath, gateway.baseUrl, "vision-model");
    const visionApp = await createEventSessionApp(dbPath, false, undefined, {
      modelsConfigPath: configPath,
      attachmentStore: new LocalAttachmentStore({ rootDir: attDir }),
    });
    const visionUrl = await visionApp.listen({ port: 0, host: "127.0.0.1" });
    let sessionId: string;
    try {
      sessionId = ((await (await fetch(`${visionUrl}/api/sessions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as { sessionId: string }).sessionId;
      const imgUp = await fetch(`${visionUrl}/api/attachments?sessionId=${encodeURIComponent(sessionId)}&filename=hist.png`, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: new Uint8Array(makePng(16, 16)),
      });
      assert.equal(imgUp.status, 201);
      const { receiptId } = (await imgUp.json()) as { receiptId: string };

      const p1 = await fetch(`${visionUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: "req-vision-1",
          content: [{ type: "text", text: "看历史图" }, { type: "attachment", receiptId }],
        }),
      });
      assert.equal(p1.status, 202);
      await waitForHistoryCondition(visionUrl, sessionId, (records) =>
        records.some((r) => r.event.type === "turn/end" && r.event.data.turn === 1),
      );
    } finally {
      await visionApp.close();
    }

    // 阶段 B：切换纯文本路由重启
    await writeModelsConfig(configPath, gateway.baseUrl, "text-only-model");
    const textApp = await createEventSessionApp(dbPath, false, undefined, {
      modelsConfigPath: configPath,
      attachmentStore: new LocalAttachmentStore({ rootDir: attDir }),
    });
    const textUrl = await textApp.listen({ port: 0, host: "127.0.0.1" });
    try {
      const beforeHistory = rawSessionHistorySchema.parse(
        await (await fetch(`${textUrl}/api/sessions/${encodeURIComponent(sessionId)}`)).json(),
      );
      const countBefore = beforeHistory.records.length;

      // 新图提交被前置拒绝 400 attachment/image-unsupported 且不落盘
      const newImgUp = await fetch(`${textUrl}/api/attachments?sessionId=${encodeURIComponent(sessionId)}&filename=reject.png`, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: new Uint8Array(makePng(10, 10)),
      });
      assert.equal(newImgUp.status, 201);
      const { receiptId: rejectReceipt } = (await newImgUp.json()) as { receiptId: string };

      const rejected = await fetch(`${textUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: "req-text-reject-img",
          content: [{ type: "attachment", receiptId: rejectReceipt }],
        }),
      });
      assert.equal(rejected.status, 400);
      const errBody = (await rejected.json()) as { code?: string; error?: { code?: string } };
      assert.equal(errBody.code ?? errBody.error?.code, "attachment/image-unsupported");

      const afterReject = rawSessionHistorySchema.parse(
        await (await fetch(`${textUrl}/api/sessions/${encodeURIComponent(sessionId)}`)).json(),
      );
      assert.equal(afterReject.records.length, countBefore, "被拒绝的带图提交不得写入任何会话事件");

      // 纯文本追问在含历史图的会话中正常降级占位继续对话
      const followUp = await fetch(`${textUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: "req-text-followup",
          content: [{ type: "text", text: "纯文本继续问" }],
        }),
      });
      assert.equal(followUp.status, 202);
      await waitForHistoryCondition(textUrl, sessionId, (records) =>
        records.some((r) => r.event.type === "turn/end" && r.event.data.turn === 2),
      );

      const lastReq = gateway.requests.at(-1)!;
      assert.equal(lastReq.body.model, "text-only-model");
      const serialized = JSON.stringify(lastReq.body.messages);
      assert.doesNotMatch(serialized, /image_url|data:image\/png/);
      assert.match(serialized, /hist\.png|图片/);
    } finally {
      await textApp.close();
    }
  });

  it("4. read_attachment 真实分页读取超 32 KiB 文本附件（不丢行免审批）与跨会话越权拒绝", async (t) => {
    const restoreEnv = saveAndClearEnv();
    process.env.TEST_E2E_KEY = "test-key";
    const dir = await mkdtemp(join(tmpdir(), "mharness-att-e2e-4-"));
    const dbPath = join(dir, "sessions.sqlite");
    const attDir = join(dir, "attachments");
    const configPath = join(dir, "models.json");

    let fileAId = "";
    let fileBId = "";
    let firstPageEndLine = 0;
    let sessionAStep = 0;

    const gateway = await startMockGateway((req, res) => {
      const messages = (req.body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
      const serialized = JSON.stringify(messages);
      if (!serialized.includes("请分页读取大日志")) {
        writeOpenAiTextSse(res, "text-only-model", "session-b-ok");
        return;
      }
      const step = sessionAStep++;
      if (step === 0) {
        writeOpenAiToolCallSse(res, "text-only-model", "call-1", "read_attachment", {
          attachmentId: fileAId,
          startLine: 1,
          maxLines: 500,
        });
        return;
      }
      if (step === 1) {
        const lastTool = messages.findLast((m) => m.role === "tool");
        const rawToolContent = typeof lastTool?.content === "string"
          ? lastTool.content
          : Array.isArray(lastTool?.content)
            ? (lastTool.content as Array<{ text?: string }>).map((b) => b.text ?? "").join("")
            : "";
        // 超 32 KiB 文本工具输出进入模型视图时可能被中段裁剪，从头部元数据字段提取 returnedEndLine 发起下一页读取。
        const endMatch = /returnedEndLine\\?"\s*:\s*(\d+)/.exec(rawToolContent);
        assert.ok(endMatch, `未在工具输出头部找到 returnedEndLine: ${rawToolContent.slice(0, 200)}`);
        firstPageEndLine = Number(endMatch[1]);
        assert.ok(firstPageEndLine > 1 && firstPageEndLine < 600);

        writeOpenAiToolCallSse(res, "text-only-model", "call-2", "read_attachment", {
          attachmentId: fileAId,
          startLine: firstPageEndLine + 1,
          maxLines: 500,
        });
        return;
      }
      if (step === 2) {
        writeOpenAiToolCallSse(res, "text-only-model", "call-3", "read_attachment", {
          attachmentId: fileBId,
          startLine: 1,
          maxLines: 10,
        });
        return;
      }
      writeOpenAiTextSse(res, "text-only-model", "分页与越权测试完成");
    });

    await writeModelsConfig(configPath, gateway.baseUrl, "text-only-model");
    const app = await createEventSessionApp(dbPath, false, undefined, {
      modelsConfigPath: configPath,
      attachmentStore: new LocalAttachmentStore({ rootDir: attDir }),
    });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    t.after(async () => {
      await app.close();
      await gateway.close();
      restoreEnv();
      await rm(dir, { recursive: true, force: true });
    });

    const sessionA = ((await (await fetch(`${baseUrl}/api/sessions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as { sessionId: string }).sessionId;
    const sessionB = ((await (await fetch(`${baseUrl}/api/sessions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as { sessionId: string }).sessionId;

    // 构造 > 32 KiB 的 600 行文本
    const lines = Array.from({ length: 600 }, (_, i) => `LINE-${String(i + 1).padStart(4, "0")}: ${"x".repeat(64)}`);
    const bigText = Buffer.from(lines.join("\n"), "utf8");
    assert.ok(bigText.byteLength > 32 * 1024);

    const upA = await fetch(`${baseUrl}/api/attachments?sessionId=${encodeURIComponent(sessionA)}&filename=big.log`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: new Uint8Array(bigText),
    });
    const resA = (await upA.json()) as { receiptId: string; attachment: { attachmentId: string } };
    fileAId = resA.attachment.attachmentId;

    const upB = await fetch(`${baseUrl}/api/attachments?sessionId=${encodeURIComponent(sessionB)}&filename=secret.txt`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: new Uint8Array(Buffer.from("secret of session B\n", "utf8")),
    });
    const resB = (await upB.json()) as { receiptId: string; attachment: { attachmentId: string } };
    fileBId = resB.attachment.attachmentId;

    // 把 fileB 绑定进 sessionB
    await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionB)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: "req-b", content: [{ type: "attachment", receiptId: resB.receiptId }] }),
    });
    await waitForHistoryCondition(baseUrl, sessionB, (records) => records.some((r) => r.event.type === "turn/end"));

    // 重置 gateway index：只关心 sessionA 的 4 次调用，因此先记录前序请求数
    const startIdx = gateway.requests.length;
    // 为 sessionA 发起带大文件的请求
    const msgA = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionA)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req-a-big",
        content: [{ type: "text", text: "请分页读取大日志" }, { type: "attachment", receiptId: resA.receiptId }],
      }),
    });
    assert.equal(msgA.status, 202);

    const recordsA = await waitForHistoryCondition(baseUrl, sessionA, (records) =>
      records.some((r) => r.event.type === "turn/end" && r.event.data.turn === 1),
    );

    // 验证无审批请求
    assert.equal(recordsA.some((r) => r.event.type === "approval/asked"), false);

    // 检查三次 tool/result：无缝续行 + 越权拒绝
    const findToolResultBlock = (records: typeof recordsA, callId: string) => {
      for (const r of records) {
        if (r.event.type !== "tool/result") continue;
        for (const block of r.event.data.message.content) {
          if (block.type === "tool-result" && block.toolCallId === callId) {
            return block;
          }
        }
      }
      return undefined;
    };

    const page1Block = findToolResultBlock(recordsA, "call-1");
    const page2Block = findToolResultBlock(recordsA, "call-2");
    const crossBlock = findToolResultBlock(recordsA, "call-3");
    assert.ok(page1Block && !page1Block.isError, `missing or failed call-1 (startIdx=${startIdx})`);
    assert.ok(
      page2Block && !page2Block.isError,
      `missing or failed call-2; reqs=${gateway.requests.length}, step=${sessionAStep}, errors=${JSON.stringify(gateway.errors)}`,
    );
    assert.ok(crossBlock, "missing call-3");

    const extractToolText = (content: readonly unknown[]): string =>
      content
        .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")
        .map((b) => b.text)
        .join("");

    const p1Text = extractToolText(page1Block.content);
    const p2Text = extractToolText(page2Block.content);
    const p1Json = JSON.parse(p1Text) as { content: string; returnedStartLine: number; returnedEndLine: number };
    const p2Json = JSON.parse(p2Text) as { content: string; returnedStartLine: number; returnedEndLine: number };
    assert.equal(p2Json.returnedStartLine, p1Json.returnedEndLine + 1);
    assert.ok(p1Json.content.includes(`LINE-${String(p1Json.returnedEndLine).padStart(4, "0")}`));
    assert.ok(p2Json.content.includes(`LINE-${String(p2Json.returnedStartLine).padStart(4, "0")}`));

    assert.equal(crossBlock.isError, true);
  });

  it("5. Fork 共享授权与只读工具无重复副本、Compaction 检查点纯文本、Export 轻量 JSONL 不含 base64", async (t) => {
    const restoreEnv = saveAndClearEnv();
    process.env.TEST_E2E_KEY = "test-key";
    const dir = await mkdtemp(join(tmpdir(), "mharness-att-e2e-5-"));
    const dbPath = join(dir, "sessions.sqlite");
    const attDir = join(dir, "attachments");
    const configPath = join(dir, "models.json");

    let childReadCallDone = false;
    let sharedFileId = "";

    const gateway = await startMockGateway((req, res) => {
      const serialized = JSON.stringify(req.body.messages ?? []);
      if (serialized.includes("子会话读取继承文件") && !childReadCallDone) {
        childReadCallDone = true;
        writeOpenAiToolCallSse(res, "vision-model", "call-fork-read", "read_attachment", {
          attachmentId: sharedFileId,
          startLine: 1,
          maxLines: 10,
        });
        return;
      }
      writeOpenAiTextSse(res, "vision-model", "已完成处理");
    });

    await writeModelsConfig(configPath, gateway.baseUrl, "vision-model");
    const app = await createEventSessionApp(dbPath, false, undefined, {
      modelsConfigPath: configPath,
      attachmentStore: new LocalAttachmentStore({ rootDir: attDir }),
    });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    t.after(async () => {
      await app.close();
      await gateway.close();
      restoreEnv();
      await rm(dir, { recursive: true, force: true });
    });

    const parentId = ((await (await fetch(`${baseUrl}/api/sessions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json()) as { sessionId: string }).sessionId;
    const pngBytes = makePng(24, 24);
    const fileBytes = Buffer.from("inherited line 1\ninherited line 2\n", "utf8");

    const imgUp = await fetch(`${baseUrl}/api/attachments?sessionId=${encodeURIComponent(parentId)}&filename=parent.png`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: new Uint8Array(pngBytes),
    });
    const imgRes = (await imgUp.json()) as { receiptId: string; attachment: { attachmentId: string } };

    const fileUp = await fetch(`${baseUrl}/api/attachments?sessionId=${encodeURIComponent(parentId)}&filename=parent.txt`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: new Uint8Array(fileBytes),
    });
    const fileRes = (await fileUp.json()) as { receiptId: string; attachment: { attachmentId: string } };
    sharedFileId = fileRes.attachment.attachmentId;

    await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(parentId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req-parent-1",
        content: [
          { type: "text", text: "父会话带图和文件" },
          { type: "attachment", receiptId: imgRes.receiptId },
          { type: "attachment", receiptId: fileRes.receiptId },
        ],
      }),
    });
    await waitForHistoryCondition(baseUrl, parentId, (records) => records.some((r) => r.event.type === "turn/end" && r.event.data.turn === 1));

    // Fork 子会话
    const commands = app.getDecorator<import("../commands.ts").SessionCommandController>("sessionCommands");
    const { sessionId: childId } = await commands.fork({ sessionId: parentId });

    // 子会话共享 HTTP 只读授权，且磁盘仅 1 份对象
    const childImgDl = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(childId)}/attachments/${encodeURIComponent(imgRes.attachment.attachmentId)}`);
    assert.equal(childImgDl.status, 200);
    assert.deepEqual(Buffer.from(await childImgDl.arrayBuffer()), pngBytes);

    const imgHex = imgRes.attachment.attachmentId.slice("sha256:".length);
    const bucketFiles = await readdir(join(attDir, "v1", "objects", imgHex.slice(0, 2)));
    assert.equal(bucketFiles.filter((f) => f === imgHex).length, 1);

    // 子会话调用 read_attachment 可读取父会话继承文件
    await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(childId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req-child-read",
        content: [{ type: "text", text: "子会话读取继承文件" }],
      }),
    });
    const childRecords = await waitForHistoryCondition(baseUrl, childId, (records) =>
      records.some(
        (r) =>
          r.event.type === "tool/result" &&
          r.event.data.message.content.some((b) => b.type === "tool-result" && b.toolCallId === "call-fork-read"),
      ) &&
      records.some((r) => r.event.type === "turn/end" && r.event.data.turn === 2),
    );
    let forkReadBlock: { isError: boolean; content: readonly unknown[] } | undefined;
    for (const r of childRecords) {
      if (r.event.type !== "tool/result") continue;
      for (const b of r.event.data.message.content) {
        if (b.type === "tool-result" && b.toolCallId === "call-fork-read") {
          forkReadBlock = b;
        }
      }
    }
    assert.ok(forkReadBlock);
    assert.equal(forkReadBlock.isError, false);
    const forkReadText = forkReadBlock.content
      .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")
      .map((b) => b.text)
      .join("");
    assert.match(forkReadText, /inherited line 1/);

    // 追加第二轮纯文本对话，确保 Compaction 拥有可折叠的含图前缀
    await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(parentId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req-parent-2",
        content: [{ type: "text", text: "第二轮普通文本追问" }],
      }),
    });
    await waitForHistoryCondition(baseUrl, parentId, (records) => records.some((r) => r.event.type === "turn/end" && r.event.data.turn === 2));

    // Compaction 折叠含图前缀后检查点仅纯文本，且后续轮次不再重发被折叠旧图
    const compactRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(parentId)}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ compactionId: randomUUID() }),
    });
    assert.equal(compactRes.status, 200);
    const compactBody = (await compactRes.json()) as { status?: string };
    assert.equal(compactBody.status, "succeeded", "Compaction 应成功折叠含图前缀");

    const parentAfterCompact = rawSessionHistorySchema.parse(
      await (await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(parentId)}`)).json(),
    );
    const summaryEvt = parentAfterCompact.records.find((r) => r.event.type === "compaction/summary");
    assert.ok(summaryEvt && summaryEvt.event.type === "compaction/summary", "应写入 compaction/summary 事件");
    assert.equal(typeof summaryEvt.event.data.summary, "string");
    assert.doesNotMatch(summaryEvt.event.data.summary, /data:image\/png;base64/);

    const replaceUserEvt = parentAfterCompact.records.find(
      (r) =>
        r.event.type === "user/message" &&
        typeof r.event.surfaceOp === "object" &&
        r.event.surfaceOp !== null &&
        r.event.surfaceOp.op === "replace",
    );
    assert.ok(replaceUserEvt && replaceUserEvt.event.type === "user/message", "应存在检查点替换 user/message");
    assert.equal(
      replaceUserEvt.event.data.content.every((block) => block.type === "text"),
      true,
      "Compaction 检查点替换消息必须仅含纯文本块",
    );

    // 压缩后再发一轮新消息，验证模型请求中不再重发被折叠前缀中的旧图
    const afterCompactCount = gateway.requests.length;
    const turn3Res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(parentId)}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req-parent-after-compact",
        content: [{ type: "text", text: "压缩后的新一轮提问" }],
      }),
    });
    assert.equal(turn3Res.status, 202);
    await waitForHistoryCondition(baseUrl, parentId, (records) =>
      records.some((r) => r.event.type === "turn/end" && r.event.data.turn === 3),
    );
    assert.ok(gateway.requests.length > afterCompactCount);
    const turn3MessagesJson = JSON.stringify(gateway.requests.at(-1)!.body.messages);
    assert.doesNotMatch(turn3MessagesJson, /image_url|data:image\/png;base64/, "压缩后新轮次不应再向视觉模型重发被折叠的旧图");

    // Export 轻量 JSONL 不含 base64 / 二进制
    const exportRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(parentId)}/export`);
    assert.equal(exportRes.status, 200);
    const exportText = await exportRes.text();
    assert.match(exportText, new RegExp(imgRes.attachment.attachmentId));
    assert.match(exportText, new RegExp(fileRes.attachment.attachmentId));
    assert.doesNotMatch(exportText, /data:image\/|base64/);
  });
});
