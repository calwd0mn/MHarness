import { createProvider } from "@earendil-works/pi-ai";
import type { Api, ApiKeyAuth, Model, Provider, ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { catalogProvider } from "./catalog.ts";

const PROTOCOLS: Readonly<Record<string, () => ProviderStreams>> = {
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
  "anthropic-messages": anthropicMessagesApi,
};

/**
 * 返回手工路由或显式协议覆盖允许使用的受控协议标识列表。
 * @returns 受支持的协议名称列表。
 */
export function supportedProtocols(): readonly string[] {
  return Object.keys(PROTOCOLS);
}

function harnessApiKeyAuth(name: string): ApiKeyAuth {
  return {
    name,
    resolve: ({ credential }) =>
      Promise.resolve({
        auth: credential?.key === undefined ? {} : { apiKey: credential.key },
        source: name,
      }),
  };
}

/** 构建单个 pi-ai Provider 实例所需的已解析路由规格。 */
export interface ProviderSpec {
  /** MHarness 路由键，作为 Provider.id 与模型所属 provider。 */
  provider: string;
  /** 内置目录 Provider 标识，用于查找并复用 pi-ai 预置实现。 */
  catalogProvider: string;
  /** 路由展示名称。 */
  displayName: string;
  /** 显式协议覆盖；省略时沿用内置目录 Provider 的原生协议实现。 */
  api?: string;
  /** 路由级基础地址覆盖（仅作元数据展示，实际请求地址由各 Model.baseUrl 决定）。 */
  baseUrl?: string;
  /** 已解析完成的路由模型列表。 */
  models: readonly Model<Api>[];
  /** 路由是否显式配置了 apiKeyEnv 凭据引用；决定是否为无 apiKey 方法的目录 Provider 补充 harness 鉴权入口。 */
  namesCredential: boolean;
}

function routeAuth(spec: ProviderSpec, catalog: Provider | undefined): Provider["auth"] {
  if (catalog === undefined) return { apiKey: harnessApiKeyAuth(spec.displayName) };
  if (catalog.auth.apiKey !== undefined || !spec.namesCredential) return catalog.auth;
  // pi-ai 仅在 Provider 声明了 auth.apiKey 时才会接受请求级 apiKey 覆盖；为 OAuth-only 目录 Provider 补充该入口以支持显式密钥。
  return { ...catalog.auth, apiKey: harnessApiKeyAuth(spec.displayName) };
}

function reuseCatalogProvider(base: Provider, spec: ProviderSpec): Provider {
  const baseUrl = spec.baseUrl ?? base.baseUrl;
  return {
    id: spec.provider,
    name: spec.displayName,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    auth: routeAuth(spec, base),
    getModels: () => spec.models,
    // 通过闭包含持有原 catalog Provider 作为 receiver，避免丢失其内部状态与私有方法绑定。
    stream: (model, context, options) => base.stream(model, context, options),
    streamSimple: (model, context, options) => base.streamSimple(model, context, options),
  };
}

/**
 * 按双路径构建路由对应的 pi-ai Provider：命中内置目录且未覆写协议时直接复用原目录实现，否则按受控协议表组装。
 * @param spec - 已解析的路由规格与模型列表。
 * @returns 可注册到 pi-ai `Models` 集合的 Provider 实例。
 * @throws 路由未命中内置目录或显式覆写了不受支持的协议时抛出 Error。
 */
export function buildProvider(spec: ProviderSpec): Provider {
  const catalog = catalogProvider(spec.catalogProvider);
  if (catalog !== undefined && spec.api === undefined) {
    return reuseCatalogProvider(catalog, spec);
  }

  const factory = spec.api !== undefined && Object.hasOwn(PROTOCOLS, spec.api) ? PROTOCOLS[spec.api] : undefined;
  if (factory === undefined) {
    throw new Error(
      `pi-ai: provider "${spec.provider}" 指定了不受支持的 api "${String(spec.api)}"；`
        + `受支持协议为: ${supportedProtocols().join(", ")}`,
    );
  }

  const baseUrl = spec.baseUrl ?? catalog?.baseUrl;
  return createProvider({
    id: spec.provider,
    name: spec.displayName,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    auth: routeAuth(spec, catalog),
    models: spec.models,
    api: factory(),
  });
}
