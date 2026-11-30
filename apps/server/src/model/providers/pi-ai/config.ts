import { readFile } from "node:fs/promises";
import type { CacheRetention, ChatTemplateKwargValue, Provider, ThinkingBudgets } from "@earendil-works/pi-ai";
import { z } from "zod";
import {
  CACHE_CONTROL_FORMATS,
  CHAT_TEMPLATE_VARS,
  HARNESS_THINKING_LEVELS,
  MAX_TOKENS_FIELDS,
  MODALITIES,
  SUPPORTED_THINKING_FORMATS,
  THINKING_TOKEN_BUDGET_FIELDS,
  resolveRouteModels,
} from "./catalog.ts";
import type {
  HarnessThinkingLevel,
  PiAiCompatProfile,
  PiAiModality,
  PiAiModelOverride,
  PiAiModelProfile,
  PiAiReasoningEfforts,
} from "./catalog.ts";
import { buildProvider, supportedProtocols } from "./provider.ts";

/** 模型未声明且内置目录缺失时的默认上下文窗口（token）。 */
export const DEFAULT_CONTEXT_WINDOW = 262_144;

/** 模型未声明且内置目录缺失时的默认输出能力（token），不自动作为请求 maxOutputTokens。 */
export const DEFAULT_MAX_TOKENS = 32_768;

/** 手工声明模型未指定 input 时的保守默认输入模态。 */
export const DEFAULT_INPUT = ["text"] as const satisfies readonly PiAiModality[];

/** MHarness 保留的不可覆盖内置 Provider 路由键。 */
export const RESERVED_PROVIDER_ROUTES = ["mock", "deepseek"] as const;

/** 覆盖默认 `config/models.json` 路径的环境变量名。 */
export const MODELS_CONFIG_ENV = "MHARNESS_MODELS_CONFIG";

/** 单条已校验并构建完成的 pi-ai Provider 路由配置快照。 */
export interface ResolvedPiAiProviderProfile {
  /** MHarness 路由键。 */
  readonly provider: string;
  /** 查找内置目录所用的 Provider 标识（默认等于 `provider`）。 */
  readonly catalogProvider: string;
  /** 路由展示名称。 */
  readonly displayName: string;
  /** 凭据环境变量名（仅引用变量名，不存放密钥值）。 */
  readonly apiKeyEnv?: string;
  /** 附带给远端的自定义 HTTP 请求头。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 路由级默认推理档位；单次请求显式 `reasoningEffort` 优先于该值。 */
  readonly reasoning?: HarnessThinkingLevel;
  /** 推理 token 预算表。 */
  readonly thinkingBudgets?: Readonly<ThinkingBudgets>;
  /** 提示词缓存保留策略。 */
  readonly cacheRetention?: CacheRetention;
  /** 仅包含配置中显式设置了 `maxTokens` 的模型输出上限。 */
  readonly configuredMaxTokens: ReadonlyMap<string, number>;
  /** 已构建完成、可直接注册到 pi-ai `Models` 的 Provider 实例。 */
  readonly piProvider: Provider;
}

/** 静态多提供方模型配置文件的已校验解析结果。 */
export type ResolvedModelsConfig = Readonly<{
  /** 可选的默认激活路由与模型。 */
  default?: Readonly<{ provider: string; model: string }>;
  /** 按路由键索引的已解析 pi-ai Provider 集合。 */
  providers: ReadonlyMap<string, ResolvedPiAiProviderProfile>;
}>;

const nonEmptyTrimmedString = z.string().trim().min(1);
const positiveSafeInt = z.number().int().min(1);

