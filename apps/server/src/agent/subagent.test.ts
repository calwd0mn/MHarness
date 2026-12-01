import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
  isSubagentSessionHeader,
  MemorySessionPersistence,
  MemorySessionProjectionStore,
  Session,
  type SubagentSessionHeader,
} from "@mharness/session/server";
import { ApprovalService } from "../approval/service.ts";
import { LlmError, type ModelAdapter, type ModelRequest, type StreamChunk } from "../model/adapter.ts";
import { createMockAdapter, type MockStep } from "../model/providers/mock.ts";
import { LlmRuntime, type ModelConfig } from "../model/runtime.ts";
import { ColdFollowCache } from "../session/cold-follow-cache.ts";
import { defineLocalTool, ToolRegistry } from "../tools/registry.ts";
import { defineLocalToolOutput, HarnessError, normalizeToolError } from "../tools/result.ts";
import { AgentManager } from "./manager.ts";
import { createModelTurnDriver } from "./model-turn.ts";
import {
  createDelegateTaskTool,
  DELEGATE_TASK_TOOL_NAME,
  resolveChildDepth,
  resolveChildModelConfig,
  SUBAGENT_PROFILES,
} from "./subagent.ts";

function toolCallStep(index: number, callId: string, name: string, args: unknown): MockStep {
  return {
    chunk: {
      type: "tool_call",
      index,
      callId,
      name,
      argumentsDelta: JSON.stringify(args),
    },
  };
}

function makeReadOnlyTool(name: string, onRun?: () => void) {
  return defineLocalTool({
    name,
    version: "1.0.0",
    description: `只读工具 ${name}`,
    sideEffect: "read-only",
    approvalPolicy: "allow",
    input: z.strictObject({ query: z.string() }),
    output: defineLocalToolOutput({
      schema: z.strictObject({ answer: z.string() }),
      render: (_args, value) => [{ type: "text", text: value.answer }],
    }),
    isConcurrencySafe: () => true,
    handler: async (args) => {
      onRun?.();
      return { answer: `read:${args.query}` };
    },
  });
}

function makeWriteTool(name: string, onRun?: () => void) {
  return defineLocalTool({
    name,
    version: "1.0.0",
    description: `写工具 ${name}`,
    sideEffect: "side-effect",
    approvalPolicy: "ask",
    input: z.strictObject({ target: z.string() }),
    output: defineLocalToolOutput({
      schema: z.strictObject({ written: z.string() }),
      render: (_args, value) => [{ type: "text", text: `wrote:${value.written}` }],
    }),
    handler: async (args) => {
      onRun?.();
      return { written: args.target };
    },
  });
}

test("HarnessError 支持可选无损 meta 且 normalizeToolError 透传冻结快照", () => {
  const err = new HarnessError("子任务失败", "SubagentFailedError", "SUBAGENT_FAILED", {
    meta: {
      subagentSessionId: "sub-meta-1",
      profile: "explore",
      title: "检查错误元数据",
      status: "failed",
      reason: "模型失败",
    },
  });
  const normalized = normalizeToolError(err);
  assert.equal(normalized.isError, true);
  assert.deepEqual(normalized.error, {
    message: "子任务失败",
    info: { name: "SubagentFailedError", code: "SUBAGENT_FAILED" },
  });
  assert.deepEqual(normalized.meta, {
    subagentSessionId: "sub-meta-1",
    profile: "explore",
    title: "检查错误元数据",
    status: "failed",
    reason: "模型失败",
  });
  assert.ok(Object.isFrozen(normalized.meta));
});

test("模型路由继承：默认继承父配置，角色覆盖 provider 或 model 且未声明 reasoningEffort 时清除父 reasoningEffort，显式声明时保留", () => {
  const parent: ModelConfig = {
    provider: "openai",
    model: "o3",
    params: { reasoningEffort: "high", temperature: 0.2 },
  };

  assert.deepEqual(resolveChildModelConfig(parent), {
    provider: "openai",
    model: "o3",
    params: { reasoningEffort: "high", temperature: 0.2 },
  });

  assert.deepEqual(resolveChildModelConfig(parent, { model: "gpt-4o-mini" }), {
    provider: "openai",
    model: "gpt-4o-mini",
    params: { temperature: 0.2 },
  });

  assert.deepEqual(resolveChildModelConfig(parent, { provider: "deepseek", model: "deepseek-chat" }), {
    provider: "deepseek",
    model: "deepseek-chat",
    params: { temperature: 0.2 },
  });

  assert.deepEqual(
    resolveChildModelConfig(parent, { model: "o4-mini", params: { reasoningEffort: "low" } }),
    {
      provider: "openai",
      model: "o4-mini",
      params: { reasoningEffort: "low", temperature: 0.2 },
    },
  );
});

