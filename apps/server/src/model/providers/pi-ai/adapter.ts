import { createModels, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessageEvent,
  Model,
  Models,
  MutableModels,
  SimpleStreamOptions,
  ThinkingLevel,
} from "@earendil-works/pi-ai";
import {
  LlmError,
  type GenerationParams,
  type ModelAdapter,
  type ModelInfo,
  type ModelMessage,
  type ModelRequest,
  type ModelSummary,
  type ModelUserPart,
  type ResolvedModelDescriptor,
  type StreamChunk,
} from "../../adapter.ts";
import type { AttachmentStore } from "../../../attachments/store.ts";
import { fromPiThinkingLevel, toPiThinkingLevel, type HarnessThinkingLevel } from "./catalog.ts";
import type { ResolvedPiAiProviderProfile } from "./config.ts";
import { toPiContext } from "./context.ts";
import { classifyPiAiError, isRemoteStreamEvent, toStreamChunks } from "./stream.ts";

interface PiAiSnapshot {
  readonly profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>;
  readonly models: Models;
}

/** 创建 pi-ai Adapter 所需的配置供应、环境变量解析与可选附件存储选项。 */
export interface PiAiAdapterOptions {
  /** 返回当前生效的已校验路由配置映射；按引用标识复用不可变快照。 */
  readonly profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>;
  /** 可选环境变量解析函数；默认读取 `process.env`。 */
  readonly resolveEnv?: (name: string) => string | undefined;
  /** 可选附件二进制存储，用于在视觉路由请求发送前异步加载并校验图片字节。 */
  readonly attachmentStore?: AttachmentStore;
}

class PiAiSnapshotStore {
  #snapshot: PiAiSnapshot | undefined;
  readonly #profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>;

  constructor(profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>) {
    this.#profiles = profiles;
  }

  current(): PiAiSnapshot {
    const profiles = this.#profiles();
    if (this.#snapshot?.profiles === profiles) {
      return this.#snapshot;
    }
    const models: MutableModels = createModels();
    for (const profile of profiles.values()) {
      models.setProvider(profile.piProvider);
    }
    this.#snapshot = { profiles, models };
    return this.#snapshot;
  }
}

function supportedHarnessEfforts(model: Model<Api>): readonly HarnessThinkingLevel[] {
  if (!model.reasoning) return [];
  return getSupportedThinkingLevels(model).map(fromPiThinkingLevel);
}

function buildModelInfo(profile: ResolvedPiAiProviderProfile, model: Model<Api>): ModelInfo | undefined {
  const defaultMaxTokens = profile.configuredMaxTokens.get(model.id);
  const supported = supportedHarnessEfforts(model);
  const defaultReasoningEffort = profile.reasoning !== undefined && supported.includes(profile.reasoning)
    ? profile.reasoning
    : undefined;

  if (defaultMaxTokens === undefined && supported.length === 0) {
    return undefined;
  }
  return {
    ...(defaultMaxTokens === undefined ? {} : { defaultMaxTokens }),
    ...(supported.length === 0 ? {} : { supportedReasoningEfforts: supported }),
    ...(defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort }),
  };
}

function buildModelSummary(profile: ResolvedPiAiProviderProfile, model: Model<Api>): ModelSummary {
  const info = buildModelInfo(profile, model);
  return {
    id: model.id,
    name: model.name,
    budget: {
      contextWindow: model.contextWindow,
      defaultOutputTokens: model.maxTokens,
    },
    ...(info === undefined ? {} : { info }),
    inputModalities: [...model.input],
  };
}

