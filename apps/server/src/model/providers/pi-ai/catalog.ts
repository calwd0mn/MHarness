import { builtinProviders, getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { BuiltinProvider } from "@earendil-works/pi-ai/providers/all";
import type {
  AnthropicMessagesCompat,
  Api,
  BedrockCompat,
  ChatTemplateKwargValue,
  KnownApi,
  Model,
  ModelCost,
  ModelThinkingLevel,
  OpenAICompletionsCompat,
  OpenAIResponsesCompat,
  Provider,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";

const NO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** 单个 pi-ai 模型支持的输入模态。 */
export type PiAiModality = Model<Api>["input"][number];

// 编译期漂移门禁：上游增删输入模态时在 typecheck 阶段立即暴露。
const MODALITY_GATE: Record<PiAiModality, true> = {
  text: true,
  image: true,
};

/** 配置允许声明的全部输入模态列表。 */
export const MODALITIES = Object.keys(MODALITY_GATE) as readonly PiAiModality[];

// 编译期漂移门禁：上游增删推理档位时在 typecheck 阶段立即暴露。
const THINKING_LEVEL_GATE: Record<ModelThinkingLevel, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};

/** pi-ai 原生推理档位列表，按强度递增排列。 */
export const THINKING_LEVELS = Object.keys(THINKING_LEVEL_GATE) as readonly ModelThinkingLevel[];

/** MHarness 对外统一的推理档位词汇，以 "none" 表示关闭推理。 */
export type HarnessThinkingLevel = "none" | Exclude<ModelThinkingLevel, "off">;

/** MHarness 对外支持的推理档位列表，按强度递增排列。 */
export const HARNESS_THINKING_LEVELS: readonly HarnessThinkingLevel[] = THINKING_LEVELS.map(fromPiThinkingLevel);

/**
 * 将 MHarness 推理档位转换为 pi-ai 内部词汇（"none" 映射为 "off"）。
 * @param level - MHarness 侧推理档位。
 * @returns 对应的 pi-ai 推理档位。
 */
export function toPiThinkingLevel(level: HarnessThinkingLevel): ModelThinkingLevel {
  return level === "none" ? "off" : level;
}

/**
 * 将 pi-ai 推理档位转换为 MHarness 对外词汇（"off" 映射为 "none"）。
 * @param level - pi-ai 侧推理档位。
 * @returns 对应的 MHarness 推理档位。
 */
export function fromPiThinkingLevel(level: ModelThinkingLevel): HarnessThinkingLevel {
  return level === "off" ? "none" : level;
}

/** 配置允许声明的推理参数线缆格式。 */
export type PiAiThinkingFormat = NonNullable<OpenAICompletionsCompat["thinkingFormat"]>;

// 编译期漂移门禁：上游新增推理参数格式时在 typecheck 阶段暴露。
const THINKING_FORMAT_GATE: Record<PiAiThinkingFormat, true> = {
  openai: true,
  deepseek: true,
  openrouter: true,
  together: true,
  baseten: true,
  zai: true,
  qwen: true,
  "chat-template": true,
  "qwen-chat-template": true,
  "string-thinking": true,
  "ant-ling": true,
};

/** 配置允许声明的推理参数格式列表。 */
export const SUPPORTED_THINKING_FORMATS = Object.keys(THINKING_FORMAT_GATE) as readonly PiAiThinkingFormat[];

/** OpenAI Completions 输出上限字段拼写。 */
export type PiAiMaxTokensField = NonNullable<OpenAICompletionsCompat["maxTokensField"]>;

const MAX_TOKENS_FIELD_GATE: Record<PiAiMaxTokensField, true> = {
  max_completion_tokens: true,
  max_tokens: true,
};

/** 配置允许声明的输出上限字段名列表。 */
export const MAX_TOKENS_FIELDS = Object.keys(MAX_TOKENS_FIELD_GATE) as readonly PiAiMaxTokensField[];

/** 提示词缓存标记格式。 */
export type PiAiCacheControlFormat = NonNullable<OpenAICompletionsCompat["cacheControlFormat"]>;

const CACHE_CONTROL_FORMAT_GATE: Record<PiAiCacheControlFormat, true> = {
  anthropic: true,
};

/** 配置允许声明的提示词缓存格式列表。 */
export const CACHE_CONTROL_FORMATS = Object.keys(CACHE_CONTROL_FORMAT_GATE) as readonly PiAiCacheControlFormat[];

/** `chat_template_kwargs` 允许引用的请求态占位变量名。 */
export type PiAiChatTemplateVar = Extract<ChatTemplateKwargValue, { $var: string }>["$var"];

const CHAT_TEMPLATE_VAR_GATE: Record<PiAiChatTemplateVar, true> = {
  "thinking.enabled": true,
  "thinking.effort": true,
  "thinking.budget": true,
};

/** 配置允许声明的聊天模板占位变量列表。 */
export const CHAT_TEMPLATE_VARS = Object.keys(CHAT_TEMPLATE_VAR_GATE) as readonly PiAiChatTemplateVar[];

/** OpenAI Completions 推理 token 预算字段名。 */
export type PiAiThinkingTokenBudgetField = NonNullable<OpenAICompletionsCompat["thinkingTokenBudgetField"]>;

const THINKING_TOKEN_BUDGET_FIELD_GATE: Record<PiAiThinkingTokenBudgetField, true> = {
  thinking_token_budget: true,
  thinking_budget: true,
  thinking_budget_tokens: true,
};

/** 配置允许声明的推理 token 预算字段名列表。 */
export const THINKING_TOKEN_BUDGET_FIELDS = Object.keys(
  THINKING_TOKEN_BUDGET_FIELD_GATE,
) as readonly PiAiThinkingTokenBudgetField[];

let providerIndex: Map<string, Provider> | undefined;

function catalogProviders(): Map<string, Provider> {
  providerIndex ??= new Map(builtinProviders().map((provider) => [provider.id, provider]));
  return providerIndex;
}

/**
 * 按内置目录标识查找 pi-ai 预置的 Provider 实例。
 * @param id - 内置目录 Provider 标识。
 * @returns 命中的内置 Provider，未收录时返回 undefined。
 */
export function catalogProvider(id: string): Provider | undefined {
  return catalogProviders().get(id);
}

/**
 * 返回已安装 pi-ai 内置目录收录的全部 Provider 标识。
 * @returns 内置 Provider 标识列表。
 */
export function catalogProviderIds(): readonly string[] {
  return getBuiltinProviders();
}

/**
 * 按内置目录标识返回该 Provider 收录的模型映射表（以模型 id 为键）。
 * @param id - 内置目录 Provider 标识。
 * @returns 模型映射表；未收录该 Provider 时返回空 Map。
 */
export function catalogModels(id: string): Map<string, Model<Api>> {
  if (!catalogProviders().has(id)) return new Map();
  const models = getBuiltinModels(id as BuiltinProvider) as Model<Api>[];
  return new Map(models.map((model) => [model.id, model]));
}

/**
 * 单个模型可声明的推理档位映射。
 * 键为 MHarness 推理档位词汇，值为发送给远端的线缆拼写；仅 `"none"` 允许取 `null` 表示支持关闭且省略参数。
 */
export type PiAiReasoningEfforts = Partial<Record<HarnessThinkingLevel, string | null>>;

type CompatDisposition = "offer" | "withhold";

// 编译期漂移门禁：上游新增 compat 字段时必须显式归类为 offer 或 withhold。
const COMPLETIONS_COMPAT_GATE = {
  supportsStore: "offer",
  supportsDeveloperRole: "offer",
  supportsReasoningEffort: "offer",
  supportsUsageInStreaming: "offer",
  supportsFinishReason: "offer",
  maxTokensField: "offer",
  requiresToolResultName: "offer",
  requiresAssistantAfterToolResult: "offer",
  requiresThinkingAsText: "offer",
  requiresReasoningContentOnAssistantMessages: "offer",
  thinkingFormat: "offer",
  chatTemplateKwargs: "offer",
  chatTemplateArgs: "offer",
  thinkingTokenBudgetField: "offer",
  supportsThinkingTokenBudget: "offer",
  supportsStrictMode: "offer",
  cacheControlFormat: "offer",
  supportsLongCacheRetention: "offer",
  openRouterRouting: "withhold",
  vercelGatewayRouting: "withhold",
  zaiToolStream: "withhold",
  supportsOpenAIGrammarTools: "withhold",
  sendSessionAffinityHeaders: "withhold",
  deferredToolsMode: "withhold",
  sessionAffinityFormat: "withhold",
} as const satisfies Record<keyof OpenAICompletionsCompat, CompatDisposition>;

const RESPONSES_COMPAT_GATE = {
  supportsDeveloperRole: "offer",
  supportsStrictMode: "offer",
  supportsLongCacheRetention: "offer",
  sessionAffinityFormat: "withhold",
  supportsOpenAIGrammarTools: "withhold",
  supportsAdditionalTools: "withhold",
  supportsToolSearch: "withhold",
  supportsExplicitPromptCacheMode: "withhold",
} as const satisfies Record<keyof OpenAIResponsesCompat, CompatDisposition>;

const ANTHROPIC_COMPAT_GATE = {
  supportsEagerToolInputStreaming: "offer",
  supportsLongCacheRetention: "offer",
  supportsCacheControlOnTools: "offer",
  supportsTemperature: "offer",
  forceAdaptiveThinking: "offer",
  allowEmptySignature: "offer",
  supportsStrictTools: "offer",
  sendSessionAffinityHeaders: "withhold",
  allowedFallbackModels: "withhold",
  supportsToolReferences: "withhold",
} as const satisfies Record<keyof AnthropicMessagesCompat, CompatDisposition>;

const BEDROCK_COMPAT_GATE = {
  supportsStrictMode: "offer",
} as const satisfies Record<keyof BedrockCompat, CompatDisposition>;

type ApiWithCompat = { [K in KnownApi]: NonNullable<Model<K>["compat"]> extends never ? never : K }[KnownApi];

const COMPAT_GATES: Readonly<Record<ApiWithCompat, Readonly<Record<string, CompatDisposition>>>> = {
  "openai-completions": COMPLETIONS_COMPAT_GATE,
  "openai-responses": RESPONSES_COMPAT_GATE,
  "azure-openai-responses": RESPONSES_COMPAT_GATE,
  "openai-codex-responses": RESPONSES_COMPAT_GATE,
  "anthropic-messages": ANTHROPIC_COMPAT_GATE,
  "bedrock-converse-stream": BEDROCK_COMPAT_GATE,
};

function compatGate(api: string): Readonly<Record<string, CompatDisposition>> | undefined {
  return Object.hasOwn(COMPAT_GATES, api)
    ? (COMPAT_GATES as Readonly<Record<string, Readonly<Record<string, CompatDisposition>>>>)[api]
    : undefined;
}

type OfferedIn<G> = { [K in keyof G]: G[K] extends "offer" ? K : never }[keyof G];

type OfferedCompatField =
  | OfferedIn<typeof COMPLETIONS_COMPAT_GATE>
  | OfferedIn<typeof RESPONSES_COMPAT_GATE>
  | OfferedIn<typeof ANTHROPIC_COMPAT_GATE>
  | OfferedIn<typeof BEDROCK_COMPAT_GATE>;

/** 路由级或模型级可配置的 pi-ai 协议兼容性开关集合。 */
export interface PiAiCompatProfile {
  supportsStore?: boolean;
  supportsDeveloperRole?: boolean;
  supportsReasoningEffort?: boolean;
  supportsUsageInStreaming?: boolean;
  supportsFinishReason?: boolean;
  maxTokensField?: NonNullable<OpenAICompletionsCompat["maxTokensField"]>;
  requiresToolResultName?: boolean;
  requiresAssistantAfterToolResult?: boolean;
  requiresThinkingAsText?: boolean;
  requiresReasoningContentOnAssistantMessages?: boolean;
  thinkingFormat?: PiAiThinkingFormat;
  chatTemplateKwargs?: NonNullable<OpenAICompletionsCompat["chatTemplateKwargs"]>;
  chatTemplateArgs?: NonNullable<OpenAICompletionsCompat["chatTemplateArgs"]>;
  thinkingTokenBudgetField?: PiAiThinkingTokenBudgetField;
  supportsThinkingTokenBudget?: boolean;
  supportsStrictMode?: boolean;
  cacheControlFormat?: NonNullable<OpenAICompletionsCompat["cacheControlFormat"]>;
  supportsLongCacheRetention?: boolean;
  supportsEagerToolInputStreaming?: boolean;
  supportsCacheControlOnTools?: boolean;
  supportsTemperature?: boolean;
  forceAdaptiveThinking?: boolean;
  allowEmptySignature?: boolean;
  supportsStrictTools?: boolean;
}

type AssertNever<T extends never> = T;
type AssertTrue<T extends true> = T;
type UpstreamCompat = OpenAICompletionsCompat & OpenAIResponsesCompat & AnthropicMessagesCompat & BedrockCompat;

/** 编译期门禁：确保 `PiAiCompatProfile` 的所有字段均被对应协议门禁开放。 */
export type EveryProfileFieldIsOffered = AssertNever<Exclude<keyof PiAiCompatProfile, OfferedCompatField>>;

/** 编译期门禁：确保门禁中所有开放字段均已声明在 `PiAiCompatProfile` 中。 */
export type EveryOfferedFieldIsDocumented = AssertNever<Exclude<OfferedCompatField, keyof PiAiCompatProfile>>;

/** 编译期门禁：确保 `PiAiCompatProfile` 字段类型与上游 pi-ai 定义双向等价。 */
export type EveryProfileFieldMatchesUpstream = AssertTrue<
  PiAiCompatProfile extends Partial<Pick<UpstreamCompat, OfferedCompatField>>
    ? Partial<Pick<UpstreamCompat, OfferedCompatField>> extends PiAiCompatProfile
      ? true
      : false
    : false
>;

/** 单个配置模型条目，可覆盖同名内置目录模型的字段或声明全新模型。 */
export interface PiAiModelProfile {
  /** 模型标识。 */
  id: string;
  /** 展示名称，缺省回退目录名称或模型标识。 */
  name?: string;
  /** 上下文窗口上限（token）。 */
  contextWindow?: number;
  /** 模型输出上限（token）；显式配置时同时记入 `configuredMaxTokens`。 */
  maxTokens?: number;
  /** 支持的输入模态；缺省或空数组时回退目录原值或路由 `defaultInput`。 */
  input?: readonly PiAiModality[];
  /** 推理档位配置；缺省继承目录，false 表示禁推理，非空对象声明支持的档位与线缆值。 */
  reasoningEfforts?: false | PiAiReasoningEfforts;
  /** 模型级协议兼容性开关，逐字段覆盖路由级 `compat`。 */
  compat?: PiAiCompatProfile;
}

/** 针对单个内置目录模型的局部覆写项（模型 id 由外层对象键指定）。 */
export type PiAiModelOverride = Omit<PiAiModelProfile, "id">;

/** 单条路由的模型目录解析输入。 */
export interface RouteCatalogRequest {
  /** MHarness 路由键，将统一写入解析出的每个 `Model.provider`。 */
  provider: string;
  /** 用于查找 pi-ai 内置目录的标识（默认与 `provider` 相同，别名路由可指向内置目录键）。 */
  catalogProvider: string;
  /** 路由级协议覆盖；缺省时沿用目录模型各自协议。 */
  api?: string;
  /** 路由级基础地址覆盖；缺省时沿用目录模型或目录 Provider 地址。 */
  baseUrl?: string;
  /** 显式替换模型列表；缺省时使用内置目录全部模型。 */
  models?: readonly PiAiModelProfile[];
  /** 内置目录模型局部覆写表；不可与 `models` 同时使用。 */
  modelOverrides?: Readonly<Record<string, PiAiModelOverride>>;
  /** 路由级协议兼容性默认开关。 */
  compat?: PiAiCompatProfile;
  /** 未声明上下文窗口时的回退值。 */
  defaultContextWindow: number;
  /** 未声明输出能力时的回退值（不计入 `configuredMaxTokens`）。 */
  defaultMaxTokens: number;
  /** 未声明输入模态时的保守回退值。 */
  defaultInput: Model<Api>["input"];
}

/** 单条路由解析后的模型目录与显式输出上限集合。 */
export interface ResolvedRouteCatalog {
  /** 解析后的 pi-ai 模型列表。 */
  models: readonly Model<Api>[];
  /** 仅包含配置中显式设置了 `maxTokens` 的模型输出上限，不含目录原生值与路由默认回退。 */
  configuredMaxTokens: ReadonlyMap<string, number>;
}

function invalid(provider: string, detail: string): never {
  throw new Error(`pi-ai: provider "${provider}" ${detail}`);
}

function dedupeModalities(modalities: readonly PiAiModality[]): Model<Api>["input"] {
  return [...new Set(modalities)];
}

function declaredInput(configured: readonly PiAiModality[] | undefined): Model<Api>["input"] | undefined {
  return configured === undefined || configured.length === 0 ? undefined : dedupeModalities(configured);
}

function sharedCatalogApi(defaults: ReadonlyMap<string, Model<Api>>): string | undefined {
  const apis = new Set<string>();
  for (const model of defaults.values()) apis.add(model.api);
  return apis.size === 1 ? [...apis][0] : undefined;
}

function isEmptyPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value as object).length === 0;
}

