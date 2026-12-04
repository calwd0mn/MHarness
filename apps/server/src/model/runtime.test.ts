import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { LlmError } from "./adapter.ts";
import type { StreamChunk, ModelAdapter, ModelInput, ModelRequest } from "./adapter.ts";
import { createMockAdapter } from "./providers/mock.ts";
import { LlmRuntime } from "./runtime.ts";

const route = { provider: "mock", model: "test-model" };
const input: ModelInput = {
  systemPrompt: "测试提示词",
  messages: [{ role: "user", text: "你好" }],
  tools: [{ name: "lookup", inputSchema: { type: "object" } }],
};
const textChunk = { type: "text-delta", index: 0, text: "正在查询" } as const;
const stopChunk = { type: "finish", reason: { kind: "stop" } } as const;

async function collect(stream: AsyncIterable<StreamChunk>) {
  const chunks: StreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

test("同路由派生请求保留原 Adapter 并独立准备摘要参数", async () => {
  const captured: { adapter: string; request: ModelRequest }[] = [];
  let selected = "original";
  let factories = 0;
  const runtime = new LlmRuntime({ mock: () => {
    factories++;
    const adapter = selected;
    return {
      ...createMockAdapter(request => {
        captured.push({ adapter, request });
        return [{ chunk: stopChunk }];
      }),
      modelInfo: { supportedReasoningEfforts: ["high", "none"] },
    };
  } });
  const config = { ...route, endpointId: "fixed" };
  const business = runtime.prepare({ ...config, params: { reasoningEffort: "high", maxOutputTokens: 2048 } });
  selected = "changed";
  assert.equal(business.disableReasoningEffort, "none");
  assert.throws(() => runtime.prepareForSameRoute(business, { ...config, endpointId: "changed" }), /路由/);
  assert.throws(() => new LlmRuntime({}).prepareForSameRoute(business, config), /路由/);
  const summary = runtime.prepareForSameRoute(business, { ...config, params: { reasoningEffort: business.disableReasoningEffort, maxOutputTokens: 8192 } });
  const signal = new AbortController().signal;
  await collect(business.generate(input, signal));
  await collect(summary.generate({ ...input, tools: [] }, signal));
  assert.equal(factories, 1);
  assert.deepEqual(captured.map(({ adapter, request }) => [adapter, request.route, request.effectiveParams.reasoningEffort, request.effectiveParams.maxOutputTokens, request.tools.length]), [
    ["original", config, "high", 2048, 1], ["original", config, "none", 8192, 0],
  ]);
});

test("按已准备的配置选择 Adapter，并保留文本、工具分片、usage 和正常结束的顺序", async () => {
  const chunks: StreamChunk[] = [
    textChunk,
    { type: "tool-call-delta", index: 1, id: "call-1", name: "lookup", argumentsDelta: '{"q":' },
    { type: "tool-call-delta", index: 1, argumentsDelta: '"MHarness"}' },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 8 } },
    { type: "finish", reason: { kind: "tool-calls" } },
  ];
  const requests: ModelRequest[] = [];
  const defaultParams = { temperature: 0.8, maxOutputTokens: 1024 };
  const adapter = createMockAdapter((request) => {
    requests.push(request);
    return chunks.map((chunk) => ({ chunk }));
  });
  const adapters = {
    mock: { ...adapter, defaultParams },
    alternate: createMockAdapter(() => assert.fail("选中了错误的 Adapter")),
  };
  const runtime = new LlmRuntime(adapters);
  const config = { ...route, endpointId: "local", params: { temperature: 0 }, timeouts: { idleTimeoutMs: 1000 } };
  const prepared = runtime.prepare(config);
  config.params.temperature = 2;
  config.endpointId = "changed";
  config.timeouts.idleTimeoutMs = 1;
  defaultParams.maxOutputTokens = 32;
  adapters.mock = { ...adapters.alternate, defaultParams };

  assert.equal(requests.length, 0);
  assert.deepEqual(prepared.route, { ...route, endpointId: "local" });
  assert.deepEqual(prepared.effectiveParams, { temperature: 0, maxOutputTokens: 1024 });
  assert.ok(Object.isFrozen(prepared.route));
  assert.ok(Object.isFrozen(prepared.effectiveParams));
  assert.deepEqual(await collect(prepared.generate(input, new AbortController().signal)), chunks);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], {
    ...input,
    route: prepared.route,
    effectiveParams: prepared.effectiveParams,
    timeouts: { requestTimeoutMs: 30_000, idleTimeoutMs: 1000 },
  });
});