function validateParamsForModel(params: GenerationParams, model: Model<Api>): void {
  if (params.stop !== undefined) {
    throw new RangeError(`pi-ai 模型 "${model.id}" 不支持 stop 参数`);
  }
  if (params.topP !== undefined) {
    throw new RangeError("pi-ai 适配器不支持 topP 采样参数");
  }
  if (params.reasoningEffort !== undefined) {
    if (!model.reasoning) {
      throw new RangeError(`pi-ai 模型 "${model.id}" 不支持 reasoningEffort 参数`);
    }
    const supported = supportedHarnessEfforts(model);
    if (!supported.includes(params.reasoningEffort as HarnessThinkingLevel)) {
      throw new RangeError(
        `pi-ai 模型 "${model.id}" 不支持 reasoningEffort "${params.reasoningEffort}"；支持值: ${supported.join(", ")}`,
      );
    }
  }
}

function toPiReasoningOption(effort: string | undefined): ThinkingLevel | undefined {
  if (effort === undefined || effort === "none") return undefined;
  const piLevel = toPiThinkingLevel(effort as HarnessThinkingLevel);
  return piLevel === "off" ? undefined : piLevel;
}

function normalizeUnexpectedError(error: unknown, terminal: LlmError | undefined): LlmError {
  if (terminal) return terminal;
  if (error instanceof LlmError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new LlmError(classifyPiAiError(message), {}, { cause: error });
}

function lookupModelInSnapshot(
  snapshot: PiAiSnapshot,
  provider: string,
  modelId: string,
): { profile: ResolvedPiAiProviderProfile; model: Model<Api> } {
  const profile = snapshot.profiles.get(provider);
  if (!profile) {
    throw new TypeError(`pi-ai provider "${provider}" 未注册`);
  }
  const model = snapshot.models.getModel(provider, modelId);
  if (!model) {
    throw new RangeError(`pi-ai provider "${provider}" 未配置模型 "${modelId}"`);
  }
  return { profile, model };
}

async function hydrateImageParts(
  request: ModelRequest,
  attachmentStore: AttachmentStore | undefined,
  signal: AbortSignal,
): Promise<ModelRequest> {
  const needsHydration = request.messages.some(
    (msg) => msg.role === "user" && msg.parts?.some((part) => part.type === "image" && part.data === undefined),
  );
  if (!needsHydration) return request;
  if (!attachmentStore) {
    throw new LlmError("UNKNOWN", {}, { cause: new Error("未配置附件存储，无法加载视觉输入图片") });
  }

  const messages: ModelMessage[] = [];
  for (const msg of request.messages) {
    if (msg.role !== "user" || !msg.parts?.some((part) => part.type === "image" && part.data === undefined)) {
      messages.push(msg);
      continue;
    }
    const hydratedParts: ModelUserPart[] = [];
    for (const part of msg.parts) {
      if (part.type !== "image" || part.data !== undefined) {
        hydratedParts.push(part);
        continue;
      }
      if (signal.aborted) {
        throw new LlmError("ABORTED", {}, { cause: signal.reason });
      }
      let data: Buffer;
      try {
        data = await attachmentStore.readBuffer(part.attachment.attachmentId, {
          expectedBytes: part.attachment.bytes,
        });
      } catch (error: unknown) {
        if (signal.aborted) {
          throw new LlmError("ABORTED", {}, { cause: signal.reason ?? error });
        }
        throw new LlmError("UNKNOWN", {}, { cause: error });
      }
      if (signal.aborted) {
        throw new LlmError("ABORTED", {}, { cause: signal.reason });
      }
      hydratedParts.push({ type: "image", attachment: part.attachment, data });
    }
    messages.push({ role: "user", text: msg.text, parts: hydratedParts });
  }
  return { ...request, messages };
}

async function* generateWithSnapshot(
  provider: string,
  request: ModelRequest,
  signal: AbortSignal,
  snapshot: PiAiSnapshot,
  resolveEnv: (name: string) => string | undefined,
  attachmentStore?: AttachmentStore,
): AsyncGenerator<StreamChunk> {
  const { profile, model } = lookupModelInSnapshot(snapshot, provider, request.route.model);
  validateParamsForModel(request.effectiveParams, model);

  let apiKey: string | undefined;
  if (profile.apiKeyEnv !== undefined) {
    const value = resolveEnv(profile.apiKeyEnv);
    if (value === undefined || value.trim().length === 0) {
      throw new LlmError("AUTH", {}, { cause: new Error(`凭据环境变量 "${profile.apiKeyEnv}" 未设置或为空`) });
    }
    apiKey = value.trim();
  }

  const controller = new AbortController();
  let terminal: LlmError | undefined;
  let phase: "request" | "idle" = "request";
  let remaining = request.timeouts.requestTimeoutMs;

  const onUpstreamAbort = () => {
    terminal ??= new LlmError("ABORTED", {}, { cause: signal.reason });
    controller.abort(signal.reason);
  };
  const onTimeout = () => {
    terminal ??= new LlmError("TIMEOUT", { timeoutPhase: phase });
    controller.abort(terminal);
  };

  if (signal.aborted) {
    onUpstreamAbort();
    throw terminal!;
  }

  // 在注册上游 abort 监听之前完成图片异步加载与同步请求投影，防止抛错导致监听器泄漏。
  const hydratedRequest = await hydrateImageParts(request, attachmentStore, signal);
  const reasoningOption = toPiReasoningOption(hydratedRequest.effectiveParams.reasoningEffort);
  const context = toPiContext(hydratedRequest);
  const streamOptions: SimpleStreamOptions = {
    maxRetries: 0,
    signal: controller.signal,
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(reasoningOption === undefined ? {} : { reasoning: reasoningOption }),
    ...(request.effectiveParams.temperature === undefined ? {} : { temperature: request.effectiveParams.temperature }),
    ...(request.effectiveParams.maxOutputTokens === undefined ? {} : { maxTokens: request.effectiveParams.maxOutputTokens }),
    ...(profile.headers === undefined ? {} : { headers: { ...profile.headers } }),
    ...(profile.thinkingBudgets === undefined ? {} : { thinkingBudgets: profile.thinkingBudgets }),
    ...(profile.cacheRetention === undefined ? {} : { cacheRetention: profile.cacheRetention }),
  };

  signal.addEventListener("abort", onUpstreamAbort, { once: true });

  let rawIterator: AsyncIterator<AssistantMessageEvent>;
  try {
    const events = snapshot.models.streamSimple(model, context, streamOptions);
    rawIterator = events[Symbol.asyncIterator]();
  } catch (error: unknown) {
    signal.removeEventListener("abort", onUpstreamAbort);
    controller.abort();
    throw normalizeUnexpectedError(error, terminal);
  }

  const waitNext = async (): Promise<IteratorResult<AssistantMessageEvent>> => {
    if (!terminal && remaining <= 0) onTimeout();
    if (terminal) throw terminal;

    const nextPromise = rawIterator.next();
    const start = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onControllerAbort: (() => void) | undefined;

    const stopped = new Promise<never>((_resolve, reject) => {
      onControllerAbort = () => reject(terminal ?? new LlmError("ABORTED"));
      if (controller.signal.aborted) {
        onControllerAbort();
        return;
      }
      controller.signal.addEventListener("abort", onControllerAbort, { once: true });
      timer = setTimeout(onTimeout, remaining);
    });

    try {
      const result = await Promise.race([nextPromise, stopped]);
      if (terminal) throw terminal;
      const elapsed = Math.max(0, performance.now() - start);
      if (phase === "request") {
        // request 阶段累计扣减，避免本地 start 事件反复重置首包超时预算。
        remaining -= elapsed;
      }
      return result;
    } catch (error: unknown) {
      // 超时或取消时抑制挂起中的底层 nextPromise 后续拒绝，防止触发未处理拒绝。
      void nextPromise.catch(() => {});
      throw normalizeUnexpectedError(error, terminal);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onControllerAbort) controller.signal.removeEventListener("abort", onControllerAbort);
    }
  };

  async function* timedEvents(): AsyncGenerator<AssistantMessageEvent> {
    try {
      while (true) {
        const result = await waitNext();
        if (result.done) return;
        const event = result.value;
        if (isRemoteStreamEvent(event)) {
          phase = "idle";
          remaining = request.timeouts.idleTimeoutMs;
        }
        yield event;
      }
    } finally {
      signal.removeEventListener("abort", onUpstreamAbort);
      controller.abort();
      // 异步触发底层流清理且不等待，防止不合作的远端阻塞退出或同步抛错覆盖原异常。
      void Promise.resolve().then(() => rawIterator.return?.(undefined)).catch(() => {});
    }
  }

  yield* toStreamChunks(timedEvents(), model.contextWindow, signal);
}

