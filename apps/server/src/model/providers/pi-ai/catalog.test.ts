import assert from "node:assert/strict";
import { test } from "node:test";
import {
  catalogModels,
  catalogProvider,
  catalogProviderIds,
  fromPiThinkingLevel,
  resolveRouteModels,
  toPiThinkingLevel,
} from "./catalog.ts";

const defaults = {
  defaultContextWindow: 262_144,
  defaultMaxTokens: 32_768,
  defaultInput: ["text"] as ("text" | "image")[],
};

test("内置目录路由保留目录原模态并将 model.provider 改写为路由键", () => {
  assert.ok(catalogProviderIds().includes("openai"));
  assert.ok(catalogProvider("openai") !== undefined);
  assert.equal(catalogProvider("custom-nonexistent-provider"), undefined);

  const rawOpenai = catalogModels("openai");
  assert.ok(rawOpenai.size > 0);
  const visionModel = [...rawOpenai.values()].find((m) => m.input.includes("image"));
  assert.ok(visionModel, "内置 openai 目录应包含支持 image 的模型");

  const resolved = resolveRouteModels({
    provider: "openai-main",
    catalogProvider: "openai",
    ...defaults,
  });

  assert.equal(resolved.models.length, rawOpenai.size);
  assert.equal(resolved.configuredMaxTokens.size, 0);
  for (const model of resolved.models) {
    assert.equal(model.provider, "openai-main");
  }
  const matched = resolved.models.find((m) => m.id === visionModel.id);
  assert.deepEqual(matched?.input, visionModel.input);
});

test("别名路由 deepseek-pi 复用内置 deepseek 目录", () => {
  const rawDeepseek = catalogModels("deepseek");
  assert.ok(rawDeepseek.size > 0);

  const resolved = resolveRouteModels({
    provider: "deepseek-pi",
    catalogProvider: "deepseek",
    baseUrl: "https://proxy.example.com/v1",
    ...defaults,
  });

  assert.equal(resolved.models.length, rawDeepseek.size);
  for (const model of resolved.models) {
    assert.equal(model.provider, "deepseek-pi");
    assert.equal(model.baseUrl, "https://proxy.example.com/v1");
  }
});

test("models 替换列表继承同名目录字段、单协议新增模型继承共享协议，且 configuredMaxTokens 仅记录显式配置", () => {
  const rawDeepseek = catalogModels("deepseek");
  const existing = [...rawDeepseek.values()][0];
  assert.ok(existing);

  const resolved = resolveRouteModels({
    provider: "deepseek-pi",
    catalogProvider: "deepseek",
    models: [
      { id: existing.id },
      { id: "deepseek-next-preview", name: "DeepSeek Next", maxTokens: 16_384 },
      { id: "deepseek-fallback-only" },
    ],
    ...defaults,
  });

  assert.equal(resolved.models.length, 3);
  const [m0, m1, m2] = resolved.models;
  assert.equal(m0.id, existing.id);
  assert.equal(m0.contextWindow, existing.contextWindow);
  assert.equal(m0.maxTokens, existing.maxTokens);
  assert.deepEqual(m0.input, existing.input);

  assert.equal(m1.id, "deepseek-next-preview");
  assert.equal(m1.name, "DeepSeek Next");
  assert.equal(m1.api, existing.api);
  assert.equal(m1.contextWindow, 262_144);
  assert.equal(m1.maxTokens, 16_384);
  assert.deepEqual(m1.input, ["text"]);

  assert.equal(m2.id, "deepseek-fallback-only");
  assert.equal(m2.maxTokens, 32_768);

  // configuredMaxTokens 仅记录显式配置了 maxTokens 的条目，不含目录原生值与 defaultMaxTokens 回退
  assert.deepEqual([...resolved.configuredMaxTokens.entries()], [["deepseek-next-preview", 16_384]]);
});