test("在请求发起前拒绝未知 Provider、空路由、非法生成参数及超时", () => {
  const runtime = new LlmRuntime({ mock: createMockAdapter(() => assert.fail("意外启动生成")) });
  assert.throws(() => runtime.prepare({ ...route, provider: "unknown" }), /not registered/);
  assert.throws(() => runtime.prepare({ ...route, model: " " }), /model/);
  assert.throws(() => runtime.prepare({ ...route, endpointId: "" }), /endpointId/);
  assert.throws(() => runtime.prepare({ ...route, params: { temperature: 3 } }), /temperature/);
  assert.throws(() => runtime.prepare({ ...route, params: { topP: NaN } }), /topP/);
  assert.throws(() => runtime.prepare({ ...route, params: { maxOutputTokens: 0 } }), /maxOutputTokens/);
  assert.throws(() => runtime.prepare({ ...route, timeouts: { requestTimeoutMs: Infinity } }), /timeout/);
});

test("Adapter 错误只产生一个 finish，保留安全诊断且不重试", async () => {
  let calls = 0;
  const secret = "secret-provider-token";
  const diagnostics = { httpStatus: 429, retryAfterMs: 500, rawBody: secret };
  const error = new LlmError("RATE_LIMIT", diagnostics, { cause: new Error(secret) });
  error.message = secret;
  const adapter = createMockAdapter(() => {
    calls++;
    return [{ chunk: textChunk }, { error }, { chunk: stopChunk }];
  });
  const prepared = new LlmRuntime({ mock: adapter }).prepare(route);

  assert.deepEqual(await collect(prepared.generate(input, new AbortController().signal)), [
    textChunk,
    {
      type: "finish",
      reason: {
        kind: "error",
        failure: { code: "RATE_LIMIT", message: "Provider rate limit exceeded", httpStatus: 429, retryAfterMs: 500 },
      },
    },
  ]);
  assert.equal(calls, 1);
});

test("Adapter 自身抛出 ABORTED 时只交付取消终态", async () => {
  const adapter = createMockAdapter(() => [{ error: new LlmError("ABORTED") }]);
  const prepared = new LlmRuntime({ mock: adapter }).prepare(route);
  assert.deepEqual(await collect(prepared.generate(input, new AbortController().signal)), [
    { type: "finish", reason: { kind: "aborted" } },
  ]);
});

test("流缺少结束事件和未归类异常使用不同的安全错误代码", async () => {
  for (const [adapter, code] of [
    [createMockAdapter(() => [{ chunk: textChunk }]), "STREAM_CLOSED"],
    [createMockAdapter(() => { throw new Error("private transport details"); }), "UNKNOWN"],
  ] as const) {
    const prepared = new LlmRuntime({ mock: adapter }).prepare(route);
    const chunks = await collect(prepared.generate(input, new AbortController().signal));
    const terminal = chunks.at(-1);
    assert.equal(chunks.filter(({ type }) => type === "finish").length, 1);
    assert.ok(terminal?.type === "finish" && terminal.reason.kind === "error");
    assert.equal(terminal.reason.failure.code, code);
    assert.doesNotMatch(terminal.reason.failure.message, /private transport details/);
  }
});

