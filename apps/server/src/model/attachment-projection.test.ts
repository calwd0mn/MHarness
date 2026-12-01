import assert from "node:assert/strict";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context as PiContext,
  Model,
  Provider,
} from "@earendil-works/pi-ai";
import { Session } from "@mharness/session/server";
import { LocalAttachmentStore } from "../attachments/store.ts";
import { LlmError, type ModelRequest } from "./adapter.ts";
import { createDeepSeekAdapter } from "./providers/deepseek.ts";
import { createPiAiAdapter } from "./providers/pi-ai/adapter.ts";
import type { ResolvedPiAiProviderProfile } from "./providers/pi-ai/config.ts";
import {
  formatFileAttachmentHandle,
  formatOmittedImagePlaceholder,
  projectModelMessages,
  routeSupportsImages,
} from "./request-projection.ts";
import type { PreparedModel } from "./runtime.ts";
import { estimateSurfaceMessageTokens } from "./token-meter.ts";

const samplePng = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10,
]);

const sampleImageRef = {
  attachmentId: `sha256:${"a".repeat(64)}`,
  mediaType: "image/png" as const,
  bytes: samplePng.byteLength,
  width: 16,
  height: 16,
  name: "diagram.png",
};

const sampleFileRef = {
  attachmentId: `sha256:${"b".repeat(64)}`,
  name: "spec.md",
  bytes: 512,
  mediaType: "text/markdown",
};

function makeUserSurfaceMessage(content: Extract<ReturnType<Session["deriveMessages"]>[number], { role: "user"; source: { kind: "user" } }>["content"]) {
  const session = new Session({ sessionId: "s-proj", createdAt: 100 });
  session.append({
    type: "user/message",
    surfaceOp: "append",
    data: {
      id: "m1",
      role: "user",
      turn: 1,
      requestId: "r1",
      source: { kind: "user" },
      content,
    },
  });
  return session.deriveMessages()[0]!;
}

test("formatFileAttachmentHandle 与 projectModelMessages 按视觉/纯文本路由执行双轨投影", () => {
  const handle = formatFileAttachmentHandle(sampleFileRef);
  assert.equal(handle.includes("\n"), false);
  assert.match(handle, new RegExp(sampleFileRef.attachmentId));
  assert.match(handle, /spec\.md/);
  assert.match(handle, /512/);
  assert.match(handle, /read_attachment/);

  assert.equal(routeSupportsImages(["text", "image"]), true);
  assert.equal(routeSupportsImages(undefined), true);
  assert.equal(routeSupportsImages(["text"]), false);

  const msg = makeUserSurfaceMessage([
    { type: "text", text: "请看图和文档" },
    { type: "image", attachment: sampleImageRef },
    { type: "file", attachment: sampleFileRef },
  ]);

  // 视觉路由：保留 ImageBlock，无条件投影 FileBlock 为 handle 文本
  const visionProjected = projectModelMessages([msg], { supportsImages: true });
  assert.equal(visionProjected.length, 1);
  const visionUser = visionProjected[0]!;
  assert.equal(visionUser.role, "user");
  assert.ok(visionUser.parts);
  assert.equal(visionUser.parts.length, 3);
  assert.deepEqual(visionUser.parts[0], { type: "text", text: "请看图和文档" });
  assert.equal(visionUser.parts[1]?.type, "image");
  assert.deepEqual(visionUser.parts[2], { type: "text", text: handle });

  // 纯文本路由：历史 ImageBlock 降级为确定性占位文本，不修改原 SurfaceMessage
  const textOnlyProjected = projectModelMessages([msg], { supportsImages: false });
  const textUser = textOnlyProjected[0]!;
  assert.equal(textUser.role, "user");
  const placeholder = formatOmittedImagePlaceholder(sampleImageRef);
  assert.match(placeholder, new RegExp(sampleImageRef.attachmentId));
  assert.equal(textUser.parts?.some((p) => p.type === "image"), false);
  assert.equal(textUser.text.includes(placeholder), true);
  assert.equal(textUser.text.includes(handle), true);
  // 原 SurfaceMessage 未被修改
  assert.equal(msg.role === "user" && msg.source.kind === "user" && msg.content[1]?.type === "image", true);
});

