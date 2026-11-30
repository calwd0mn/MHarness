import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogProvider, resolveRouteModels } from "./catalog.ts";
import { buildProvider, supportedProtocols } from "./provider.ts";

const defaults = {
  defaultContextWindow: 262_144,
  defaultMaxTokens: 32_768,
  defaultInput: ["text"] as ("text" | "image")[],
};

const testAuthCtx = {
  env: async () => undefined,
  fileExists: async () => false,
};

test("supportedProtocols 返回受控协议表", () => {
  assert.deepEqual(supportedProtocols(), [
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
  ]);
});

test("命中内置目录（含别名）且未覆写 api 时复用目录 Provider，并在无 apiKey 方法且声明凭据时补充 harness apiKey", async () => {
  const deepseekCatalog = resolveRouteModels({
    provider: "deepseek-pi",
    catalogProvider: "deepseek",
    baseUrl: "https://proxy.example.com/v1",
    ...defaults,
  });

  const reused = buildProvider({
    provider: "deepseek-pi",
    catalogProvider: "deepseek",
    displayName: "DeepSeek Pi",
    baseUrl: "https://proxy.example.com/v1",
    models: deepseekCatalog.models,
    namesCredential: true,
  });

  assert.equal(reused.id, "deepseek-pi");
  assert.equal(reused.name, "DeepSeek Pi");
  assert.equal(reused.baseUrl, "https://proxy.example.com/v1");
  assert.deepEqual(reused.getModels(), deepseekCatalog.models);
  assert.equal(reused.auth, catalogProvider("deepseek")?.auth);

  // 对无内置 apiKey 方法的 OAuth-only 目录 Provider（openai-codex），声明凭据时补充 harness apiKey 方法
  const codexBase = catalogProvider("openai-codex");
  assert.ok(codexBase, "内置目录应包含 openai-codex");
  assert.equal(codexBase.auth.apiKey, undefined);

  const codexModels = resolveRouteModels({
    provider: "codex-keyed",
    catalogProvider: "openai-codex",
    ...defaults,
  }).models;

  const codexKeyed = buildProvider({
    provider: "codex-keyed",
    catalogProvider: "openai-codex",
    displayName: "Codex Keyed",
    models: codexModels,
    namesCredential: true,
  });
  assert.ok(codexKeyed.auth.apiKey !== undefined);
  const resolvedAuth = await codexKeyed.auth.apiKey.resolve({
    ctx: testAuthCtx,
    credential: { type: "api_key", key: "sk-test-token" },
    signal: new AbortController().signal,
  });
  assert.ok(resolvedAuth !== undefined);
  assert.deepEqual(resolvedAuth.auth, { apiKey: "sk-test-token" });

  const codexKeyless = buildProvider({
    provider: "codex-keyless",
    catalogProvider: "openai-codex",
    displayName: "Codex Keyless",
    models: codexModels,
    namesCredential: false,
  });
  assert.equal(codexKeyless.auth.apiKey, undefined);
});

test("手工声明路由与显式覆写 api 的目录路由均通过受控协议表构建 Provider", async () => {
  const customCatalog = resolveRouteModels({
    provider: "custom-gw",
    catalogProvider: "custom-gw",
    api: "openai-completions",
    baseUrl: "https://gw.example.com/v1",
    models: [{ id: "m1" }],
    ...defaults,
  });

  const customProvider = buildProvider({
    provider: "custom-gw",
    catalogProvider: "custom-gw",
    displayName: "Custom Gateway",
    api: "openai-completions",
    baseUrl: "https://gw.example.com/v1",
    models: customCatalog.models,
    namesCredential: false,
  });

  assert.equal(customProvider.id, "custom-gw");
  assert.equal(customProvider.name, "Custom Gateway");
  assert.equal(customProvider.baseUrl, "https://gw.example.com/v1");
  assert.deepEqual(customProvider.getModels(), customCatalog.models);
  assert.ok(customProvider.auth.apiKey !== undefined);
  const noKeyAuth = await customProvider.auth.apiKey.resolve({
    ctx: testAuthCtx,
    signal: new AbortController().signal,
  });
  assert.ok(noKeyAuth !== undefined);
  assert.deepEqual(noKeyAuth.auth, {});

  // 显式覆写 api 时，即使命中内置目录也走协议表构建并保留原目录 auth
  const repointedCatalog = resolveRouteModels({
    provider: "deepseek-anthropic",
    catalogProvider: "deepseek",
    api: "anthropic-messages",
    baseUrl: "https://anthropic-proxy.example.com",
    ...defaults,
  });

  const repointed = buildProvider({
    provider: "deepseek-anthropic",
    catalogProvider: "deepseek",
    displayName: "DeepSeek Anthropic",
    api: "anthropic-messages",
    baseUrl: "https://anthropic-proxy.example.com",
    models: repointedCatalog.models,
    namesCredential: true,
  });

  assert.equal(repointed.id, "deepseek-anthropic");
  assert.equal(repointed.auth, catalogProvider("deepseek")?.auth);
  assert.equal(repointed.getModels().every((m) => m.api === "anthropic-messages"), true);
  // 跨协议覆写 api 且未配置新 compat 时，不得残留旧协议的 compat
  for (const model of repointed.getModels()) {
    assert.equal(model.compat, undefined);
  }

  // 覆写 api 但省略 baseUrl 时，Provider 元数据 baseUrl 回退到内置目录 baseUrl
  const repointedDefaultUrl = buildProvider({
    provider: "deepseek-anthropic-default-url",
    catalogProvider: "deepseek",
    displayName: "DeepSeek Anthropic Default URL",
    api: "anthropic-messages",
    models: resolveRouteModels({
      provider: "deepseek-anthropic-default-url",
      catalogProvider: "deepseek",
      api: "anthropic-messages",
      ...defaults,
    }).models,
    namesCredential: true,
  });
  assert.equal(repointedDefaultUrl.baseUrl, catalogProvider("deepseek")?.baseUrl);
});

test("显式传入不受支持的 api 或原型链键时抛错并列出受支持协议名", () => {
  const customCatalog = resolveRouteModels({
    provider: "custom-gw",
    catalogProvider: "custom-gw",
    api: "openai-completions",
    baseUrl: "https://gw.example.com/v1",
    models: [{ id: "m1" }],
    ...defaults,
  });

  for (const badApi of ["bedrock-converse-stream", "toString", "constructor", "__proto__"]) {
    assert.throws(
      () =>
        buildProvider({
          provider: "custom-gw",
          catalogProvider: "custom-gw",
          displayName: "Custom Gateway",
          api: badApi,
          baseUrl: "https://gw.example.com/v1",
          models: customCatalog.models,
          namesCredential: true,
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(badApi));
        assert.match(error.message, /openai-completions/);
        assert.match(error.message, /openai-responses/);
        assert.match(error.message, /anthropic-messages/);
        return true;
      },
    );
  }
});