function configuredCompatEntries(compat: PiAiCompatProfile | undefined): readonly (readonly [string, unknown])[] {
  return Object.entries(compat ?? {}).flatMap(([field, value]) => (isEmptyPlainObject(value) ? [] : [[field, value] as const]));
}

function compatProtocols(field: string): readonly string[] {
  return Object.entries(COMPAT_GATES).flatMap(([api, gate]) => (Object.hasOwn(gate, field) && gate[field] === "offer" ? [api] : []));
}

function offeredCompatFields(api: string): readonly string[] {
  return Object.entries(compatGate(api) ?? {}).flatMap(([field, disposition]) => (disposition === "offer" ? [field] : []));
}

function allOfferedCompatFields(): readonly string[] {
  const fields = new Set<string>();
  for (const api of Object.keys(COMPAT_GATES)) {
    for (const field of offeredCompatFields(api)) fields.add(field);
  }
  return [...fields];
}

function assertOfferedCompatFields(provider: string, site: string, compat: PiAiCompatProfile | undefined): void {
  for (const [field, value] of Object.entries(compat ?? {})) {
    if (compatProtocols(field).length === 0) {
      const declared = Object.values(COMPAT_GATES).some((gate) => Object.hasOwn(gate, field));
      if (declared) {
        invalid(provider, `${site} 设置了受限 compat 字段 "${field}"，该字段由 pi-ai 内置目录管理，不允许手工配置`);
      }
      invalid(
        provider,
        `${site} 设置了未知 compat 字段 "${field}"，允许的开关为: ${allOfferedCompatFields().join(", ")}`,
      );
    }
    if (value == null) {
      invalid(provider, `${site} 的 compat 字段 "${field}" 缺少有效值`);
    }
  }
}