function createAdapterWithStore(
  provider: string,
  store: PiAiSnapshotStore,
  resolveEnv: (name: string) => string | undefined,
  attachmentStore?: AttachmentStore,
): ModelAdapter {
  return {
    listModels(): readonly ModelSummary[] {
      const snapshot = store.current();
      const profile = snapshot.profiles.get(provider);
      if (!profile) return [];
      return snapshot.models.getModels(provider).map((model) => buildModelSummary(profile, model));
    },

    resolveModel(modelId: string): ResolvedModelDescriptor {
      const snapshot = store.current();
      const { profile, model } = lookupModelInSnapshot(snapshot, provider, modelId);
      const summary = buildModelSummary(profile, model);
      return {
        ...summary,
        includesAssistantReasoning: () => model.reasoning,
        validateParams: (params) => validateParamsForModel(params, model),
        generate: (request, signal) => generateWithSnapshot(provider, request, signal, snapshot, resolveEnv, attachmentStore),
      };
    },

    validateParams(params: GenerationParams, modelId?: string): void {
      if (modelId === undefined) {
        if (params.stop !== undefined) {
          throw new RangeError("pi-ai 不支持 stop 参数");
        }
        if (params.topP !== undefined) {
          throw new RangeError("pi-ai 适配器不支持 topP 采样参数");
        }
        return;
      }
      const snapshot = store.current();
      const { model } = lookupModelInSnapshot(snapshot, provider, modelId);
      validateParamsForModel(params, model);
    },

    generate(request: ModelRequest, signal: AbortSignal): AsyncIterable<StreamChunk> {
      return generateWithSnapshot(provider, request, signal, store.current(), resolveEnv, attachmentStore);
    },
  };
}