test("modelOverrides 仅覆写指定目录模型，冲突或不存在时抛错", () => {
  const rawDeepseek = catalogModels("deepseek");
  const ids = [...rawDeepseek.keys()];
  assert.ok(ids.length >= 2);
  const [targetId, untouchedId] = ids;

  const resolved = resolveRouteModels({
    provider: "deepseek-pi",
    catalogProvider: "deepseek",
    modelOverrides: {
      [targetId]: { maxTokens: 4_096, input: ["text"] },
    },
    ...defaults,
  });

  assert.equal(resolved.models.length, rawDeepseek.size);
  const updated = resolved.models.find((m) => m.id === targetId);
  const untouched = resolved.models.find((m) => m.id === untouchedId);
  assert.equal(updated?.maxTokens, 4_096);
  assert.deepEqual(updated?.input, ["text"]);
  assert.equal(untouched?.maxTokens, rawDeepseek.get(untouchedId)?.maxTokens);
  assert.deepEqual([...resolved.configuredMaxTokens.entries()], [[targetId, 4_096]]);

  assert.throws(
    () =>
      resolveRouteModels({
        provider: "deepseek-pi",
        catalogProvider: "deepseek",
        models: [{ id: targetId }],
        modelOverrides: { [targetId]: { maxTokens: 4_096 } },
        ...defaults,
      }),
    /modelOverrides/,
  );

  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "openai-completions",
        baseUrl: "https://gw.example.com/v1",
        modelOverrides: { "m-1": { maxTokens: 4_096 } },
        ...defaults,
      }),
    /modelOverrides/,
  );

  assert.throws(
    () =>
      resolveRouteModels({
        provider: "deepseek-pi",
        catalogProvider: "deepseek",
        modelOverrides: { "non-existent-model": { maxTokens: 4_096 } },
        ...defaults,
      }),
    /non-existent-model/,
  );
});

test("手工声明路由未填 input 保守回退 defaultInput，显式声明时保留", () => {
  const resolved = resolveRouteModels({
    provider: "custom-gw",
    catalogProvider: "custom-gw",
    api: "openai-completions",
    baseUrl: "https://gw.example.com/v1",
    models: [
      { id: "text-only" },
      { id: "vision-model", input: ["text", "image"], contextWindow: 128_000 },
    ],
    ...defaults,
  });

  assert.deepEqual(resolved.models[0].input, ["text"]);
  assert.deepEqual(resolved.models[1].input, ["text", "image"]);
  assert.equal(resolved.models[1].contextWindow, 128_000);
  assert.equal(resolved.models[0].provider, "custom-gw");
});

test("reasoningEfforts 支持 none <-> off 映射、false 禁推理及非法声明拒绝", () => {
  assert.equal(toPiThinkingLevel("none"), "off");
  assert.equal(toPiThinkingLevel("high"), "high");
  assert.equal(fromPiThinkingLevel("off"), "none");
  assert.equal(fromPiThinkingLevel("xhigh"), "xhigh");

  const resolved = resolveRouteModels({
    provider: "custom-gw",
    catalogProvider: "custom-gw",
    api: "openai-completions",
    baseUrl: "https://gw.example.com/v1",
    models: [
      {
        id: "r1",
        reasoningEfforts: { none: null, low: "low", high: "high" },
      },
      {
        id: "no-reason",
        reasoningEfforts: false,
      },
    ],
    ...defaults,
  });

  assert.equal(resolved.models[0].reasoning, true);
  assert.deepEqual(resolved.models[0].thinkingLevelMap, {
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: null,
  });
  assert.equal("off" in (resolved.models[0].thinkingLevelMap ?? {}), false);
  assert.equal(resolved.models[1].reasoning, false);

  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "openai-completions",
        baseUrl: "https://gw.example.com/v1",
        models: [{ id: "empty-efforts", reasoningEfforts: {} }],
        ...defaults,
      }),
    /reasoningEfforts/,
  );

  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "openai-completions",
        baseUrl: "https://gw.example.com/v1",
        models: [{ id: "only-none", reasoningEfforts: { none: null } }],
        ...defaults,
      }),
    /none/,
  );

  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "openai-completions",
        baseUrl: "https://gw.example.com/v1",
        models: [{ id: "null-high", reasoningEfforts: { high: null } }],
        ...defaults,
      }),
    /high/,
  );
});