interface ModelReasoning {
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
}

const VALID_HARNESS_THINKING_LEVELS: ReadonlySet<string> = new Set(HARNESS_THINKING_LEVELS);

function resolveModelReasoning(
  provider: string,
  entry: PiAiModelProfile,
  base: Model<Api> | undefined,
): ModelReasoning {
  const efforts = entry.reasoningEfforts;
  if (efforts === undefined) {
    if (!base?.reasoning) return { reasoning: false };
    return {
      reasoning: true,
      ...(base.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: { ...base.thinkingLevelMap } }),
    };
  }
  if (efforts === false) return { reasoning: false };
  if ((efforts as unknown) === null || Object.keys(efforts).length === 0) {
    invalid(provider, `model "${entry.id}" 的 reasoningEfforts 不能为空对象`);
  }
  for (const key of Object.keys(efforts)) {
    if (!VALID_HARNESS_THINKING_LEVELS.has(key)) {
      invalid(
        provider,
        `model "${entry.id}" 的 reasoningEfforts 包含未知档位 "${key}"；允许档位为 ${HARNESS_THINKING_LEVELS.join(", ")}`,
      );
    }
  }
  const declared = HARNESS_THINKING_LEVELS.flatMap((level) => {
    const wire = Object.hasOwn(efforts, level) ? efforts[level] : undefined;
    return wire === undefined ? [] : [[level, wire] as const];
  });
  for (const [level, wire] of declared) {
    if (wire === null) {
      if (level !== "none") {
        invalid(provider, `model "${entry.id}" 的 reasoningEfforts.${level} 必须提供非空线缆值，仅 "none" 允许为 null`);
      }
    } else if (wire.length === 0) {
      invalid(provider, `model "${entry.id}" 的 reasoningEfforts.${level} 不能为空字符串`);
    }
  }
  if (!declared.some(([level]) => level !== "none")) {
    invalid(provider, `model "${entry.id}" 的 reasoningEfforts 仅声明了 "none"，非推理模型请设为 false`);
  }
  const map: ThinkingLevelMap = {};
  for (const harnessLevel of HARNESS_THINKING_LEVELS) {
    const piLevel = toPiThinkingLevel(harnessLevel);
    const wire = Object.hasOwn(efforts, harnessLevel) ? efforts[harnessLevel] : undefined;
    if (wire === undefined) {
      // 显式将未声明的档位钉死为 null，避免 pi-ai 对基础档位的默认放行导致配置与实际能力不一致。
      map[piLevel] = null;
    } else if (wire !== null) {
      map[piLevel] = wire;
    }
  }
  return { reasoning: true, thinkingLevelMap: map };
}