test("单调递归深度 maxDepth = 1：根会话派生深度 1，子会话再次委托抛出 DEPTH_EXCEEDED", () => {
  assert.equal(resolveChildDepth({ sessionId: "root-1", createdAt: 100 }, 1), 1);

  const subHeader: SubagentSessionHeader = {
    sessionId: "sub-1",
    createdAt: 200,
    kind: "subagent",
    parentSessionId: "root-1",
    parentCallId: "call-1",
    agentProfile: "explore",
    title: "第一层子会话",
    delegationDepth: 1,
  };
  assert.throws(
    () => resolveChildDepth(subHeader, 1),
    (error: unknown) => error instanceof HarnessError && error.code === "DEPTH_EXCEEDED",
  );
});

test("内置角色裁剪：explore 仅暴露只读免审批非委托工具，general 暴露除 delegate_task 外全部工具并执行审批", async () => {
  const persistence = new MemorySessionPersistence();
  const seenToolNames: Record<string, string[]> = {};
  let approvalRequested = false;

  const approvalService = new ApprovalService(async () => {
    approvalRequested = true;
    return "allowed-once" as const;
  });

  const runtime = new LlmRuntime({
    mock: createMockAdapter((request: ModelRequest) => {
      const toolNames = (request.tools ?? []).map((t) => t.name).sort();
      if (request.systemPrompt === SUBAGENT_PROFILES.explore.systemPrompt) {
        seenToolNames.explore = toolNames;
        return [
          { chunk: { type: "text", delta: "探索完成" } },
          { chunk: { type: "finish", reason: { kind: "stop" } } },
        ];
      }
      if (request.systemPrompt === SUBAGENT_PROFILES.general.systemPrompt) {
        seenToolNames.general = toolNames;
        const hasToolResult = request.messages.some((m) => m.role === "tool");
        if (!hasToolResult) {
          return [
            toolCallStep(0, "sub-write-1", "write_file", { target: "demo.txt" }),
            { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
          ];
        }
        return [
          { chunk: { type: "text", delta: "通用执行完成" } },
          { chunk: { type: "finish", reason: { kind: "stop" } } },
        ];
      }
      const hasToolResult = request.messages.some((m) => m.role === "tool");
      if (!hasToolResult) {
        return [
          toolCallStep(0, "call-exp", DELEGATE_TASK_TOOL_NAME, { profile: "explore", title: "只读探索", prompt: "查看代码" }),
          toolCallStep(1, "call-gen", DELEGATE_TASK_TOOL_NAME, { profile: "general", title: "通用修改", prompt: "修改文件" }),
          { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
        ];
      }
      return [
        { chunk: { type: "text", delta: "父任务收口" } },
        { chunk: { type: "finish", reason: { kind: "stop" } } },
      ];
    }),
  });

  const registry = new ToolRegistry();
  registry.register(makeReadOnlyTool("read_repo"));
  registry.register(makeWriteTool("write_file"));
  registry.register(
    defineLocalTool({
      name: "read_secret",
      version: "1.0.0",
      description: "需审批的只读工具",
      sideEffect: "read-only",
      approvalPolicy: "ask",
      input: z.strictObject({ key: z.string() }),
      output: defineLocalToolOutput({
        schema: z.strictObject({ val: z.string() }),
        render: (_args, value) => [{ type: "text", text: value.val }],
      }),
      handler: async (args) => ({ val: args.key }),
    }),
  );

  const driver = createModelTurnDriver({
    runtime,
    toolRegistry: registry,
    approvalService,
    config: () => ({ provider: "mock", model: "parent-model" }),
    systemPrompt: () => "父系统提示",
  });
  const agents = new AgentManager(persistence, driver);
  registry.register(
    createDelegateTaskTool({
      agents,
      runtime,
      toolRegistry: registry,
      approvalService,
      fallbackConfig: () => ({ provider: "mock", model: "parent-model" }),
    }),
  );

  try {
    const h = await persistence.create({ sessionId: "parent-role-test", createdAt: 100 });
    await h.flush();
    await h.close();

    const parent = await agents.load("parent-role-test");
    await parent.prompt({ requestId: "r-1", content: [{ type: "text", text: "派发两种角色" }] });
    await parent.waitForIdle();

    assert.deepEqual(seenToolNames.explore, ["read_repo"]);
    assert.deepEqual(seenToolNames.general, ["read_repo", "read_secret", "write_file"]);
    assert.equal(approvalRequested, true, "general 角色的写工具必须触发审批服务");
  } finally {
    await agents.close();
    await persistence.close();
  }
});

test("干净上下文隔离与摘要返回（含无文本输出兜底摘要）", async () => {
  const persistence = new MemorySessionPersistence();
  const capturedChildRequests: ModelRequest[] = [];

  const runtime = new LlmRuntime({
    mock: createMockAdapter((request: ModelRequest) => {
      if (request.systemPrompt === SUBAGENT_PROFILES.explore.systemPrompt) {
        capturedChildRequests.push(request);
        const userText = request.messages.find((m) => m.role === "user")?.text ?? "";
        if (userText.includes("NO_TEXT")) {
          return [
            { chunk: { type: "reasoning", delta: "内部思考过程" } },
            { chunk: { type: "finish", reason: { kind: "stop" } } },
          ];
        }
        return [
          { chunk: { type: "text", delta: "子任务结构化摘要" } },
          { chunk: { type: "finish", reason: { kind: "stop" } } },
        ];
      }
      const userCount = request.messages.filter((m) => m.role === "user").length;
      const toolResults = request.messages.filter((m) => m.role === "tool");
      if (userCount === 1 && toolResults.length === 0) {
        return [
          { chunk: { type: "text", delta: "第一轮历史回复" } },
          { chunk: { type: "finish", reason: { kind: "stop" } } },
        ];
      }
      if (userCount === 2 && toolResults.length === 0) {
        return [
          toolCallStep(0, "call-clean-1", DELEGATE_TASK_TOOL_NAME, { profile: "explore", title: "正常摘要", prompt: "请总结目录" }),
          toolCallStep(1, "call-clean-2", DELEGATE_TASK_TOOL_NAME, { profile: "explore", title: "无文本兜底", prompt: "NO_TEXT" }),
          { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
        ];
      }
      return [
        { chunk: { type: "text", delta: "收到全部摘要" } },
        { chunk: { type: "finish", reason: { kind: "stop" } } },
      ];
    }),
  });

  const registry = new ToolRegistry();
  const approvals = new ApprovalService();
  const driver = createModelTurnDriver({
    runtime,
    toolRegistry: registry,
    approvalService: approvals,
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "父系统",
  });
  const agents = new AgentManager(persistence, driver);
  registry.register(
    createDelegateTaskTool({
      agents,
      runtime,
      toolRegistry: registry,
      approvalService: approvals,
      fallbackConfig: () => ({ provider: "mock", model: "m" }),
    }),
  );

  try {
    const h = await persistence.create({ sessionId: "parent-clean", createdAt: 100 });
    await h.flush();
    await h.close();

    const parent = await agents.load("parent-clean");
    await parent.prompt({ requestId: "t1", content: [{ type: "text", text: "父历史消息 SECRET_HISTORY" }] });
    await parent.waitForIdle();
    await parent.prompt({ requestId: "t2", content: [{ type: "text", text: "现在委派" }] });
    await parent.waitForIdle();

    assert.equal(capturedChildRequests.length, 2);
    for (const req of capturedChildRequests) {
      assert.equal(req.messages.length, 1);
      assert.equal(req.messages[0]?.role, "user");
      assert.ok(!JSON.stringify(req.messages).includes("SECRET_HISTORY"));
    }

    const toolResultEvents = parent.session
      .snapshot()
      .events.filter((e) => e.type === "tool/result");
    assert.equal(toolResultEvents.length, 2);

    const firstResult = toolResultEvents[0]!;
    assert.equal(firstResult.data.message.content[0]?.isError, false);
    assert.deepEqual(firstResult.data.message.content[0]?.content, [
      { type: "text", text: "子任务结构化摘要" },
    ]);
    const firstMeta = firstResult.data.meta as Record<string, unknown>;
    assert.equal(firstMeta.status, "completed");
    assert.equal(firstMeta.stepsUsed, 1);
    assert.equal(typeof firstMeta.subagentSessionId, "string");

    const secondResult = toolResultEvents[1]!;
    assert.equal(secondResult.data.message.content[0]?.isError, false);
    const secondText = (secondResult.data.message.content[0]?.content[0] as { text?: string })?.text ?? "";
    assert.ok(secondText.length > 0, "无文本输出时应返回明确兜底摘要");
    const secondMeta = secondResult.data.meta as Record<string, unknown>;
    assert.equal(secondMeta.status, "completed");
    assert.equal(typeof secondMeta.subagentSessionId, "string");
  } finally {
    await agents.close();
    await persistence.close();
  }
});

test("并发 delegate_task 重叠执行、按声明序落盘，结束后安全释放子 Agent 与写句柄并支持只读查看", async () => {
  const persistence = new MemorySessionPersistence();
  let inFlightChildren = 0;
  let maxConcurrentChildren = 0;
  let releaseFirst!: () => void;
  let bothStarted!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const bothStartedPromise = new Promise<void>((resolve) => { bothStarted = resolve; });

  const parentMock = createMockAdapter((request: ModelRequest) => {
    const hasToolResult = request.messages.some((m) => m.role === "tool");
    if (!hasToolResult) {
      return [
        toolCallStep(0, "call-1-slow", DELEGATE_TASK_TOOL_NAME, { profile: "explore", title: "慢子任务", prompt: "SLOW_FIRST" }),
        toolCallStep(1, "call-2-fast", DELEGATE_TASK_TOOL_NAME, { profile: "explore", title: "快子任务", prompt: "FAST_SECOND" }),
        { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
      ];
    }
    return [
      { chunk: { type: "text", delta: "并发汇总完成" } },
      { chunk: { type: "finish", reason: { kind: "stop" } } },
    ];
  });

  const concurrentAdapter: ModelAdapter = {
    async *generate(request: ModelRequest, signal: AbortSignal): AsyncIterable<StreamChunk> {
      if (request.systemPrompt !== SUBAGENT_PROFILES.explore.systemPrompt) {
        yield* parentMock.generate(request, signal);
        return;
      }
      const prompt = request.messages[0]?.role === "user" ? request.messages[0].text : "";
      inFlightChildren++;
      if (inFlightChildren > maxConcurrentChildren) maxConcurrentChildren = inFlightChildren;
      if (inFlightChildren === 2) bothStarted();
      try {
        const replyText = prompt === "SLOW_FIRST"
          ? (await firstGate, "慢任务结果")
          : (await bothStartedPromise, releaseFirst(), "快任务结果");
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: replyText };
        yield { type: "block-end", index: 0, block: { type: "text", text: replyText } };
        yield { type: "finish", reason: { kind: "stop" } };
      } finally {
        inFlightChildren--;
      }
    },
  };

  const runtime = new LlmRuntime({ mock: concurrentAdapter });
  const registry = new ToolRegistry();
  const approvals = new ApprovalService();
  const driver = createModelTurnDriver({
    runtime,
    toolRegistry: registry,
    approvalService: approvals,
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "父系统",
  });
  const agents = new AgentManager(persistence, driver);
  registry.register(
    createDelegateTaskTool({
      agents,
      runtime,
      toolRegistry: registry,
      approvalService: approvals,
      fallbackConfig: () => ({ provider: "mock", model: "m" }),
    }),
  );

  try {
    const h = await persistence.create({ sessionId: "parent-concurrent", createdAt: 100 });
    await h.flush();
    await h.close();

    const parent = await agents.load("parent-concurrent");
    await parent.prompt({ requestId: "conc-1", content: [{ type: "text", text: "并发委托" }] });
    await parent.waitForIdle();

    assert.equal(maxConcurrentChildren, 2);

    const results = parent.session.snapshot().events.filter((e) => e.type === "tool/result");
    assert.deepEqual(
      results.map((r) => r.data.message.source.callId),
      ["call-1-slow", "call-2-fast"],
    );

    const children = await persistence.listChildren("parent-concurrent");
    assert.equal(children.length, 2);
    const cache = new ColdFollowCache();
    for (const childSnap of children) {
      assert.ok(isSubagentSessionHeader(childSnap.header));
      assert.equal(childSnap.header.delegationDepth, 1);
      assert.equal(agents.get(childSnap.header.sessionId), undefined, "一次性子 Agent 结束后应释放");
      const rh = await persistence.open(childSnap.header.sessionId, "read");
      assert.ok(rh);
      await rh.close();
      const wh = await persistence.open(childSnap.header.sessionId, "write");
      assert.ok(wh, "子会话写句柄应已关闭释放");
      await wh.close();
      const cold = await cache.read(persistence, childSnap.header.sessionId);
      assert.ok(cold);
      assert.equal(cold.records.at(-1)?.event.type, "turn/end");
    }
  } finally {
    await agents.close();
    await persistence.close();
  }
});

test("子会话业务失败（审批拒绝、模型报错、步数耗尽）归还 isError:true 且携带结构化 meta，不中止父 Turn 或并行健康子 Agent", async () => {
  const persistence = new MemorySessionPersistence();
  const approvals = new ApprovalService(async () => "rejected" as const);

  const runtime = new LlmRuntime({
    mock: createMockAdapter((request: ModelRequest) => {
      if (request.systemPrompt === SUBAGENT_PROFILES.general.systemPrompt) {
        const prompt = request.messages[0]?.role === "user" ? request.messages[0].text : "";
        if (prompt === "REJECT_ME") {
          return [
            toolCallStep(0, "sub-reject-call", "write_file", { target: "blocked.txt" }),
            { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
          ];
        }
        if (prompt === "MODEL_FAIL") {
          return [{ error: new LlmError("TRANSPORT") }];
        }
        if (prompt === "MAX_STEPS") {
          const stepNum = request.messages.filter((m) => m.role === "tool").length + 1;
          return [
            toolCallStep(0, `loop-call-${stepNum}`, "read_repo", { query: `s${stepNum}` }),
            { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
          ];
        }
        return [
          { chunk: { type: "text", delta: "健康并行子任务成功" } },
          { chunk: { type: "finish", reason: { kind: "stop" } } },
        ];
      }

      const hasToolResult = request.messages.some((m) => m.role === "tool");
      if (!hasToolResult) {
        return [
          toolCallStep(0, "c-reject", DELEGATE_TASK_TOOL_NAME, { profile: "general", title: "审批拒绝任务", prompt: "REJECT_ME" }),
          toolCallStep(1, "c-fail", DELEGATE_TASK_TOOL_NAME, { profile: "general", title: "模型报错任务", prompt: "MODEL_FAIL" }),
          toolCallStep(2, "c-steps", DELEGATE_TASK_TOOL_NAME, { profile: "general", title: "步数耗尽任务", prompt: "MAX_STEPS" }),
          toolCallStep(3, "c-ok", DELEGATE_TASK_TOOL_NAME, { profile: "general", title: "健康并发任务", prompt: "HEALTHY" }),
          { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
        ];
      }
      return [
        { chunk: { type: "text", delta: "父 Agent 已决策收口" } },
        { chunk: { type: "finish", reason: { kind: "stop" } } },
      ];
    }),
  });

  const registry = new ToolRegistry();
  registry.register(makeReadOnlyTool("read_repo"));
  registry.register(makeWriteTool("write_file"));

  const driver = createModelTurnDriver({
    runtime,
    toolRegistry: registry,
    approvalService: approvals,
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "父系统",
  });
  const agents = new AgentManager(persistence, driver);
  registry.register(
    createDelegateTaskTool({
      agents,
      runtime,
      toolRegistry: registry,
      approvalService: approvals,
      fallbackConfig: () => ({ provider: "mock", model: "m" }),
      maxSteps: 2,
    }),
  );

  try {
    const h = await persistence.create({ sessionId: "parent-failures", createdAt: 100 });
    await h.flush();
    await h.close();

    const parent = await agents.load("parent-failures");
    await parent.prompt({ requestId: "f-1", content: [{ type: "text", text: "并发混跑" }] });
    await parent.waitForIdle();

    const events = parent.session.snapshot().events;
    const turnEnd = events.findLast((e) => e.type === "turn/end");
    assert.deepEqual(turnEnd?.data.reason, { kind: "completed" }, "子会话业务失败不得中止父 Turn");

    const results = events.filter((e) => e.type === "tool/result");
    assert.equal(results.length, 4);

    for (const failedIdx of [0, 1, 2]) {
      const res = results[failedIdx]!;
      assert.equal(res.data.message.content[0]?.isError, true);
      const meta = res.data.meta as Record<string, unknown> | undefined;
      assert.ok(meta, `第 ${failedIdx} 个失败结果必须携带结构化 meta`);
      assert.equal(typeof meta.subagentSessionId, "string");
      assert.equal(meta.profile, "general");
      assert.equal(typeof meta.title, "string");
      assert.equal(typeof meta.status, "string");
      assert.equal(typeof meta.reason, "string");
    }

    const okRes = results[3]!;
    assert.equal(okRes.data.message.content[0]?.isError, false);
    assert.deepEqual(okRes.data.message.content[0]?.content, [
      { type: "text", text: "健康并行子任务成功" },
    ]);
  } finally {
    await agents.close();
    await persistence.close();
  }
});

test("父取消级联中止：创建前取消不建孤儿子会话；运行中取消级联触发所有在途子 Agent beginStop 并释放写句柄", async () => {
  const persistence = new MemorySessionPersistence();
  let startedChildren = 0;
  let allStarted!: () => void;
  const allStartedPromise = new Promise<void>((resolve) => { allStarted = resolve; });

  const parentMock = createMockAdapter(() => [
    toolCallStep(0, "cancel-c1", DELEGATE_TASK_TOOL_NAME, { profile: "explore", title: "阻塞子1", prompt: "WAIT_1" }),
    toolCallStep(1, "cancel-c2", DELEGATE_TASK_TOOL_NAME, { profile: "explore", title: "阻塞子2", prompt: "WAIT_2" }),
    { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
  ]);

  const cancellableAdapter: ModelAdapter = {
    async *generate(request: ModelRequest, signal: AbortSignal): AsyncIterable<StreamChunk> {
      if (request.systemPrompt !== SUBAGENT_PROFILES.explore.systemPrompt) {
        yield* parentMock.generate(request, signal);
        return;
      }
      startedChildren++;
      if (startedChildren === 2) allStarted();
      await new Promise<void>((resolve) => {
        if (signal.aborted) { resolve(); return; }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "finish", reason: { kind: "aborted" } };
    },
  };

  const runtime = new LlmRuntime({ mock: cancellableAdapter });
  const registry = new ToolRegistry();
  const approvals = new ApprovalService();
  const driver = createModelTurnDriver({
    runtime,
    toolRegistry: registry,
    approvalService: approvals,
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "父系统",
  });
  const agents = new AgentManager(persistence, driver);
  const delegateTool = createDelegateTaskTool({
    agents,
    runtime,
    toolRegistry: registry,
    approvalService: approvals,
    fallbackConfig: () => ({ provider: "mock", model: "m" }),
  });
  registry.register(delegateTool);

  try {
    // 1. 创建前已取消：直接拒绝且不创建任何孤儿子会话
    const preAborted = new AbortController();
    preAborted.abort();
    const dummyParent = new Session({ sessionId: "parent-pre-abort", createdAt: 50 });
    const prepared = delegateTool.prepare({ profile: "explore", title: "不应创建", prompt: "noop" });
    assert.equal(prepared.ok, true);
    await assert.rejects(
      prepared.call.execute(preAborted.signal, undefined, { session: dummyParent, callId: "pre-call" }),
      (error: unknown) => error instanceof HarnessError && error.code === "ABORTED",
    );
    assert.deepEqual(await persistence.listChildren("parent-pre-abort"), []);

    // 2. 运行中取消父 Turn：两个并发子 Agent 均立即中止、排空并释放写句柄
    const h = await persistence.create({ sessionId: "parent-cancel", createdAt: 100 });
    await h.flush();
    await h.close();

    const parent = await agents.load("parent-cancel");
    await parent.prompt({ requestId: "cancel-req", content: [{ type: "text", text: "启动两个阻塞子任务" }] });
    await allStartedPromise;
    parent.cancel();
    await parent.waitForIdle();

    const parentTurnEnd = parent.session.snapshot().events.findLast((e) => e.type === "turn/end");
    assert.deepEqual(parentTurnEnd?.data.reason, { kind: "aborted", reason: "user" });

    const children = await persistence.listChildren("parent-cancel");
    assert.equal(children.length, 2);
    for (const childSnap of children) {
      assert.equal(agents.get(childSnap.header.sessionId), undefined, "取消后子 Agent 应释放");
      const wh = await persistence.open(childSnap.header.sessionId, "write");
      assert.ok(wh, "取消后子会话写句柄应释放");
      const childEvents = await wh.read();
      await wh.close();
      const childEnd = childEvents.findLast((e) => e.type === "turn/end");
      assert.equal(childEnd?.data.reason.kind, "aborted");
    }
  } finally {
    await agents.close();
    await persistence.close();
  }
});

test("崩溃重启后父子未闭合前缀经 ColdFollowCache 只读投影均闭合为 interrupted 且不自动续跑", async () => {
  const persistence = new MemorySessionPersistence();
  const parentHeader = { sessionId: "crash-parent", createdAt: 100 };
  const childHeader: SubagentSessionHeader = {
    sessionId: "crash-child",
    createdAt: 105,
    kind: "subagent",
    parentSessionId: parentHeader.sessionId,
    parentCallId: "crash-call-1",
    agentProfile: "explore",
    title: "崩溃中断的子任务",
    delegationDepth: 1,
  };

  const pw = await persistence.create(parentHeader);
  await pw.append([
    { type: "turn/start", seq: 0, time: 101, data: { turn: 1 } },
    { type: "step/start", seq: 1, time: 102, data: { turn: 1, step: 1 } },
  ]);
  await pw.close();

  const cw = await persistence.create(childHeader);
  await cw.append([
    { type: "turn/start", seq: 0, time: 106, data: { turn: 1 } },
    { type: "step/start", seq: 1, time: 107, data: { turn: 1, step: 1 } },
  ]);
  await cw.close();

  const cache = new ColdFollowCache();
  const parentView = await cache.read(persistence, parentHeader.sessionId);
  const childView = await cache.read(persistence, childHeader.sessionId);

  assert.ok(parentView);
  assert.ok(childView);
  assert.deepEqual(parentView.records.at(-1)?.event.type, "turn/end");
  assert.deepEqual(
    (parentView.records.at(-1)?.event as { data?: { reason?: unknown } })?.data?.reason,
    { kind: "interrupted" },
  );
  assert.deepEqual(childView.records.at(-1)?.event.type, "turn/end");
  assert.deepEqual(
    (childView.records.at(-1)?.event as { data?: { reason?: unknown } })?.data?.reason,
    { kind: "interrupted" },
  );

  assert.equal((await persistence.stat(childHeader.sessionId))?.eventCount, 2);
  await persistence.close();
});

test("回归：多步子会话末条 assistant/message 仅含 reasoning 时自后向前提取前序末条非空文本摘要", async () => {
  const persistence = new MemorySessionPersistence();
  const runtime = new LlmRuntime({
    mock: createMockAdapter((request: ModelRequest) => {
      if (request.systemPrompt === SUBAGENT_PROFILES.explore.systemPrompt) {
        const hasToolResult = request.messages.some((m) => m.role === "tool");
        if (!hasToolResult) {
          return [
            { chunk: { type: "text", delta: "前序步骤已收集的关键结论" } },
            toolCallStep(0, "sub-read-1", "read_repo", { query: "check" }),
            { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
          ];
        }
        // 末步仅输出 reasoning，无 text 块
        return [
          { chunk: { type: "reasoning", delta: "确认无需再补充文本" } },
          { chunk: { type: "finish", reason: { kind: "stop" } } },
        ];
      }
      const hasToolResult = request.messages.some((m) => m.role === "tool");
      if (!hasToolResult) {
        return [
          toolCallStep(0, "call-multistep", DELEGATE_TASK_TOOL_NAME, {
            profile: "explore",
            title: "多步回退摘要",
            prompt: "分两步探索",
          }),
          { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
        ];
      }
      return [
        { chunk: { type: "text", delta: "父收口" } },
        { chunk: { type: "finish", reason: { kind: "stop" } } },
      ];
    }),
  });

  const registry = new ToolRegistry();
  registry.register(makeReadOnlyTool("read_repo"));
  const approvals = new ApprovalService();
  const driver = createModelTurnDriver({
    runtime,
    toolRegistry: registry,
    approvalService: approvals,
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "父系统",
  });
  const agents = new AgentManager(persistence, driver);
  registry.register(
    createDelegateTaskTool({
      agents,
      runtime,
      toolRegistry: registry,
      approvalService: approvals,
      fallbackConfig: () => ({ provider: "mock", model: "m" }),
    }),
  );

  try {
    const h = await persistence.create({ sessionId: "parent-multistep-summary", createdAt: 100 });
    await h.flush();
    await h.close();

    const parent = await agents.load("parent-multistep-summary");
    await parent.prompt({ requestId: "ms-1", content: [{ type: "text", text: "执行多步子任务" }] });
    await parent.waitForIdle();

    const result = parent.session.snapshot().events.find((e) => e.type === "tool/result");
    assert.ok(result);
    assert.equal(result.data.message.content[0]?.isError, false);
    assert.deepEqual(result.data.message.content[0]?.content, [
      { type: "text", text: "前序步骤已收集的关键结论" },
    ]);
  } finally {
    await agents.close();
    await persistence.close();
  }
});

test("回归：resolveChildModelConfig 覆盖模型保留 timeouts，切换 provider 清除旧 endpointId", () => {
  const parent: ModelConfig = {
    provider: "openai",
    model: "o3",
    endpointId: "ep-openai-1",
    params: { reasoningEffort: "high", temperature: 0.3 },
    timeouts: { requestTimeoutMs: 12_000, idleTimeoutMs: 6_000 },
  };

  // 同 provider 覆盖 model：保留 endpointId 与 timeouts，清除 reasoningEffort
  assert.deepEqual(resolveChildModelConfig(parent, { model: "gpt-4o-mini" }), {
    provider: "openai",
    model: "gpt-4o-mini",
    endpointId: "ep-openai-1",
    params: { temperature: 0.3 },
    timeouts: { requestTimeoutMs: 12_000, idleTimeoutMs: 6_000 },
  });

  // 切换 provider 且未声明 endpointId：清除旧 endpointId，保留 timeouts
  assert.deepEqual(resolveChildModelConfig(parent, { provider: "deepseek", model: "deepseek-chat" }), {
    provider: "deepseek",
    model: "deepseek-chat",
    params: { temperature: 0.3 },
    timeouts: { requestTimeoutMs: 12_000, idleTimeoutMs: 6_000 },
  });

  // 切换 provider 且显式声明 endpointId 与 timeouts：采用角色覆盖值
  assert.deepEqual(
    resolveChildModelConfig(parent, {
      provider: "deepseek",
      model: "deepseek-chat",
      endpointId: "ep-ds-1",
      timeouts: { requestTimeoutMs: 20_000 },
    }),
    {
      provider: "deepseek",
      model: "deepseek-chat",
      endpointId: "ep-ds-1",
      params: { temperature: 0.3 },
      timeouts: { requestTimeoutMs: 20_000 },
    },
  );
});

test("回归：childAgent.prompt() 排队窗口触发父取消时统一抛出带 ABORTED 与 subagentSessionId 的 HarnessError", async () => {
  const persistence = new MemorySessionPersistence();
  const runtime = new LlmRuntime({
    mock: createMockAdapter(() => [
      { chunk: { type: "text", delta: "never" } },
      { chunk: { type: "finish", reason: { kind: "stop" } } },
    ]),
  });
  const registry = new ToolRegistry();
  const approvals = new ApprovalService();
  const realAgents = new AgentManager(persistence, async () => {});

  const controller = new AbortController();
  let capturedChildId = "";

  // 模拟 createSubagent 返回后、进入 childAgent.prompt() 窗口的瞬间父取消竞态
  const raceAgents: Pick<AgentManager, "createSubagent" | "releaseSubagent"> = {
    createSubagent: async (header, runTurn) => {
      capturedChildId = header.sessionId;
      const agent = await realAgents.createSubagent(header, runTurn);
      const originalPrompt = agent.prompt.bind(agent);
      agent.prompt = async (req) => {
        controller.abort();
        return originalPrompt(req);
      };
      return agent;
    },
    releaseSubagent: (id, agent) => realAgents.releaseSubagent(id, agent),
  };

  const delegateTool = createDelegateTaskTool({
    agents: raceAgents,
    runtime,
    toolRegistry: registry,
    approvalService: approvals,
    fallbackConfig: () => ({ provider: "mock", model: "m" }),
  });

  try {
    const parentSession = new Session({ sessionId: "parent-prompt-race", createdAt: 100 });
    const prepared = delegateTool.prepare({
      profile: "explore",
      title: "取消窗口竞态",
      prompt: "触发竞态",
    });
    assert.equal(prepared.ok, true);

    await assert.rejects(
      prepared.call.execute(controller.signal, undefined, { session: parentSession, callId: "race-call-1" }),
      (error: unknown) => {
        assert.ok(error instanceof HarnessError, `期望 HarnessError，实际 ${String(error)}`);
        assert.equal(error.code, "ABORTED");
        assert.deepEqual(error.meta, {
          subagentSessionId: capturedChildId,
          profile: "explore",
          title: "取消窗口竞态",
          status: "aborted",
          reason: "父任务已取消",
        });
        return true;
      },
    );

    // 确认子写句柄已被释放
    assert.equal(realAgents.get(capturedChildId), undefined);
    const wh = await persistence.open(capturedChildId, "write");
    assert.ok(wh);
    await wh.close();
  } finally {
    await realAgents.close();
    await persistence.close();
  }
});

test("回归：createSubagent 与 AgentManager.close() 并发时安全排空不泄漏句柄，且子会话不写入 projectionStore", async () => {
  const persistence = new MemorySessionPersistence();
  const projectionStore = new MemorySessionProjectionStore();

  let enteredCreate!: () => void;
  let releaseCreate!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { enteredCreate = resolve; });
  const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });

  const originalCreate = persistence.create.bind(persistence);
  let interceptNext = true;
  persistence.create = async (header, opts) => {
    if (interceptNext) {
      interceptNext = false;
      enteredCreate();
      await createGate;
    }
    return originalCreate(header, opts);
  };

  const agents = new AgentManager(persistence, async () => {}, { projectionStore });
  const subHeader: SubagentSessionHeader = {
    sessionId: "sub-close-race",
    createdAt: 200,
    kind: "subagent",
    parentSessionId: "root-close-race",
    parentCallId: "call-close-race",
    agentProfile: "explore",
    title: "关闭竞态子会话",
    delegationDepth: 1,
  };

  const creating = agents.createSubagent(subHeader, async ({ session, turn }) => {
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  });
  await enteredPromise;

  // 在 createSubagent 尚未完成时并发关闭 AgentManager
  const closing = agents.close();
  let closeSettledBeforeRelease = false;
  void closing.then(() => { closeSettledBeforeRelease = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(closeSettledBeforeRelease, false, "AgentManager.close() 必须等待在途 createSubagent 排空完成");

  releaseCreate();
  await assert.rejects(creating, /agent_closed/);
  await closing;

  // 确认句柄未泄漏且无残留在线实例
  assert.equal(agents.get(subHeader.sessionId), undefined);
  const retryHandle = await persistence.create(subHeader);
  await retryHandle.flush();
  await retryHandle.close();

  // 额外验证正常子会话运行不向 projectionStore 写入冗余投影
  const agents2 = new AgentManager(persistence, async () => {}, { projectionStore });
  const subHeader2: SubagentSessionHeader = {
    sessionId: "sub-no-proj",
    createdAt: 300,
    kind: "subagent",
    parentSessionId: "root-close-race",
    parentCallId: "call-no-proj",
    agentProfile: "explore",
    title: "无冗余投影子会话",
    delegationDepth: 1,
  };
  const subAgent = await agents2.createSubagent(subHeader2, async ({ session, turn }) => {
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  });
  await subAgent.prompt({ requestId: "np-1", content: [{ type: "text", text: "hi" }] });
  await subAgent.waitForIdle();
  await agents2.releaseSubagent(subHeader2.sessionId, subAgent);
  await agents2.close();

  assert.equal(await projectionStore.get(subHeader2.sessionId), undefined, "子会话不应写入目录投影存储");
  await persistence.close();
});