test("compat 按路由级与模型级逐字段合并，并拒绝 withheld、未知与协议不兼容字段", () => {
  const resolved = resolveRouteModels({
    provider: "custom-gw",
    catalogProvider: "custom-gw",
    api: "openai-completions",
    baseUrl: "https://gw.example.com/v1",
    compat: {
      supportsDeveloperRole: false,
      supportsStore: false,
    },
    models: [
      {
        id: "m1",
        compat: { supportsDeveloperRole: true, thinkingFormat: "deepseek" },
      },
    ],
    ...defaults,
  });

  assert.deepEqual(resolved.models[0].compat, {
    supportsDeveloperRole: true,
    supportsStore: false,
    thinkingFormat: "deepseek",
  });

  // 拒绝 withheld 字段
  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "openai-completions",
        baseUrl: "https://gw.example.com/v1",
        compat: { openRouterRouting: {} } as unknown as Record<string, never>,
        models: [{ id: "m1" }],
        ...defaults,
      }),
    /openRouterRouting/,
  );

  // 拒绝未知字段
  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "openai-completions",
        baseUrl: "https://gw.example.com/v1",
        compat: { totallyUnknownCompatSwitch: true } as unknown as Record<string, never>,
        models: [{ id: "m1" }],
        ...defaults,
      }),
    /totallyUnknownCompatSwitch/,
  );

  // 拒绝与目标协议不兼容的模型级开关
  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "anthropic-messages",
        baseUrl: "https://gw.example.com/v1",
        models: [{ id: "m1", compat: { thinkingFormat: "deepseek" } }],
        ...defaults,
      }),
    /thinkingFormat/,
  );
});

test("回归：跨协议覆写剥离旧 compat、reasoningEfforts: false 剥离 thinkingLevelMap、浅拷贝防污染内置目录与去重", () => {
  const rawDeepseek = catalogModels("deepseek");
  const baseWithCompat = [...rawDeepseek.values()].find((m) => m.compat !== undefined);
  assert.ok(baseWithCompat, "内置 deepseek 目录应包含带 compat 的模型");

  // 1. 跨协议覆写 api 且未设新 compat 时，剥离旧协议 compat
  const repointed = resolveRouteModels({
    provider: "deepseek-anthropic",
    catalogProvider: "deepseek",
    api: "anthropic-messages",
    baseUrl: "https://anthropic-proxy.example.com",
    ...defaults,
  });
  const repointedModel = repointed.models.find((m) => m.id === baseWithCompat.id);
  assert.equal(repointedModel?.compat, undefined);

  // 2. reasoningEfforts: false 剥离原目录 thinkingLevelMap
  const baseWithThinkingMap = [...catalogModels("openai").values()].find((m) => m.thinkingLevelMap !== undefined);
  const targetModel = baseWithThinkingMap ?? [...rawDeepseek.values()][0];
  const targetCatalog = baseWithThinkingMap ? "openai" : "deepseek";
  const disabled = resolveRouteModels({
    provider: `${targetCatalog}-no-reason`,
    catalogProvider: targetCatalog,
    modelOverrides: { [targetModel.id]: { reasoningEfforts: false } },
    ...defaults,
  });
  const disabledModel = disabled.models.find((m) => m.id === targetModel.id);
  assert.equal(disabledModel?.reasoning, false);
  assert.equal(disabledModel?.thinkingLevelMap, undefined);

  // 3. 返回模型的 input / cost / compat 不与全局内置目录共享引用
  const cloned = resolveRouteModels({
    provider: "deepseek-copy",
    catalogProvider: "deepseek",
    ...defaults,
  });
  const clonedModel = cloned.models.find((m) => m.id === baseWithCompat.id);
  assert.ok(clonedModel);
  assert.notEqual(clonedModel.input, baseWithCompat.input);
  assert.notEqual(clonedModel.cost, baseWithCompat.cost);
  if (clonedModel.compat && baseWithCompat.compat) {
    assert.notEqual(clonedModel.compat, baseWithCompat.compat);
  }

  // 4. input 与 defaultInput 去重并保留首次出现顺序
  const deduped = resolveRouteModels({
    provider: "custom-dedupe",
    catalogProvider: "custom-dedupe",
    api: "openai-completions",
    baseUrl: "https://gw.example.com/v1",
    defaultInput: ["image", "text", "image"] as ("text" | "image")[],
    models: [
      { id: "m-default" },
      { id: "m-explicit", input: ["image", "image", "text", "image"] },
    ],
    defaultContextWindow: 262_144,
    defaultMaxTokens: 32_768,
  });
  assert.deepEqual(deduped.models[0].input, ["image", "text"]);
  assert.deepEqual(deduped.models[1].input, ["image", "text"]);
});