type ModelCompat = OpenAICompletionsCompat | OpenAIResponsesCompat | AnthropicMessagesCompat | BedrockCompat;

function resolveModelCompat(
  provider: string,
  entry: PiAiModelProfile,
  route: PiAiCompatProfile | undefined,
  base: Model<Api> | undefined,
  api: string,
): { compat: ModelCompat } | Record<string, never> {
  const gate = compatGate(api);
  const configured: Record<string, unknown> = {};
  for (const [field, value] of configuredCompatEntries(route)) {
    if (!gate || !Object.hasOwn(gate, field) || gate[field] !== "offer") continue;
    configured[field] = value;
  }
  // 在过滤空对象前校验模型级全部显式声明字段，防止空 chatTemplateKwargs/chatTemplateArgs 绕过跨协议检查。
  for (const [field, value] of Object.entries(entry.compat ?? {})) {
    if (!gate || !Object.hasOwn(gate, field) || gate[field] !== "offer") {
      const offered = offeredCompatFields(api);
      invalid(
        provider,
        `model "${entry.id}" 设置了 compat "${field}"，但协议 "${api}" 不支持该开关；仅支持于 ${compatProtocols(field).join(", ")}，`
          + `"${api}" 可用开关为 ${offered.length === 0 ? "无" : offered.join(", ")}`,
      );
    }
    if (!isEmptyPlainObject(value)) {
      configured[field] = value;
    }
  }
  // 仅当协议未切换时继承目录原 compat（浅拷贝防污染全局目录缓存），跨协议覆写时彻底剥离旧协议 compat。
  const inherited = base?.api === api && base.compat !== undefined ? { ...base.compat } : undefined;
  if (Object.keys(configured).length === 0) {
    return inherited === undefined ? {} : { compat: inherited as ModelCompat };
  }
  return { compat: { ...inherited, ...configured } as ModelCompat };
}

