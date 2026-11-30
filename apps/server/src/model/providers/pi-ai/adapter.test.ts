import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context as PiContext,
  Model,
  Provider,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { LlmError, type ModelInput, type StreamChunk } from "../../adapter.ts";
import { LlmRuntime } from "../../runtime.ts";
import { createPiAiAdapter, createPiAiAdapters } from "./adapter.ts";
import type { ResolvedPiAiProviderProfile } from "./config.ts";

function makeAssistantMessage(text = "hello", stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: "openai-completions",
    provider: "custom",
    model: "reasoner",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 0,
  };
}

function makeEventStream(
  iterableFactory: () => AsyncIterable<AssistantMessageEvent>,
): AssistantMessageEventStream {
  const iterable = iterableFactory();
  return {
    [Symbol.asyncIterator]() {
      return iterable[Symbol.asyncIterator]();
    },
    result: () => Promise.resolve(makeAssistantMessage()),
  } as unknown as AssistantMessageEventStream;
}

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "reasoner",
    name: "Reasoner Model",
    api: "openai-completions",
    provider: "custom",
    baseUrl: "https://example.test/v1",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
    thinkingLevelMap: {
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    },
    ...overrides,
  };
}

interface CapturedCall {
  model: Model<Api>;
  context: PiContext;
  options: SimpleStreamOptions | undefined;
}