test("回归：目录路由 models: []、重复模型 ID（含修剪后）、空 compat 跨协议、原型链键与未知 reasoningEfforts 键均拒绝", () => {
  // 1. 目录路由显式传 models: [] 报错，不得静默回退全部目录
  assert.throws(
    () =>
      resolveRouteModels({
        provider: "deepseek-pi",
        catalogProvider: "deepseek",
        models: [],
        ...defaults,
      }),
    /models/,
  );

  // 2. 重复模型 ID（含修剪后重复）
  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "openai-completions",
        baseUrl: "https://gw.example.com/v1",
        models: [{ id: "m1" }, { id: " m1 " }],
        ...defaults,
      }),
    /m1/,
  );

  // 3. 路由级 compat 无任何模型适用
  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "anthropic-messages",
        baseUrl: "https://gw.example.com/v1",
        compat: { thinkingFormat: "deepseek" },
        models: [{ id: "m1" }],
        ...defaults,
      }),
    /thinkingFormat/,
  );

  // 4. 空对象 chatTemplateKwargs: {} 不得绕过跨协议校验
  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "anthropic-messages",
        baseUrl: "https://gw.example.com/v1",
        models: [{ id: "m1", compat: { chatTemplateKwargs: {} } }],
        ...defaults,
      }),
    /chatTemplateKwargs/,
  );
  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "anthropic-messages",
        baseUrl: "https://gw.example.com/v1",
        compat: { chatTemplateKwargs: {} },
        models: [{ id: "m1" }],
        ...defaults,
      }),
    /chatTemplateKwargs/,
  );

  // 5. 原型链键 compat: { toString: true } 归类为未知字段而非受限字段
  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "openai-completions",
        baseUrl: "https://gw.example.com/v1",
        compat: { toString: true } as unknown as Record<string, never>,
        models: [{ id: "m1" }],
        ...defaults,
      }),
    /未知 compat 字段 "toString"/,
  );

  // 6. reasoningEfforts 空字符串与未知键
  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "openai-completions",
        baseUrl: "https://gw.example.com/v1",
        models: [{ id: "m1", reasoningEfforts: { high: "" } }],
        ...defaults,
      }),
    /不能为空字符串/,
  );
  assert.throws(
    () =>
      resolveRouteModels({
        provider: "custom-gw",
        catalogProvider: "custom-gw",
        api: "openai-completions",
        baseUrl: "https://gw.example.com/v1",
        models: [{ id: "m1", reasoningEfforts: { high: "high", ultra: "ultra" } as Record<string, string> }],
        ...defaults,
      }),
    /ultra/,
  );
});