/**
 * 解析单条路由的模型目录：合并内置目录元数据、路由级覆盖与模型级声明，并执行兼容性与约束校验。
 * @param request - 路由级目录解析参数。
 * @returns 解析完成的 pi-ai 模型列表与显式配置的输出上限映射。
 * @throws 路由无可用模型、模型缺少协议/地址、覆写目标不存在或 compat/reasoningEfforts 非法时抛出 Error。
 */
export function resolveRouteModels(request: RouteCatalogRequest): ResolvedRouteCatalog {
  const { provider, catalogProvider: catalogKey } = request;
  const defaults = catalogModels(catalogKey);
  const providerBaseUrl = catalogProvider(catalogKey)?.baseUrl;
  const hasExplicitModels = request.models !== undefined;
  const overrides = request.modelOverrides ?? {};

  for (const [id, override] of Object.entries(overrides)) {
    if (id.length === 0) invalid(provider, "modelOverrides 包含空的模型 id");
    if (defaults.size === 0) {
      invalid(provider, `为非内置目录路由设置了 modelOverrides["${id}"]，手工路由请直接在 models 中声明`);
    }
    if (hasExplicitModels) {
      invalid(provider, `同时设置了 models 与 modelOverrides["${id}"]，二者不可并存`);
    }
    if (!defaults.has(id)) {
      invalid(provider, `modelOverrides 指定的模型 "${id}" 不存在于内置目录 "${catalogKey}" 中`);
    }
    if (Object.hasOwn(override, "id")) {
      invalid(provider, `modelOverrides["${id}"] 不可包含 id 字段`);
    }
  }

  if (hasExplicitModels && request.models!.length === 0) {
    invalid(provider, "models 不能为空数组；若需沿用内置目录全部模型请省略 models 字段");
  }

  const entries: readonly PiAiModelProfile[] = hasExplicitModels
    ? request.models!
    : [...defaults.values()].map((model) => ({
        id: model.id,
        ...(Object.hasOwn(overrides, model.id) ? overrides[model.id] : undefined),
      }));

  if (entries.length === 0) {
    invalid(provider, "解析不到任何可用模型；非内置目录路由必须在 models 中显式声明模型列表");
  }

  const routeApi = sharedCatalogApi(defaults);
  assertOfferedCompatFields(provider, "route", request.compat);
  for (const entry of entries) {
    assertOfferedCompatFields(provider, `model "${entry.id}"`, entry.compat);
  }

  const seen = new Set<string>();
  const configuredMaxTokens = new Map<string, number>();
  const fallbackInput = dedupeModalities(request.defaultInput);

  const models = entries.map((entry): Model<Api> => {
    const id = entry.id.trim();
    if (id.length === 0) invalid(provider, "存在空的模型 id");
    if (seen.has(id)) invalid(provider, `重复声明了模型 "${id}"`);
    seen.add(id);

    const base = defaults.get(id);
    const api = request.api ?? base?.api ?? routeApi;
    if (api === undefined) {
      invalid(provider, `model "${id}" 缺少 api 协议声明`);
    }
    const baseUrl = request.baseUrl ?? base?.baseUrl ?? providerBaseUrl;
    if (baseUrl === undefined) {
      invalid(provider, `model "${id}" 缺少 baseUrl 地址声明`);
    }

    const contextWindow = entry.contextWindow ?? base?.contextWindow ?? request.defaultContextWindow;
    if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
      invalid(provider, `model "${id}" 的 contextWindow 必须为正整数`);
    }
    const maxTokens = entry.maxTokens ?? base?.maxTokens ?? request.defaultMaxTokens;
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
      invalid(provider, `model "${id}" 的 maxTokens 必须为正整数`);
    }
    if (entry.maxTokens !== undefined) {
      configuredMaxTokens.set(id, entry.maxTokens);
    }

    // 剥离 base.compat 与 base.thinkingLevelMap，由解析函数显式决定是否保留，防止跨协议覆写或禁推理时残留旧字段。
    const { compat: _baseCompat, thinkingLevelMap: _baseThinkingLevelMap, ...baseRest } = base ?? {};
    const resolvedInput = declaredInput(entry.input) ?? (base ? dedupeModalities(base.input) : [...fallbackInput]);
    const normalizedEntry: PiAiModelProfile = id === entry.id ? entry : { ...entry, id };

    return {
      ...baseRest,
      id,
      name: entry.name ?? base?.name ?? id,
      api,
      provider,
      baseUrl,
      input: resolvedInput,
      cost: base ? { ...base.cost } : { ...NO_COST },
      contextWindow,
      maxTokens,
      ...resolveModelReasoning(provider, normalizedEntry, base),
      ...resolveModelCompat(provider, normalizedEntry, request.compat, base, api),
    };
  });

  // 对路由级 compat 全部显式声明字段做跨协议适用性校验，不因值为空对象而跳过。
  for (const [field] of Object.entries(request.compat ?? {})) {
    const takers = compatProtocols(field);
    if (models.some((model) => takers.includes(model.api))) continue;
    invalid(
      provider,
      `路由级 compat "${field}" 不适用于该路由下任何模型的协议；仅适用于 ${takers.join(", ")}`,
    );
  }

  return { models, configuredMaxTokens };
}