const modalitySchema = z.enum(MODALITIES as [PiAiModality, ...PiAiModality[]]);
const harnessThinkingLevelSchema = z.enum(
  HARNESS_THINKING_LEVELS as [HarnessThinkingLevel, ...HarnessThinkingLevel[]],
);
const thinkingFormatSchema = z.enum(
  SUPPORTED_THINKING_FORMATS as [(typeof SUPPORTED_THINKING_FORMATS)[number], ...(typeof SUPPORTED_THINKING_FORMATS)[number][]],
);
const maxTokensFieldSchema = z.enum(
  MAX_TOKENS_FIELDS as [(typeof MAX_TOKENS_FIELDS)[number], ...(typeof MAX_TOKENS_FIELDS)[number][]],
);
const cacheControlFormatSchema = z.enum(
  CACHE_CONTROL_FORMATS as [(typeof CACHE_CONTROL_FORMATS)[number], ...(typeof CACHE_CONTROL_FORMATS)[number][]],
);
const chatTemplateVarSchema = z.enum(
  CHAT_TEMPLATE_VARS as [(typeof CHAT_TEMPLATE_VARS)[number], ...(typeof CHAT_TEMPLATE_VARS)[number][]],
);
const thinkingTokenBudgetFieldSchema = z.enum(
  THINKING_TOKEN_BUDGET_FIELDS as [
    (typeof THINKING_TOKEN_BUDGET_FIELDS)[number],
    ...(typeof THINKING_TOKEN_BUDGET_FIELDS)[number][],
  ],
);

const chatTemplateKwargSchema: z.ZodType<ChatTemplateKwargValue> = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.strictObject({
    $var: chatTemplateVarSchema,
    omitWhenOff: z.boolean().optional(),
  }),
]);

const compatProfileSchema: z.ZodType<PiAiCompatProfile> = z.strictObject({
  supportsStore: z.boolean().optional(),
  supportsDeveloperRole: z.boolean().optional(),
  supportsReasoningEffort: z.boolean().optional(),
  supportsUsageInStreaming: z.boolean().optional(),
  supportsFinishReason: z.boolean().optional(),
  maxTokensField: maxTokensFieldSchema.optional(),
  requiresToolResultName: z.boolean().optional(),
  requiresAssistantAfterToolResult: z.boolean().optional(),
  requiresThinkingAsText: z.boolean().optional(),
  requiresReasoningContentOnAssistantMessages: z.boolean().optional(),
  thinkingFormat: thinkingFormatSchema.optional(),
  chatTemplateKwargs: z.record(z.string(), chatTemplateKwargSchema).optional(),
  chatTemplateArgs: z.record(z.string(), chatTemplateKwargSchema).optional(),
  thinkingTokenBudgetField: thinkingTokenBudgetFieldSchema.optional(),
  supportsThinkingTokenBudget: z.boolean().optional(),
  supportsStrictMode: z.boolean().optional(),
  cacheControlFormat: cacheControlFormatSchema.optional(),
  supportsLongCacheRetention: z.boolean().optional(),
  supportsEagerToolInputStreaming: z.boolean().optional(),
  supportsCacheControlOnTools: z.boolean().optional(),
  supportsTemperature: z.boolean().optional(),
  forceAdaptiveThinking: z.boolean().optional(),
  allowEmptySignature: z.boolean().optional(),
  supportsStrictTools: z.boolean().optional(),
});

const reasoningEffortsSchema: z.ZodType<PiAiReasoningEfforts> = z.partialRecord(
  harnessThinkingLevelSchema,
  z.union([z.string(), z.null()]),
);

const modelFieldsShape = {
  name: nonEmptyTrimmedString.optional(),
  contextWindow: positiveSafeInt.optional(),
  maxTokens: positiveSafeInt.optional(),
  input: z.array(modalitySchema).optional(),
  reasoningEfforts: z.union([z.literal(false), reasoningEffortsSchema]).optional(),
  compat: compatProfileSchema.optional(),
};

const modelProfileSchema: z.ZodType<PiAiModelProfile> = z.strictObject({
  id: nonEmptyTrimmedString,
  ...modelFieldsShape,
});

const modelOverrideSchema: z.ZodType<PiAiModelOverride> = z.strictObject(modelFieldsShape);

const thinkingBudgetsSchema: z.ZodType<ThinkingBudgets> = z.strictObject({
  minimal: positiveSafeInt.optional(),
  low: positiveSafeInt.optional(),
  medium: positiveSafeInt.optional(),
  high: positiveSafeInt.optional(),
});

const protocolNames = supportedProtocols();
const apiProtocolSchema = z.enum(protocolNames as [string, ...string[]]);