/**
 * 为指定路由键创建绑定不可变快照的 pi-ai `ModelAdapter`。
 * @param provider - MHarness 路由键。
 * @param options - 路由配置供应、环境变量解析与可选附件存储选项。
 * @returns 可注册到 `LlmRuntime` 的 `ModelAdapter`。
 */
export function createPiAiAdapter(provider: string, options: PiAiAdapterOptions): ModelAdapter {
  const store = new PiAiSnapshotStore(options.profiles);
  const resolveEnv = options.resolveEnv ?? ((name) => process.env[name]);
  return createAdapterWithStore(provider, store, resolveEnv, options.attachmentStore);
}

/**
 * 为当前配置中的所有 pi-ai 路由批量创建共享快照缓存的 `ModelAdapter` 字典。
 * @param options - 路由配置供应、环境变量解析与可选附件存储选项。
 * @returns 以路由键为键的只读 `ModelAdapter` 映射表。
 */
export function createPiAiAdapters(options: PiAiAdapterOptions): Readonly<Record<string, ModelAdapter>> {
  const store = new PiAiSnapshotStore(options.profiles);
  const resolveEnv = options.resolveEnv ?? ((name) => process.env[name]);
  const adapters: Record<string, ModelAdapter> = {};
  for (const provider of store.current().profiles.keys()) {
    adapters[provider] = createAdapterWithStore(provider, store, resolveEnv, options.attachmentStore);
  }
  return Object.freeze(adapters);
}