test("pi-ai adapter 异步加载校验图片字节交付 ImageContent；缺失或损坏时显式报错", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "mharness-piai-img-"));
  const store = new LocalAttachmentStore({ rootDir });
  try {
    const saved = await store.putStream(Readable.from([samplePng]));
    const imageRef = { ...sampleImageRef, attachmentId: saved.attachmentId, bytes: saved.bytes };

    const capturedContexts: PiContext[] = [];
    const model: Model<Api> = {
      id: "vision-1",
      name: "Vision 1",
      api: "openai-completions",
      provider: "custom",
      baseUrl: "https://example.test/v1",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
      thinkingLevelMap: { minimal: null, low: null, medium: null, high: null, xhigh: null, max: null },
    };
    const piProvider: Provider = {
      id: "custom",
      name: "Custom Provider",
      baseUrl: "https://example.test/v1",
      auth: {
        apiKey: {
          name: "Custom",
          resolve: () => Promise.resolve({ auth: {}, source: "test" }),
        },
      },
      getModels: () => [model],
      stream: () => { throw new Error("unused"); },
      streamSimple: (_model, context) => {
        capturedContexts.push(context);
        const msg: AssistantMessage = {
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          api: "openai-completions",
          provider: "custom",
          model: "vision-1",
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: 0,
        };
        const iterable = (async function* (): AsyncGenerator<AssistantMessageEvent> {
          yield { type: "start", partial: msg };
          yield { type: "text_start", contentIndex: 0, partial: msg };
          yield { type: "text_delta", contentIndex: 0, delta: "ok", partial: msg };
          yield { type: "text_end", contentIndex: 0, content: "ok", partial: msg };
          yield { type: "done", reason: "stop", message: msg };
        })();
        return {
          [Symbol.asyncIterator]: () => iterable[Symbol.asyncIterator](),
          result: () => Promise.resolve(msg),
        } as unknown as AssistantMessageEventStream;
      },
    };
    const profile: ResolvedPiAiProviderProfile = {
      provider: "custom",
      catalogProvider: "custom",
      displayName: "Custom Provider",
      piProvider,
      configuredMaxTokens: new Map(),
    };
    const adapter = createPiAiAdapter("custom", {
      profiles: () => new Map([["custom", profile]]),
      attachmentStore: store,
    });

    const msg = makeUserSurfaceMessage([
      { type: "text", text: "describe:" },
      { type: "image", attachment: imageRef },
    ]);
    const request: ModelRequest = {
      route: { provider: "custom", model: "vision-1" },
      effectiveParams: {},
      timeouts: { requestTimeoutMs: 5_000, idleTimeoutMs: 5_000 },
      systemPrompt: "sys",
      tools: [],
      messages: projectModelMessages([msg], { supportsImages: true }),
    };

    const chunks = [];
    for await (const chunk of adapter.generate(request, new AbortController().signal)) {
      chunks.push(chunk);
    }
    assert.equal(capturedContexts.length, 1);
    const piUserMsg = capturedContexts[0]!.messages[0]!;
    assert.equal(piUserMsg.role, "user");
    assert.ok(Array.isArray(piUserMsg.content));
    assert.equal(piUserMsg.content.length, 2);
    assert.deepEqual(piUserMsg.content[0], { type: "text", text: "describe:" });
    assert.deepEqual(piUserMsg.content[1], {
      type: "image",
      mimeType: "image/png",
      data: samplePng.toString("base64"),
    });

    // 篡改磁盘对象，应显式失败
    const hex = saved.attachmentId.slice("sha256:".length);
    const objPath = join(rootDir, "v1", "objects", hex.slice(0, 2), hex);
    await writeFile(objPath, Buffer.alloc(samplePng.byteLength, 0xff));
    await assert.rejects(async () => {
      for await (const _chunk of adapter.generate(request, new AbortController().signal)) {
        // consume
      }
    }, LlmError);

    // 删除磁盘对象，应显式失败
    await unlink(objPath);
    await assert.rejects(async () => {
      for await (const _chunk of adapter.generate(request, new AbortController().signal)) {
        // consume
      }
    }, LlmError);

    // m5 回归：读取图片失败且 signal 在读取期间已取消时，归类为 LlmError("ABORTED")
    const abortController = new AbortController();
    const abortingAdapter = createPiAiAdapter("custom", {
      profiles: () => new Map([["custom", profile]]),
      attachmentStore: {
        putStream: () => { throw new Error("unused"); },
        has: () => Promise.resolve(false),
        readStream: () => { throw new Error("unused"); },
        readBuffer: async () => {
          abortController.abort(new Error("user cancelled"));
          throw new Error("read aborted");
        },
      },
    });
    await assert.rejects(
      async () => {
        for await (const _chunk of abortingAdapter.generate(request, abortController.signal)) {
          // consume
        }
      },
      (err: unknown) => err instanceof LlmError && err.code === "ABORTED",
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("deepseek adapter 收到保留的 image part 时显式抛 LlmError(PROTOCOL) 绝不静默吞图", async () => {
  const adapter = createDeepSeekAdapter({
    apiKey: "test-key",
    fetch: async () => {
      throw new Error("should not call network");
    },
  });
  const msg = makeUserSurfaceMessage([{ type: "image", attachment: sampleImageRef }]);
  const request: ModelRequest = {
    route: { provider: "deepseek", model: "deepseek-chat" },
    effectiveParams: { reasoningEffort: "none" },
    timeouts: { requestTimeoutMs: 5_000, idleTimeoutMs: 5_000 },
    systemPrompt: "sys",
    tools: [],
    messages: projectModelMessages([msg], { supportsImages: true }),
  };
  await assert.rejects(
    async () => {
      for await (const _chunk of adapter.generate(request, new AbortController().signal)) {
        // consume
      }
    },
    (err: unknown) => err instanceof LlmError && err.code === "PROTOCOL",
  );
});

test("estimateSurfaceMessageTokens 按视觉路由与纯文本路由精确计量图片与文件块", () => {
  const visionPrepared = {
    route: { provider: "p", model: "m" },
    effectiveParams: {},
    inputModalities: ["text", "image"] as const,
    generate: () => { throw new Error("unused"); },
  } as unknown as PreparedModel;

  const textOnlyPrepared = {
    route: { provider: "p", model: "m" },
    effectiveParams: {},
    inputModalities: ["text"] as const,
    generate: () => { throw new Error("unused"); },
  } as unknown as PreparedModel;

  const imgMsg = makeUserSurfaceMessage([{ type: "image", attachment: sampleImageRef }]);
  const fileMsg = makeUserSurfaceMessage([{ type: "file", attachment: sampleFileRef }]);

  // 单图消息在视觉路由：消息级 +4 + 图片块 1024 = 1028
  assert.equal(estimateSurfaceMessageTokens(visionPrepared, imgMsg, []), 1028);

  // 单图消息在纯文本路由：消息级 +4 + 占位块 (4 + ceil(placeholder.length / 4))
  const placeholder = formatOmittedImagePlaceholder(sampleImageRef);
  assert.equal(
    estimateSurfaceMessageTokens(textOnlyPrepared, imgMsg, []),
    4 + 4 + Math.ceil(placeholder.length / 4),
  );

  // 单文件消息在两类路由均按 handle 文本长度计量
  const handle = formatFileAttachmentHandle(sampleFileRef);
  const expectedFileTokens = 4 + 4 + Math.ceil(handle.length / 4);
  assert.equal(estimateSurfaceMessageTokens(visionPrepared, fileMsg, []), expectedFileTokens);
  assert.equal(estimateSurfaceMessageTokens(textOnlyPrepared, fileMsg, []), expectedFileTokens);
});