const providerProfileSchema = z.strictObject({
  catalogProvider: nonEmptyTrimmedString.optional(),
  apiKeyEnv: nonEmptyTrimmedString.optional(),
  displayName: nonEmptyTrimmedString.optional(),
  api: apiProtocolSchema.optional(),
  baseUrl: nonEmptyTrimmedString.optional(),
  models: z.array(modelProfileSchema).min(1).optional(),
  modelOverrides: z.record(z.string(), modelOverrideSchema).optional(),
  compat: compatProfileSchema.optional(),
  defaultContextWindow: positiveSafeInt.optional(),
  defaultMaxTokens: positiveSafeInt.optional(),
  defaultInput: z.array(modalitySchema).min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  reasoning: harnessThinkingLevelSchema.optional(),
  thinkingBudgets: thinkingBudgetsSchema.optional(),
  cacheRetention: z.enum(["none", "short", "long"]).optional(),
});

/** `config/models.json` 的 zod v4 校验 Schema。 */
export const modelsConfigSchema = z.strictObject({
  default: z
    .strictObject({
      provider: nonEmptyTrimmedString,
      model: nonEmptyTrimmedString,
    })
    .optional(),
  providers: z.record(z.string(), providerProfileSchema).default({}),
});

const RESERVED_SET: ReadonlySet<string> = new Set(RESERVED_PROVIDER_ROUTES);
const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function assertNoPrototypePollutionKeys(value: unknown, path = "$"): void {
  if (typeof value !== "object" || value === null) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoPrototypePollutionKeys(value[i], `${path}[${i}]`);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  // 使用 Object.keys 检查自有键，拦截 JSON.parse 产生的 "__proto__" 等原型污染键被 zod 静默丢弃。
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new Error(`pi-ai: 配置路径 ${path} 包含非法保留键 "${key}"`);
    }
    assertNoPrototypePollutionKeys(record[key], `${path}.${key}`);
  }
}

function assertValidBaseUrl(provider: string, baseUrl: string): void {
  const endpoint = URL.parse(baseUrl);
  if (!endpoint || !/^https?:\/\//i.test(baseUrl) || endpoint.username || endpoint.password || /[?#]/.test(baseUrl)) {
    throw new Error(`pi-ai: provider "${provider}" 的 baseUrl 必须是无用户信息、查询参数和片段的 HTTP(S) URL`);
  }
}

function assertValidHeaders(provider: string, headers: Readonly<Record<string, string>> | undefined): void {
  for (const [name, value] of Object.entries(headers ?? {})) {
    try {
      new Headers([[name, value]]);
    } catch {
      throw new Error(`pi-ai: provider "${provider}" 的 header "${name}" 不符合 HTTP 标头规范`);
    }
  }
}

/**
 * 校验并解析原始配置对象为可直接装配 `PiAiAdapter` 的不可变配置快照。
 * @param raw - 待校验的 JSON 解析结果。
 * @returns 已完成目录合并、Provider 构建与顶层 `default` 校验的配置对象。
 * @throws Schema 非法、包含原型污染键、与保留路由冲突、baseUrl/headers 非法、手工路由不可服务或顶层 `default` 目标不存在时抛出 Error。
 */