test("请求等待和流空闲超时各自产生 TIMEOUT，并保留发生阶段", async () => {
  for (const timeoutPhase of ["request", "idle"] as const) {
    const prefix = timeoutPhase === "idle" ? [{ chunk: textChunk }] : [];
    const adapter = createMockAdapter(() => [...prefix, { chunk: stopChunk, delayMs: 1000 }]);
    const prepared = new LlmRuntime({ mock: adapter }).prepare({
      ...route,
      timeouts: { requestTimeoutMs: 5, idleTimeoutMs: 5 },
    });
    const signal = new AbortController().signal;
    assert.deepEqual(await collect(prepared.generate(input, signal)), [
      ...prefix.map(({ chunk }) => chunk),
      { type: "finish", reason: { kind: "error", failure: {
        code: "TIMEOUT", message: "Provider request timed out", timeoutPhase,
      } } },
    ]);
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
});

test("Turn 预算通过上游取消归因，中断模拟等待且不交付迟到输出", async () => {
  let calls = 0;
  const adapter = createMockAdapter(() => {
    calls++;
    return [{ chunk: textChunk, delayMs: 1000 }, { chunk: stopChunk }];
  });
  const prepared = new LlmRuntime({ mock: adapter }).prepare(route);
  const controller = new AbortController();
  const collecting = collect(prepared.generate(input, controller.signal));
  assert.equal(calls, 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  const budgetReason = { code: "budget_exhausted" };
  controller.abort(budgetReason);

  const aborted = [{ type: "finish", reason: { kind: "aborted" } }];
  assert.deepEqual(await collecting, aborted);
  assert.equal(controller.signal.reason, budgetReason);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.deepEqual(await collect(prepared.generate(input, controller.signal)), aborted);
  assert.equal(calls, 1);
});

test("提前退出关闭 Adapter，正常 finish 交付前也关闭流且不读取后续分片", async () => {
  let closed = 0;
  const adapter: ModelAdapter = {
    async *generate() {
      try {
        yield textChunk;
        yield stopChunk;
        assert.fail("读取了 finish 后的分片");
      } finally {
        closed++;
      }
    },
  };
  const prepared = new LlmRuntime({ mock: adapter }).prepare(route);
  const signal = new AbortController().signal;
  for await (const chunk of prepared.generate(input, signal)) {
    assert.deepEqual(chunk, textChunk);
    break;
  }
  assert.equal(closed, 1);
  const chunks = [];
  for await (const chunk of prepared.generate(input, signal)) {
    if (chunk.type === "finish") assert.equal(closed, 2);
    chunks.push(chunk);
  }
  assert.deepEqual(chunks, [textChunk, stopChunk]);
});

test("多模型 Adapter 按模型动态解析容量、推理档位、模态且不跨字段回退静态 modelInfo", async () => {
  const seenValidations: { model?: string; reasoningEffort?: string }[] = [];
  const sourceModalities: ("text" | "image")[] = ["text", "image"];
  const sourceEfforts = ["none", "low", "high"];
  const multiAdapter: ModelAdapter = {
    ...createMockAdapter(() => [{ chunk: stopChunk }]),
    // 故意挂上静态 modelInfo，验证实现 resolveModel 时不会对非推理模型误回退静态 modelInfo
    modelInfo: { supportedReasoningEfforts: ["none", "max"], defaultReasoningEffort: "max" },
    resolveModel(model) {
      if (model === "reasoner") {
        return {
          id: "reasoner",
          name: "Reasoner",
          budget: { contextWindow: 128_000, defaultOutputTokens: 8_192 },
          info: { supportedReasoningEfforts: sourceEfforts, defaultReasoningEffort: "high" },
          inputModalities: sourceModalities,
          includesAssistantReasoning(params) {
            return this.id === "reasoner" && params.reasoningEffort !== "none";
          },
        };
      }
      if (model === "fast") {
        return {
          id: "fast",
          name: "Fast",
          budget: { contextWindow: 32_000, defaultOutputTokens: 4_096 },
          inputModalities: ["text"],
        };
      }
      throw new RangeError(`未知模型: ${model}`);
    },
    listModels() {
      return [
        {
          id: "reasoner",
          name: "Reasoner",
          budget: { contextWindow: 128_000, defaultOutputTokens: 8_192 },
          info: { supportedReasoningEfforts: sourceEfforts, defaultReasoningEffort: "high" },
          inputModalities: sourceModalities,
        },
        {
          id: "fast",
          name: "Fast",
          budget: { contextWindow: 32_000, defaultOutputTokens: 4_096 },
          inputModalities: ["text"],
        },
      ];
    },
    validateParams(params, model) {
      seenValidations.push({ model, reasoningEffort: params.reasoningEffort });
      if (model === "fast" && params.reasoningEffort !== undefined) {
        throw new RangeError("fast 模型不支持推理参数");
      }
    },
  };

  let factoryCalls = 0;
  const runtime = new LlmRuntime({
    multi: multiAdapter,
    lazyFactory: () => {
      factoryCalls++;
      throw new TypeError("未配置密钥，不应在 listModels 中被调用");
    },
    legacy: {
      ...createMockAdapter(() => [{ chunk: stopChunk }]),
      modelBudgets: { "legacy-1": { contextWindow: 64_000 } },
      modelInfo: { supportedReasoningEfforts: ["none"] },
    },
  });

  const r1 = runtime.prepare({ provider: "multi", model: "reasoner" });
  assert.deepEqual(r1.modelBudget, { contextWindow: 128_000, defaultOutputTokens: 8_192 });
  assert.equal(r1.effectiveParams.reasoningEffort, "high");
  assert.equal(r1.disableReasoningEffort, "none");
  assert.deepEqual(r1.inputModalities, ["text", "image"]);
  assert.ok(Object.isFrozen(r1.inputModalities));
  assert.equal(r1.includesAssistantReasoning?.([]), true);

  const summary = runtime.prepareForSameRoute(r1, {
    provider: "multi",
    model: "reasoner",
    params: { reasoningEffort: r1.disableReasoningEffort },
  });
  assert.equal(summary.effectiveParams.reasoningEffort, "none");
  assert.equal(summary.includesAssistantReasoning?.([]), false);

  // 非推理模型 resolveModel 返回无 info，不得误回退静态 modelInfo
  const r2 = runtime.prepare({ provider: "multi", model: "fast" });
  assert.deepEqual(r2.modelBudget, { contextWindow: 32_000, defaultOutputTokens: 4_096 });
  assert.equal(r2.effectiveParams.reasoningEffort, undefined);
  assert.equal(r2.disableReasoningEffort, undefined);
  assert.deepEqual(r2.inputModalities, ["text"]);

  assert.throws(() => runtime.prepare({ provider: "multi", model: "missing" }), /未知模型/);
  assert.throws(() => runtime.prepare({ provider: "multi", model: "fast", params: { reasoningEffort: "high" } }), /不支持推理/);
  assert.deepEqual(seenValidations.slice(0, 3), [
    { model: "reasoner", reasoningEffort: "high" },
    { model: "reasoner", reasoningEffort: "none" },
    { model: "fast", reasoningEffort: undefined },
  ]);

  // 静态旧 Adapter 仍保持回退兼容，未声明 inputModalities 时省略属性
  const legacyPrepared = runtime.prepare({ provider: "legacy", model: "legacy-1" });
  assert.deepEqual(legacyPrepared.modelBudget, { contextWindow: 64_000 });
  assert.equal(legacyPrepared.disableReasoningEffort, "none");
  assert.equal("inputModalities" in legacyPrepared, false);

  // 只读目录查询：跳过工厂函数不产生副作用，且返回深冻结副本
  const listed = runtime.listModels();
  assert.equal(factoryCalls, 0);
  assert.deepEqual(
    listed.map((item) => [item.provider, item.id, item.inputModalities]),
    [["multi", "reasoner", ["text", "image"]], ["multi", "fast", ["text"]]],
  );
  assert.ok(Object.isFrozen(listed));
  assert.ok(Object.isFrozen(listed[0]));
  assert.ok(Object.isFrozen(listed[0].budget));
  assert.ok(Object.isFrozen(listed[0].info));
  assert.ok(Object.isFrozen(listed[0].info?.supportedReasoningEfforts));
  assert.ok(Object.isFrozen(listed[0].inputModalities));
  sourceModalities.push("text");
  sourceEfforts.push("max");
  assert.deepEqual(listed[0].inputModalities, ["text", "image"]);
  assert.deepEqual(listed[0].info?.supportedReasoningEfforts, ["none", "low", "high"]);

  assert.deepEqual(runtime.listModels("lazyFactory"), []);
  assert.deepEqual(runtime.listModels("legacy"), []);
  assert.throws(() => runtime.listModels("unknown"), /not registered/);
  assert.throws(() => runtime.listModels(""), /provider/);
  assert.throws(() => runtime.listModels("   "), /provider/);
});

test("回归：动态 resolveModel 非法 budget 拒绝，且省略 includesAssistantReasoning 时回退 Adapter 级钩子", () => {
  let adapterHookCalls = 0;
  const adapter: ModelAdapter = {
    ...createMockAdapter(() => [{ chunk: stopChunk }]),
    includesAssistantReasoning(params) {
      adapterHookCalls++;
      return params.reasoningEffort !== "none";
    },
    resolveModel(model) {
      if (model === "bad-budget") {
        return { id: "bad-budget", name: "Bad", budget: { contextWindow: 0 } };
      }
      return {
        id: "fallback-hook",
        name: "Fallback Hook",
        budget: { contextWindow: 32_000 },
        info: { supportedReasoningEfforts: ["none", "high"], defaultReasoningEffort: "high" },
      };
    },
  };

  const runtime = new LlmRuntime({ dyn: adapter });
  assert.throws(() => runtime.prepare({ provider: "dyn", model: "bad-budget" }), /Invalid model budget/);

  const prepared = runtime.prepare({ provider: "dyn", model: "fallback-hook" });
  assert.equal(prepared.includesAssistantReasoning?.([]), true);
  assert.equal(adapterHookCalls, 1);
});

test("ResolvedModelDescriptor 绑定快照的 validateParams 与 generate 在 prepare 到 generate 及 prepareForSameRoute 跨阶段保持冻结（含 class Adapter）", async () => {
  class DynamicSnapshotAdapter implements ModelAdapter {
    version = 1;
    readonly defaultParams = { temperature: 0.5 };
    readonly #tag = "class-proto";

    includesAssistantReasoning() {
      return this.#tag === "class-proto";
    }

    resolveModel(model: string) {
      const capturedVersion = this.version;
      if (capturedVersion === 2) {
        throw new RangeError(`快照 v2 已移除模型: ${model}`);
      }
      return {
        id: model,
        name: `Model v${capturedVersion}`,
        budget: { contextWindow: 64_000, defaultOutputTokens: 4_096 },
        info: { supportedReasoningEfforts: ["none", "high"], defaultReasoningEffort: "high" },
        validateParams(params: { stop?: readonly string[] }) {
          if (params.stop !== undefined) {
            throw new RangeError(`v${capturedVersion} 不支持 stop`);
          }
        },
        async *generate() {
          yield { type: "text-delta" as const, index: 0, text: `from-v${capturedVersion}` };
          yield stopChunk;
        },
      };
    }

    async *generate() {
      throw new Error("不应回退到未绑定快照的 adapter.generate");
    }
  }

  const adapter = new DynamicSnapshotAdapter();
  const runtime = new LlmRuntime({ dyn: adapter });

  const prepared = runtime.prepare({ provider: "dyn", model: "m1" });
  assert.equal(prepared.includesAssistantReasoning?.([]), true);

  // 切换底层版本（v2 已移除 m1），已冻结的 prepared 与 prepareForSameRoute 必须继续使用 v1 快照
  adapter.version = 2;

  const chunks: StreamChunk[] = [];
  for await (const chunk of prepared.generate(input, new AbortController().signal)) {
    chunks.push(chunk);
  }
  assert.deepEqual(chunks, [{ type: "text-delta", index: 0, text: "from-v1" }, stopChunk]);

  // prepareForSameRoute 沿用 v1 快照进行参数校验与生成，不触发 v2 的移除报错
  assert.throws(
    () => runtime.prepareForSameRoute(prepared, { provider: "dyn", model: "m1", params: { stop: ["END"] } }),
    /v1 不支持 stop/,
  );
  const derived = runtime.prepareForSameRoute(prepared, {
    provider: "dyn",
    model: "m1",
    params: { reasoningEffort: "none" },
  });
  assert.equal(derived.includesAssistantReasoning?.([]), true);

  const derivedChunks: StreamChunk[] = [];
  for await (const chunk of derived.generate(input, new AbortController().signal)) {
    derivedChunks.push(chunk);
  }
  assert.deepEqual(derivedChunks, [{ type: "text-delta", index: 0, text: "from-v1" }, stopChunk]);

  // 新的 prepare() 读取新快照 v2
  assert.throws(() => runtime.prepare({ provider: "dyn", model: "m1" }), /快照 v2 已移除模型/);
});

test("静态 Adapter 可声明 inputModalities 并冻结快照，动态 resolveModel 不回退静态 inputModalities", () => {
  const mutable: ("text" | "image")[] = ["text"];
  const runtime = new LlmRuntime({
    staticText: {
      ...createMockAdapter(() => [{ chunk: stopChunk }]),
      inputModalities: mutable,
    },
    dynamicNoModalities: {
      ...createMockAdapter(() => [{ chunk: stopChunk }]),
      inputModalities: ["text"],
      resolveModel(model) {
        return { id: model, name: model };
      },
    },
  });

  const prepared = runtime.prepare({ provider: "staticText", model: "m1" });
  const derived = runtime.prepareForSameRoute(prepared, { provider: "staticText", model: "m1" });
  assert.deepEqual(prepared.inputModalities, ["text"]);
  assert.deepEqual(derived.inputModalities, ["text"]);
  assert.ok(Object.isFrozen(prepared.inputModalities));
  assert.ok(Object.isFrozen(derived.inputModalities));
  mutable.push("image");
  assert.deepEqual(prepared.inputModalities, ["text"]);
  assert.deepEqual(derived.inputModalities, ["text"]);

  // 实现 resolveModel 时整体走动态边界，不跨字段回退静态 inputModalities
  const dynamicPrepared = runtime.prepare({ provider: "dynamicNoModalities", model: "m1" });
  assert.equal("inputModalities" in dynamicPrepared, false);
});

test("正常终态的迭代器清理失败仍替换为安全错误终态", async () => {
  const adapter: ModelAdapter = { async *generate() {
    try { yield stopChunk; } finally { throw new LlmError("TRANSPORT"); }
  } };
  const prepared = new LlmRuntime({ mock: adapter }).prepare(route);
  assert.deepEqual(await collect(prepared.generate(input, new AbortController().signal)), [
    { type: "finish", reason: { kind: "error", failure: { code: "TRANSPORT", message: "Provider transport failed" } } },
  ]);
});

test("有效失败终态允许已有的可选诊断字段", async () => {
  const reason = { kind: "error", failure: { code: "TRANSPORT", message: "Provider transport failed", timeoutPhase: "idle" } } as const;
  const adapter: ModelAdapter = { async *generate() { yield { type: "finish", reason }; } };
  const prepared = new LlmRuntime({ mock: adapter }).prepare(route);
  const observed: unknown[] = [];
  const chunks = await collect(prepared.generate(input, new AbortController().signal, { onFailureTerminal: (value) => { observed.push(value); } }));
  assert.deepEqual(chunks, [{ type: "finish", reason }]);
  assert.deepEqual(observed, [reason]);
});
