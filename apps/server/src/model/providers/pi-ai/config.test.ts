import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { catalogModels } from "./catalog.ts";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_INPUT,
  DEFAULT_MAX_TOKENS,
  MODELS_CONFIG_ENV,
  RESERVED_PROVIDER_ROUTES,
  loadModelsConfig,
  parseModelsConfig,
} from "./config.ts";

test("导出常量与有效配置解析：目录路由、别名路由、手工网关及顶层 default", () => {
  assert.equal(DEFAULT_CONTEXT_WINDOW, 262_144);
  assert.equal(DEFAULT_MAX_TOKENS, 32_768);
  assert.deepEqual(DEFAULT_INPUT, ["text"]);
  assert.deepEqual(RESERVED_PROVIDER_ROUTES, ["mock", "deepseek"]);
  assert.equal(MODELS_CONFIG_ENV, "MHARNESS_MODELS_CONFIG");

  const deepseekModelId = [...catalogModels("deepseek").keys()][0];
  assert.ok(deepseekModelId);

  const parsed = parseModelsConfig({
    default: { provider: "local-vllm", model: "qwen3-coder" },
    providers: {
      openai: {
        apiKeyEnv: "OPENAI_API_KEY",
      },
      "deepseek-pi": {
        catalogProvider: "deepseek",
        displayName: "DeepSeek via Pi-AI",
        apiKeyEnv: "DEEPSEEK_API_KEY",
        baseUrl: "https://proxy.example.com/v1",
      },
      "local-vllm": {
        displayName: "Local vLLM",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKeyEnv: "VLLM_API_KEY",
        headers: { "X-Workspace": "mharness" },
        reasoning: "high",
        thinkingBudgets: { minimal: 1024, low: 2048, medium: 4096, high: 8192 },
        cacheRetention: "short",
        compat: {
          supportsDeveloperRole: false,
          thinkingFormat: "qwen-chat-template",
          thinkingTokenBudgetField: "thinking_token_budget",
        },
        models: [
          {
            id: "qwen3-coder",
            name: "Qwen3 Coder",
            contextWindow: 131_072,
            maxTokens: 16_384,
            input: ["text", "image"],
            reasoningEfforts: { none: null, low: "low", high: "high" },
          },
        ],
      },
    },
  });

  assert.deepEqual(parsed.default, { provider: "local-vllm", model: "qwen3-coder" });
  assert.deepEqual([...parsed.providers.keys()], ["openai", "deepseek-pi", "local-vllm"]);

  const openai = parsed.providers.get("openai");
  assert.equal(openai?.catalogProvider, "openai");
  assert.equal(openai?.displayName, "openai");
  assert.equal(openai?.apiKeyEnv, "OPENAI_API_KEY");
  assert.ok((openai?.piProvider.getModels().length ?? 0) > 0);

  const deepseekPi = parsed.providers.get("deepseek-pi");
  assert.equal(deepseekPi?.catalogProvider, "deepseek");
  assert.equal(deepseekPi?.displayName, "DeepSeek via Pi-AI");
  assert.ok(deepseekPi?.piProvider.getModels().some((m) => m.id === deepseekModelId));

  const vllm = parsed.providers.get("local-vllm");
  assert.equal(vllm?.reasoning, "high");
  assert.deepEqual(vllm?.thinkingBudgets, { minimal: 1024, low: 2048, medium: 4096, high: 8192 });
  assert.equal(vllm?.cacheRetention, "short");
  assert.deepEqual(vllm?.headers, { "X-Workspace": "mharness" });
  assert.deepEqual([...(vllm?.configuredMaxTokens.entries() ?? [])], [["qwen3-coder", 16_384]]);
});

test("拒绝与保留路由 mock / deepseek 冲突的配置", () => {
  assert.throws(
    () => parseModelsConfig({ providers: { mock: { api: "openai-completions", baseUrl: "https://a.test/v1", models: [{ id: "m" }] } } }),
    /mock/,
  );
  assert.throws(
    () => parseModelsConfig({ providers: { deepseek: { apiKeyEnv: "DEEPSEEK_API_KEY" } } }),
    /deepseek/,
  );
});

test("baseUrl 安全校验拒绝非 HTTP(S)、userinfo、query 与 fragment", () => {
  for (const badUrl of [
    "ftp://example.com/v1",
    "file:///etc/passwd",
    "https://user:pass@example.com/v1",
    "https://example.com/v1?key=1",
    "https://example.com/v1#frag",
    "not-a-url",
  ]) {
    assert.throws(
      () =>
        parseModelsConfig({
          providers: {
            gw: {
              api: "openai-completions",
              baseUrl: badUrl,
              models: [{ id: "m1" }],
            },
          },
        }),
      /baseUrl/,
      `应拒绝非法 baseUrl: ${badUrl}`,
    );
  }
});

test("headers 合法性校验拒绝非法 header 名称或含换行的值", () => {
  assert.throws(
    () =>
      parseModelsConfig({
        providers: {
          gw: {
            api: "openai-completions",
            baseUrl: "https://gw.example.com/v1",
            headers: { "Bad Header Name": "ok" },
            models: [{ id: "m1" }],
          },
        },
      }),
    /header/,
  );

  assert.throws(
    () =>
      parseModelsConfig({
        providers: {
          gw: {
            api: "openai-completions",
            baseUrl: "https://gw.example.com/v1",
            headers: { "X-Test": "line1\r\nInjected: yes" },
            models: [{ id: "m1" }],
          },
        },
      }),
    /header/,
  );
});