export function parseModelsConfig(raw: unknown): ResolvedModelsConfig {
  assertNoPrototypePollutionKeys(raw);
  const parsed = modelsConfigSchema.parse(raw);
  const providers = new Map<string, ResolvedPiAiProviderProfile>();

  for (const [provider, source] of Object.entries(parsed.providers)) {
    if (provider.trim().length === 0 || provider !== provider.trim()) {
      throw new Error(`pi-ai: provider 路由键 "${provider}" 不能为空或包含首尾空白`);
    }
    if (RESERVED_SET.has(provider)) {
      throw new Error(
        `pi-ai: provider "${provider}" 与内置不可覆盖路由冲突（保留路由: ${RESERVED_PROVIDER_ROUTES.join(", ")}）`,
      );
    }
    if (source.baseUrl !== undefined) {
      assertValidBaseUrl(provider, source.baseUrl);
    }
    assertValidHeaders(provider, source.headers);

    const catalogKey = source.catalogProvider ?? provider;
    const displayName = source.displayName ?? provider;
    const defaultInput: PiAiModality[] = [...(source.defaultInput ?? DEFAULT_INPUT)];

    const catalog = resolveRouteModels({
      provider,
      catalogProvider: catalogKey,
      ...(source.api === undefined ? {} : { api: source.api }),
      ...(source.baseUrl === undefined ? {} : { baseUrl: source.baseUrl }),
      ...(source.models === undefined ? {} : { models: source.models }),
      ...(source.modelOverrides === undefined ? {} : { modelOverrides: source.modelOverrides }),
      ...(source.compat === undefined ? {} : { compat: source.compat }),
      defaultContextWindow: source.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW,
      defaultMaxTokens: source.defaultMaxTokens ?? DEFAULT_MAX_TOKENS,
      defaultInput,
    });

    const piProvider = buildProvider({
      provider,
      catalogProvider: catalogKey,
      displayName,
      ...(source.api === undefined ? {} : { api: source.api }),
      ...(source.baseUrl === undefined ? {} : { baseUrl: source.baseUrl }),
      models: catalog.models,
      namesCredential: source.apiKeyEnv !== undefined,
    });

    const resolvedProfile: ResolvedPiAiProviderProfile = Object.freeze({
      provider,
      catalogProvider: catalogKey,
      displayName,
      ...(source.apiKeyEnv === undefined ? {} : { apiKeyEnv: source.apiKeyEnv }),
      ...(source.headers === undefined ? {} : { headers: Object.freeze({ ...source.headers }) }),
      ...(source.reasoning === undefined ? {} : { reasoning: source.reasoning }),
      ...(source.thinkingBudgets === undefined ? {} : { thinkingBudgets: Object.freeze({ ...source.thinkingBudgets }) }),
      ...(source.cacheRetention === undefined ? {} : { cacheRetention: source.cacheRetention }),
      configuredMaxTokens: catalog.configuredMaxTokens,
      piProvider,
    });
    providers.set(provider, resolvedProfile);
  }

  let defaultRoute: Readonly<{ provider: string; model: string }> | undefined;
  if (parsed.default !== undefined) {
    const { provider, model } = parsed.default;
    if (!RESERVED_SET.has(provider)) {
      const target = providers.get(provider);
      if (!target) {
        throw new Error(`pi-ai: default.provider "${provider}" 未在 providers 或内置路由中声明`);
      }
      if (!target.piProvider.getModels().some((item) => item.id === model)) {
        throw new Error(`pi-ai: default.model "${model}" 不存在于路由 "${provider}" 的模型列表中`);
      }
    }
    defaultRoute = Object.freeze({ provider, model });
  }

  return Object.freeze({
    ...(defaultRoute === undefined ? {} : { default: defaultRoute }),
    providers,
  });
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

/**
 * 从磁盘加载并校验 `config/models.json`。
 * 未显式指定 `envPath` 且默认路径报 `ENOENT` 时优雅返回空配置；显式路径空白/缺失、非 `ENOENT` 文件错误、JSON 畸形或校验失败均立即抛错。
 * @param options - 默认配置文件路径与可选的环境变量覆盖路径。
 * @returns 已校验的静态多提供方模型配置。
 */
export async function loadModelsConfig(options: {
  readonly defaultPath: string;
  readonly envPath?: string;
}): Promise<ResolvedModelsConfig> {
  const explicit = options.envPath !== undefined;
  if (explicit && options.envPath!.trim().length === 0) {
    throw new Error(`${MODELS_CONFIG_ENV} 必须指定非空的配置文件路径`);
  }
  const targetPath = explicit ? options.envPath!.trim() : options.defaultPath;

  let text: string;
  try {
    text = await readFile(targetPath, "utf8");
  } catch (error: unknown) {
    if (!explicit && isEnoent(error)) {
      return Object.freeze({ providers: new Map() });
    }
    throw error;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`无法解析模型配置文件 JSON (${targetPath})`, { cause: error });
  }

  return parseModelsConfig(raw);
}