function makeProfile(
  options: {
    provider?: string;
    models?: readonly Model<Api>[];
    configuredMaxTokens?: ReadonlyMap<string, number>;
    apiKeyEnv?: string;
    headers?: Readonly<Record<string, string>>;
    reasoning?: ResolvedPiAiProviderProfile["reasoning"];
    thinkingBudgets?: ResolvedPiAiProviderProfile["thinkingBudgets"];
    cacheRetention?: ResolvedPiAiProviderProfile["cacheRetention"];
    onStreamSimple?: (
      model: Model<Api>,
      context: PiContext,
      opts?: SimpleStreamOptions,
    ) => AssistantMessageEventStream;
  } = {},
): ResolvedPiAiProviderProfile {
  const provider = options.provider ?? "custom";
  const models = options.models ?? [
    makeModel({ provider, id: "reasoner" }),
    makeModel({
      provider,
      id: "fast",
      name: "Fast Model",
      reasoning: false,
      input: ["text"],
      contextWindow: 32_000,
      maxTokens: 4_096,
      thinkingLevelMap: undefined,
    }),
  ];
  const piProvider: Provider = {
    id: provider,
    name: "Custom Provider",
    baseUrl: "https://example.test/v1",
    auth: {
      apiKey: {
        name: "Custom",
        resolve: ({ credential }) => Promise.resolve({
          auth: credential?.key ? { apiKey: credential.key } : {},
          source: "test",
        }),
      },
    },
    getModels: () => models,
    stream: () => {
      throw new Error("should use streamSimple");
    },
    streamSimple: (model, context, opts) => {
      if (options.onStreamSimple) {
        return options.onStreamSimple(model, context, opts);
      }
      return makeEventStream(async function* () {
        const final = makeAssistantMessage("ok");
        yield { type: "start", partial: makeAssistantMessage("") };
        yield { type: "text_start", contentIndex: 0, partial: final };
        yield { type: "text_delta", contentIndex: 0, delta: "ok", partial: final };
        yield { type: "text_end", contentIndex: 0, content: "ok", partial: final };
        yield { type: "done", reason: "stop", message: final };
      });
    },
  };

  return {
    provider,
    catalogProvider: provider,
    displayName: "Custom Provider",
    ...(options.apiKeyEnv === undefined ? {} : { apiKeyEnv: options.apiKeyEnv }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
    ...(options.thinkingBudgets === undefined ? {} : { thinkingBudgets: options.thinkingBudgets }),
    ...(options.cacheRetention === undefined ? {} : { cacheRetention: options.cacheRetention }),
    configuredMaxTokens: options.configuredMaxTokens ?? new Map(),
    piProvider,
  };
}

const sampleInput: ModelInput = {
  systemPrompt: "sys",
  messages: [{ role: "user", text: "hi" }],
  tools: [],
};

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

describe("pi-ai/adapter", () => {
  it("resolveModel 与 listModels 返回独立容量、推理档位、模态与显式 configuredMaxTokens；未知模型抛错", () => {
    const profile = makeProfile({
      reasoning: "high",
      configuredMaxTokens: new Map([["reasoner", 8_000]]),
    });
    const profiles = new Map([[profile.provider, profile]]);
    const adapter = createPiAiAdapter("custom", { profiles: () => profiles });
    const runtime = new LlmRuntime({ custom: adapter });

    const reasoner = runtime.prepare({ provider: "custom", model: "reasoner" });
    assert.deepEqual(reasoner.modelBudget, { contextWindow: 128_000, defaultOutputTokens: 16_384 });
    assert.deepEqual(reasoner.inputModalities, ["text", "image"]);
    assert.equal(reasoner.disableReasoningEffort, "none");
    assert.equal(reasoner.effectiveParams.reasoningEffort, "high");
    assert.equal(reasoner.effectiveParams.maxOutputTokens, 8_000);
    assert.equal(reasoner.includesAssistantReasoning?.([]), true);

    const fast = runtime.prepare({ provider: "custom", model: "fast" });
    assert.deepEqual(fast.modelBudget, { contextWindow: 32_000, defaultOutputTokens: 4_096 });
    assert.deepEqual(fast.inputModalities, ["text"]);
    assert.equal(fast.disableReasoningEffort, undefined);
    assert.equal(fast.effectiveParams.reasoningEffort, undefined);
    assert.equal(fast.effectiveParams.maxOutputTokens, undefined);
    assert.equal(fast.includesAssistantReasoning?.([]), false);

    assert.throws(() => runtime.prepare({ provider: "custom", model: "missing" }), /missing/);

    const listed = runtime.listModels("custom");
    assert.equal(listed.length, 2);
    assert.equal(listed[0]?.id, "reasoner");
    assert.deepEqual(listed[0]?.info?.supportedReasoningEfforts, ["none", "low", "high"]);
    assert.equal(listed[0]?.info?.defaultReasoningEffort, "high");
    assert.equal(listed[0]?.info?.defaultMaxTokens, 8_000);
    assert.equal(listed[1]?.id, "fast");
    assert.equal(listed[1]?.info, undefined);
  });

  it("推理词汇双向映射、固定 maxRetries: 0、透传 headers/thinkingBudgets/cacheRetention，并拦截 stop 与非法推理档位", async () => {
    const calls: CapturedCall[] = [];
    const profile = makeProfile({
      headers: { "X-Custom": "abc" },
      thinkingBudgets: { high: 4096 },
      cacheRetention: "short",
      onStreamSimple(model, context, opts) {
        calls.push({ model, context, options: opts });
        return makeEventStream(async function* () {
          const final = makeAssistantMessage("ok");
          yield { type: "text_start", contentIndex: 0, partial: final };
          yield { type: "text_delta", contentIndex: 0, delta: "ok", partial: final };
          yield { type: "text_end", contentIndex: 0, content: "ok", partial: final };
          yield { type: "done", reason: "stop", message: final };
        });
      },
    });
    const profiles = new Map([[profile.provider, profile]]);
    const runtime = new LlmRuntime(createPiAiAdapters({ profiles: () => profiles }));

    // 传入 stop 拒绝
    assert.throws(
      () => runtime.prepare({ provider: "custom", model: "reasoner", params: { stop: ["END"] } }),
      RangeError,
    );
    // 非推理模型传入任何 reasoningEffort 拒绝
    assert.throws(
      () => runtime.prepare({ provider: "custom", model: "fast", params: { reasoningEffort: "none" } }),
      RangeError,
    );
    assert.throws(
      () => runtime.prepare({ provider: "custom", model: "fast", params: { reasoningEffort: "high" } }),
      RangeError,
    );
    // 推理模型不支持的档位拒绝
    assert.throws(
      () => runtime.prepare({ provider: "custom", model: "reasoner", params: { reasoningEffort: "medium" } }),
      RangeError,
    );

    // reasoningEffort: "none" -> 省略 options.reasoning
    const nonePrepared = runtime.prepare({
      provider: "custom",
      model: "reasoner",
      params: { reasoningEffort: "none", temperature: 0.3, maxOutputTokens: 512 },
    });
    await collect(nonePrepared.generate(sampleInput, new AbortController().signal));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.options?.reasoning, undefined);
    assert.equal(calls[0]?.options?.maxRetries, 0);
    assert.equal(calls[0]?.options?.temperature, 0.3);
    assert.equal(calls[0]?.options?.maxTokens, 512);
    assert.deepEqual(calls[0]?.options?.headers, { "X-Custom": "abc" });
    assert.deepEqual(calls[0]?.options?.thinkingBudgets, { high: 4096 });
    assert.equal(calls[0]?.options?.cacheRetention, "short");

    // reasoningEffort: "high" -> 原样透传
    const highPrepared = runtime.prepare({
      provider: "custom",
      model: "reasoner",
      params: { reasoningEffort: "high" },
    });
    await collect(highPrepared.generate(sampleInput, new AbortController().signal));
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.options?.reasoning, "high");
  });

  it("跨阶段不可变快照冻结：prepare 后切换 profiles（甚至移除原模型），已冻结的 generate 与 prepareForSameRoute 仍使用旧快照", async () => {
    const usedTags: string[] = [];
    const makeTaggedProfile = (tag: string, includeReasoner: boolean) =>
      makeProfile({
        models: includeReasoner ? [makeModel({ provider: "custom", id: "reasoner" })] : [makeModel({ provider: "custom", id: "other" })],
        onStreamSimple() {
          usedTags.push(tag);
          return makeEventStream(async function* () {
            const final = makeAssistantMessage(tag);
            yield { type: "text_start", contentIndex: 0, partial: final };
            yield { type: "text_delta", contentIndex: 0, delta: tag, partial: final };
            yield { type: "text_end", contentIndex: 0, content: tag, partial: final };
            yield { type: "done", reason: "stop", message: final };
          });
        },
      });

    let currentProfiles: ReadonlyMap<string, ResolvedPiAiProviderProfile> = new Map([
      ["custom", makeTaggedProfile("v1", true)],
    ]);
    const runtime = new LlmRuntime({
      custom: createPiAiAdapter("custom", { profiles: () => currentProfiles }),
    });

    const prepared = runtime.prepare({ provider: "custom", model: "reasoner" });

    // 切换到新快照，移除 reasoner 模型
    currentProfiles = new Map([["custom", makeTaggedProfile("v2", false)]]);

    // 已冻结的 prepared.generate 仍走 v1
    await collect(prepared.generate(sampleInput, new AbortController().signal));
    // prepareForSameRoute 仍走 v1
    const summary = runtime.prepareForSameRoute(prepared, {
      provider: "custom",
      model: "reasoner",
      params: { reasoningEffort: "none" },
    });
    await collect(summary.generate(sampleInput, new AbortController().signal));
    assert.deepEqual(usedTags, ["v1", "v1"]);

    // 新的 prepare() 读取 v2，应找不到 reasoner
    assert.throws(() => runtime.prepare({ provider: "custom", model: "reasoner" }), /reasoner/);
  });

  it("凭据解析：apiKeyEnv 缺失或空白立即以 AUTH 失败且不调用 streamSimple；有效时透传 apiKey；省略时不强制", async () => {
    let streamCalls = 0;
    let lastApiKey: string | undefined;
    const profileWithEnv = makeProfile({
      apiKeyEnv: "TEST_PI_API_KEY",
      onStreamSimple(_m, _c, opts) {
        streamCalls++;
        lastApiKey = opts?.apiKey;
        return makeEventStream(async function* () {
          const final = makeAssistantMessage("ok");
          yield { type: "text_start", contentIndex: 0, partial: final };
          yield { type: "text_end", contentIndex: 0, content: "ok", partial: final };
          yield { type: "done", reason: "stop", message: final };
        });
      },
    });
    const envMap: Record<string, string | undefined> = {};
    const runtimeMissing = new LlmRuntime({
      custom: createPiAiAdapter("custom", {
        profiles: () => new Map([["custom", profileWithEnv]]),
        resolveEnv: (name) => envMap[name],
      }),
    });

    const prepared = runtimeMissing.prepare({ provider: "custom", model: "reasoner" });

    // 缺失 -> AUTH
    const chunksMissing = await collect(prepared.generate(sampleInput, new AbortController().signal));
    assert.equal(streamCalls, 0);
    const finishMissing = chunksMissing.at(-1);
    assert.equal(finishMissing?.type, "finish");
    assert.equal(finishMissing.reason.kind, "error");
    assert.equal(finishMissing.reason.failure.code, "AUTH");

    // 仅空白 -> AUTH
    envMap.TEST_PI_API_KEY = "   ";
    const chunksBlank = await collect(prepared.generate(sampleInput, new AbortController().signal));
    assert.equal(streamCalls, 0);
    const finishBlank = chunksBlank.at(-1);
    assert.equal(finishBlank?.type, "finish");
    assert.equal(finishBlank.reason.kind, "error");
    assert.equal(finishBlank.reason.failure.code, "AUTH");

    // 有效密钥 -> 透传（trim 后或原值）
    envMap.TEST_PI_API_KEY = "sk-valid-key";
    const chunksOk = await collect(prepared.generate(sampleInput, new AbortController().signal));
    assert.equal(streamCalls, 1);
    assert.equal(lastApiKey, "sk-valid-key");
    assert.deepEqual(chunksOk.at(-1), { type: "finish", reason: { kind: "stop" } });

    // 省略 apiKeyEnv -> 允许无 apiKey 调用
    let noEnvCalls = 0;
    let noEnvApiKey: string | undefined = "sentinel";
    const profileNoEnv = makeProfile({
      onStreamSimple(_m, _c, opts) {
        noEnvCalls++;
        noEnvApiKey = opts?.apiKey;
        return makeEventStream(async function* () {
          const final = makeAssistantMessage("ok");
          yield { type: "text_start", contentIndex: 0, partial: final };
          yield { type: "text_end", contentIndex: 0, content: "ok", partial: final };
          yield { type: "done", reason: "stop", message: final };
        });
      },
    });
    const runtimeNoEnv = new LlmRuntime({
      custom: createPiAiAdapter("custom", {
        profiles: () => new Map([["custom", profileNoEnv]]),
      }),
    });
    await collect(runtimeNoEnv.prepare({ provider: "custom", model: "reasoner" }).generate(sampleInput, new AbortController().signal));
    assert.equal(noEnvCalls, 1);
    assert.equal(noEnvApiKey, undefined);
  });

  it("双阶段超时（request 阶段收到本地 start 不重置且累计扣减；首个远端事件后切换 idle）与上游取消", async () => {
    // 1. request 阶段：30ms 后发 start，再等 50ms 仍无远端事件 -> 在 requestTimeoutMs=60ms 超时
    const requestTimeoutProfile = makeProfile({
      onStreamSimple(_m, _c, opts) {
        return makeEventStream(async function* () {
          await new Promise((resolve) => setTimeout(resolve, 30));
          yield { type: "start", partial: makeAssistantMessage("") };
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 200);
            opts?.signal?.addEventListener("abort", () => {
              clearTimeout(t);
              resolve();
            }, { once: true });
          });
        });
      },
    });
    const runtime1 = new LlmRuntime({
      custom: createPiAiAdapter("custom", { profiles: () => new Map([["custom", requestTimeoutProfile]]) }),
    });
    const p1 = runtime1.prepare({
      provider: "custom",
      model: "reasoner",
      timeouts: { requestTimeoutMs: 60, idleTimeoutMs: 200 },
    });
    const chunks1 = await collect(p1.generate(sampleInput, new AbortController().signal));
    const finish1 = chunks1.at(-1);
    assert.equal(finish1?.type, "finish");
    assert.equal(finish1.reason.kind, "error");
    assert.equal(finish1.reason.failure.code, "TIMEOUT");
    assert.equal(finish1.reason.failure.timeoutPhase, "request");

    // 2. idle 阶段：首个远端事件 text_start 到达后切换 idleTimeoutMs=50ms
    const idleTimeoutProfile = makeProfile({
      onStreamSimple(_m, _c, opts) {
        return makeEventStream(async function* () {
          yield { type: "start", partial: makeAssistantMessage("") };
          yield { type: "text_start", contentIndex: 0, partial: makeAssistantMessage("") };
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 200);
            opts?.signal?.addEventListener("abort", () => {
              clearTimeout(t);
              resolve();
            }, { once: true });
          });
        });
      },
    });
    const runtime2 = new LlmRuntime({
      custom: createPiAiAdapter("custom", { profiles: () => new Map([["custom", idleTimeoutProfile]]) }),
    });
    const p2 = runtime2.prepare({
      provider: "custom",
      model: "reasoner",
      timeouts: { requestTimeoutMs: 300, idleTimeoutMs: 50 },
    });
    const chunks2 = await collect(p2.generate(sampleInput, new AbortController().signal));
    const finish2 = chunks2.at(-1);
    assert.equal(finish2?.type, "finish");
    assert.equal(finish2.reason.kind, "error");
    assert.equal(finish2.reason.failure.code, "TIMEOUT");
    assert.equal(finish2.reason.failure.timeoutPhase, "idle");

    // 3. 上游取消 -> ABORTED
    const abortController = new AbortController();
    const abortProfile = makeProfile({
      onStreamSimple(_m, _c, opts) {
        return makeEventStream(async function* () {
          await new Promise<void>((resolve) => {
            opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        });
      },
    });
    const runtime3 = new LlmRuntime({
      custom: createPiAiAdapter("custom", { profiles: () => new Map([["custom", abortProfile]]) }),
    });
    const p3 = runtime3.prepare({
      provider: "custom",
      model: "reasoner",
      timeouts: { requestTimeoutMs: 500, idleTimeoutMs: 500 },
    });
    setTimeout(() => abortController.abort(), 20);
    const chunks3 = await collect(p3.generate(sampleInput, abortController.signal));
    assert.deepEqual(chunks3.at(-1), { type: "finish", reason: { kind: "aborted" } });
  });

  it("streamSimple 同步抛错归一为 LlmError 并触发 onAdapterError；消费者提前 break 且底层 return 永不 resolve 时不阻塞", async () => {
    const syncThrowProfile = makeProfile({
      onStreamSimple() {
        throw new Error("429 rate limit exceeded on sync invoke");
      },
    });
    const runtimeSync = new LlmRuntime({
      custom: createPiAiAdapter("custom", { profiles: () => new Map([["custom", syncThrowProfile]]) }),
    });
    let capturedError: unknown;
    const chunksSync = await collect(
      runtimeSync.prepare({ provider: "custom", model: "reasoner" }).generate(
        sampleInput,
        new AbortController().signal,
        {
          onAdapterError(err) {
            capturedError = err;
          },
        },
      ),
    );
    assert.ok(capturedError instanceof LlmError);
    assert.equal(capturedError.code, "RATE_LIMIT");
    assert.ok(capturedError.cause instanceof Error);
    const finishSync = chunksSync.at(-1);
    assert.equal(finishSync?.type, "finish");
    assert.equal(finishSync.reason.kind, "error");
    assert.equal(finishSync.reason.failure.code, "RATE_LIMIT");

    // 不合作的底层迭代器：return() 永不 resolve，消费者 break 后必须及时返回且中止内部信号
    let innerAborted = false;
    const uncooperativeProfile = makeProfile({
      onStreamSimple(_m, _c, opts) {
        opts?.signal?.addEventListener("abort", () => {
          innerAborted = true;
        });
        let step = 0;
        const iterator: AsyncIterator<AssistantMessageEvent> = {
          next() {
            step++;
            if (step === 1) {
              return Promise.resolve({
                done: false,
                value: { type: "text_start", contentIndex: 0, partial: makeAssistantMessage("") },
              });
            }
            if (step === 2) {
              return Promise.resolve({
                done: false,
                value: { type: "text_delta", contentIndex: 0, delta: "part", partial: makeAssistantMessage("part") },
              });
            }
            return new Promise(() => {});
          },
          return() {
            return new Promise(() => {});
          },
        };
        return {
          [Symbol.asyncIterator]: () => iterator,
          result: () => new Promise(() => {}),
        } as unknown as AssistantMessageEventStream;
      },
    });
    const runtimeUncoop = new LlmRuntime({
      custom: createPiAiAdapter("custom", { profiles: () => new Map([["custom", uncooperativeProfile]]) }),
    });
    const start = Date.now();
    for await (const chunk of runtimeUncoop.prepare({ provider: "custom", model: "reasoner" }).generate(sampleInput, new AbortController().signal)) {
      if (chunk.type === "text-delta") {
        break;
      }
    }
    const elapsed = Date.now() - start;
    assert.equal(innerAborted, true);
    assert.ok(elapsed < 500, `提前退出不应被不合作的 return() 阻塞，实际耗时 ${elapsed}ms`);
  });

  it("回归：拒绝 topP、同步抛错 return() 不覆盖原异常、next() 异步 reject 归一化、预取消快速中止与 apiKeyEnv trim", async () => {
    const profile = makeProfile({ apiKeyEnv: "TRIMMED_KEY" });
    const adapter = createPiAiAdapter("custom", {
      profiles: () => new Map([["custom", profile]]),
      resolveEnv: () => "  sk-trimmed-key  ",
    });
    const runtime = new LlmRuntime({ custom: adapter });

    // 1. 拒绝 topP（经 LlmRuntime.prepare 与直接 adapter.validateParams 均拒绝）
    assert.throws(
      () => runtime.prepare({ provider: "custom", model: "reasoner", params: { topP: 0.9 } }),
      /topP/,
    );
    assert.throws(() => adapter.validateParams?.({ topP: 0.5 }), /topP/);

    // 2. apiKeyEnv 值含首尾空白时 trim 后透传
    let capturedKey: string | undefined;
    const trimProfile = makeProfile({
      apiKeyEnv: "TRIMMED_KEY",
      onStreamSimple(_m, _c, opts) {
        capturedKey = opts?.apiKey;
        return makeEventStream(async function* () {
          const final = makeAssistantMessage("ok");
          yield { type: "text_start", contentIndex: 0, partial: final };
          yield { type: "text_end", contentIndex: 0, content: "ok", partial: final };
          yield { type: "done", reason: "stop", message: final };
        });
      },
    });
    const runtimeTrim = new LlmRuntime({
      custom: createPiAiAdapter("custom", {
        profiles: () => new Map([["custom", trimProfile]]),
        resolveEnv: () => "  sk-trimmed-key  ",
      }),
    });
    await collect(runtimeTrim.prepare({ provider: "custom", model: "reasoner" }).generate(sampleInput, new AbortController().signal));
    assert.equal(capturedKey, "sk-trimmed-key");

    // 3. 调用前 signal.aborted === true 快速取消，不调用 streamSimple
    let preAbortedCalls = 0;
    const preAbortProfile = makeProfile({
      onStreamSimple() {
        preAbortedCalls++;
        throw new Error("should not be invoked");
      },
    });
    const runtimePreAbort = new LlmRuntime({
      custom: createPiAiAdapter("custom", { profiles: () => new Map([["custom", preAbortProfile]]) }),
    });
    const abortedController = new AbortController();
    abortedController.abort("user-cancel");
    const abortedChunks = await collect(
      runtimePreAbort.prepare({ provider: "custom", model: "reasoner" }).generate(sampleInput, abortedController.signal),
    );
    assert.equal(preAbortedCalls, 0);
    assert.deepEqual(abortedChunks, [{ type: "finish", reason: { kind: "aborted" } }]);

    // 4. rawIterator.next() 异步 reject 归一化为 LlmError，且同步抛错的 return() 不覆盖原异常
    const rejectAndSyncThrowReturnProfile = makeProfile({
      onStreamSimple() {
        const iterator: AsyncIterator<AssistantMessageEvent> = {
          next() {
            return Promise.reject(new Error("connect ETIMEDOUT"));
          },
          return() {
            throw new Error("sync cleanup boom");
          },
        };
        return {
          [Symbol.asyncIterator]: () => iterator,
          result: () => Promise.reject(new Error("unused")),
        } as unknown as AssistantMessageEventStream;
      },
    });
    const runtimeReject = new LlmRuntime({
      custom: createPiAiAdapter("custom", { profiles: () => new Map([["custom", rejectAndSyncThrowReturnProfile]]) }),
    });
    let observedReject: unknown;
    const rejectChunks = await collect(
      runtimeReject.prepare({ provider: "custom", model: "reasoner" }).generate(
        sampleInput,
        new AbortController().signal,
        {
          onAdapterError(error) {
            observedReject = error;
          },
        },
      ),
    );
    assert.ok(observedReject instanceof LlmError);
    assert.equal(observedReject.code, "TIMEOUT");
    assert.ok(observedReject.cause instanceof Error);
    const rejectFinish = rejectChunks.at(-1);
    assert.equal(rejectFinish?.type, "finish");
    assert.equal(rejectFinish.reason.kind, "error");
    assert.equal(rejectFinish.reason.failure.code, "TIMEOUT");
  });
});