test("手工路由缺少 api、baseUrl 或非空 models 时抛错", () => {
  assert.throws(
    () =>
      parseModelsConfig({
        providers: {
          gw: { baseUrl: "https://gw.example.com/v1", models: [{ id: "m1" }] },
        },
      }),
    /api/,
  );

  assert.throws(
    () =>
      parseModelsConfig({
        providers: {
          gw: { api: "openai-completions", models: [{ id: "m1" }] },
        },
      }),
    /baseUrl/,
  );

  assert.throws(
    () =>
      parseModelsConfig({
        providers: {
          gw: { api: "openai-completions", baseUrl: "https://gw.example.com/v1", models: [] },
        },
      }),
    /模型|models/,
  );
});

test("顶层 default 校验路由与模型存在性，并允许指向保留路由 mock / deepseek", () => {
  const builtinMock = parseModelsConfig({
    default: { provider: "mock", model: "test-model" },
    providers: {},
  });
  assert.deepEqual(builtinMock.default, { provider: "mock", model: "test-model" });

  const builtinDeepseek = parseModelsConfig({
    default: { provider: "deepseek", model: "deepseek-chat" },
    providers: {},
  });
  assert.deepEqual(builtinDeepseek.default, { provider: "deepseek", model: "deepseek-chat" });

  assert.throws(
    () => parseModelsConfig({ default: { provider: "missing-route", model: "m1" }, providers: {} }),
    /missing-route/,
  );

  assert.throws(
    () =>
      parseModelsConfig({
        default: { provider: "gw", model: "nonexistent-model" },
        providers: {
          gw: { api: "openai-completions", baseUrl: "https://gw.example.com/v1", models: [{ id: "m1" }] },
        },
      }),
    /nonexistent-model/,
  );

  assert.throws(
    () => parseModelsConfig({ default: { provider: "mock", model: "   " }, providers: {} }),
    /model/,
  );
});

test("loadModelsConfig 处理默认路径缺失降级、非 ENOENT 错误、空白 envPath、缺失 envPath 与畸形 JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-pi-ai-config-"));
  try {
    // 1. 未设 envPath 且默认路径 ENOENT -> 优雅返回空配置
    const missingDefault = await loadModelsConfig({ defaultPath: join(dir, "missing.json") });
    assert.equal(missingDefault.default, undefined);
    assert.equal(missingDefault.providers.size, 0);

    // 2. 默认路径遇到非 ENOENT（目录 EISDIR）-> fail-fast
    await assert.rejects(() => loadModelsConfig({ defaultPath: dir }));

    // 3. envPath 为空串或全空白 -> fail-fast
    await assert.rejects(() => loadModelsConfig({ defaultPath: join(dir, "missing.json"), envPath: "" }), /MHARNESS_MODELS_CONFIG/);
    await assert.rejects(() => loadModelsConfig({ defaultPath: join(dir, "missing.json"), envPath: "   " }), /MHARNESS_MODELS_CONFIG/);

    // 4. 显式 envPath 指向不存在文件 -> fail-fast
    await assert.rejects(() =>
      loadModelsConfig({ defaultPath: join(dir, "missing.json"), envPath: join(dir, "explicit-missing.json") }),
    );

    // 5. 畸形 JSON -> fail-fast
    const badJsonPath = join(dir, "bad.json");
    await writeFile(badJsonPath, "{ invalid json", "utf8");
    await assert.rejects(() => loadModelsConfig({ defaultPath: badJsonPath }), /JSON/);

    // 6. 合法文件经 envPath 加载成功
    const validPath = join(dir, "valid.json");
    await writeFile(
      validPath,
      JSON.stringify({
        default: { provider: "gw", model: "m1" },
        providers: {
          gw: { api: "openai-completions", baseUrl: "https://gw.example.com/v1", models: [{ id: "m1" }] },
        },
      }),
      "utf8",
    );
    const loaded = await loadModelsConfig({ defaultPath: join(dir, "missing.json"), envPath: validPath });
    assert.deepEqual(loaded.default, { provider: "gw", model: "m1" });
    assert.equal(loaded.providers.size, 1);

    // 7. 合法 JSON 但语义非法（如含保留路由 mock）-> fail-fast
    const semanticInvalidPath = join(dir, "semantic-invalid.json");
    await writeFile(
      semanticInvalidPath,
      JSON.stringify({
        providers: {
          mock: { api: "openai-completions", baseUrl: "https://gw.example.com/v1", models: [{ id: "m1" }] },
        },
      }),
      "utf8",
    );
    await assert.rejects(() => loadModelsConfig({ defaultPath: semanticInvalidPath }), /mock/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("回归：拒绝 JSON __proto__/constructor/prototype 键、路由键首尾空白及目录路由 models: []", () => {
  const protoProviders = JSON.parse(
    '{"providers":{"__proto__":{"api":"openai-completions","baseUrl":"https://gw.example.com/v1","models":[{"id":"m1"}]}}}',
  ) as unknown;
  assert.throws(() => parseModelsConfig(protoProviders), /__proto__/);

  const protoHeaders = JSON.parse(
    '{"providers":{"gw":{"api":"openai-completions","baseUrl":"https://gw.example.com/v1","headers":{"__proto__":"bad"},"models":[{"id":"m1"}]}}}',
  ) as unknown;
  assert.throws(() => parseModelsConfig(protoHeaders), /__proto__/);

  assert.throws(
    () =>
      parseModelsConfig({
        providers: {
          " gw ": { api: "openai-completions", baseUrl: "https://gw.example.com/v1", models: [{ id: "m1" }] },
        },
      }),
    /空白/,
  );

  assert.throws(
    () =>
      parseModelsConfig({
        providers: {
          "deepseek-pi": { catalogProvider: "deepseek", models: [] },
        },
      }),
  );
});
