import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
  followFrameSchema,
  type FollowFrame,
} from "@mharness/session/contracts";
import {
  MemorySessionPersistence,
  type SessionPersistenceSnapshot,
  type SubagentSessionHeader,
} from "@mharness/session/server";
import { AgentManager } from "../agent/manager.ts";
import { createModelTurnDriver } from "../agent/model-turn.ts";
import {
  createDelegateTaskTool,
  DELEGATE_TASK_TOOL_NAME,
  SUBAGENT_PROFILES,
} from "../agent/subagent.ts";
import { ApprovalService } from "../approval/service.ts";
import type { ModelRequest } from "../model/adapter.ts";
import { createMockAdapter, type MockStep } from "../model/providers/mock.ts";
import { LlmRuntime } from "../model/runtime.ts";
import { defineLocalTool, ToolRegistry } from "../tools/registry.ts";
import { defineLocalToolOutput } from "../tools/result.ts";
import { ColdFollowCache } from "./cold-follow-cache.ts";
import { followSession } from "./follow.ts";
import { SubagentRuntimeTracker } from "./subagent-tracker.ts";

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

function makeWriteTool(name: string) {
  return defineLocalTool({
    name,
    version: "2.1.0",
    description: `写工具 ${name}`,
    sideEffect: "side-effect",
    approvalPolicy: "ask",
    input: z.strictObject({ target: z.string(), mode: z.enum(["overwrite", "append"]).optional() }),
    output: defineLocalToolOutput({
      schema: z.strictObject({ written: z.string() }),
      render: (_args, value) => [{ type: "text", text: `wrote:${value.written}` }],
    }),
    handler: async (args) => ({ written: args.target }),
  });
}

async function openSseReader(url: string, signal: AbortSignal): Promise<{
  nextFrame: (timeoutMs?: number) => Promise<FollowFrame>;
  close: () => Promise<void>;
}> {
  const response = await fetch(url, { signal });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const queue: FollowFrame[] = [];

  const nextFrame = async (timeoutMs = 5_000): Promise<FollowFrame> => {
    const deadline = Date.now() + timeoutMs;
    while (queue.length === 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("等待 SSE 帧超时");
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error("读取 SSE 帧超时")), remaining);
          timer.unref();
        }),
      ]);
      if (chunk.done) throw new Error("SSE 流意外结束");
      buffer += decoder.decode(chunk.value, { stream: true });
      for (;;) {
        const idx = buffer.indexOf("\n\n");
        if (idx < 0) break;
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
        if (!dataLine) continue;
        const parsed = followFrameSchema.parse(JSON.parse(dataLine.slice(6)));
        queue.push(parsed);
      }
    }
    return queue.shift()!;
  };

  return {
    nextFrame,
    close: async () => {
      try { await reader.cancel(); } catch { /* 忽略已关闭读取器 */ }
    },
  };
}

async function waitForFrame<T extends FollowFrame>(
  nextFrame: (timeoutMs?: number) => Promise<FollowFrame>,
  predicate: (frame: FollowFrame) => frame is T,
  collected: FollowFrame[] = [],
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("未在超时内收到目标 SSE 帧");
    const frame = await nextFrame(remaining);
    collected.push(frame);
    if (predicate(frame)) return frame;
  }
}

test("父会话 follow 快照恢复活跃子任务与完整未决审批，并支持多窗口审批幂等与广播清除", async () => {
  let notifyAsked!: (info: { id: string }) => void;
  const askedPromise = new Promise<{ id: string }>((resolve) => { notifyAsked = resolve; });
  const approvals = new ApprovalService((asked) => {
    notifyAsked({ id: asked.data.id });
    return new Promise(() => {});
  });

  const registry = new ToolRegistry();
  registry.register(makeWriteTool("write_file"));

  const runtime = new LlmRuntime({
    mock: createMockAdapter((request: ModelRequest) => {
      if (request.systemPrompt === SUBAGENT_PROFILES.general.systemPrompt) {
        const hasToolResult = request.messages.some((m) => m.role === "tool");
        if (!hasToolResult) {
          return [
            toolCallStep(0, "sub-write-call", "write_file", { target: "notes.md", mode: "overwrite" }),
            { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
          ];
        }
        return [
          { chunk: { type: "text", delta: "文件已写入完成" } },
          { chunk: { type: "finish", reason: { kind: "stop" } } },
        ];
      }
      const hasToolResult = request.messages.some((m) => m.role === "tool");
      if (!hasToolResult) {
        return [
          toolCallStep(0, "parent-delegate-1", DELEGATE_TASK_TOOL_NAME, {
            profile: "general",
            title: "写入变更说明",
            prompt: "请写入 notes.md",
          }),
          { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
        ];
      }
      return [
        { chunk: { type: "text", delta: "父任务已收口" } },
        { chunk: { type: "finish", reason: { kind: "stop" } } },
      ];
    }),
  });

  const persistence = new MemorySessionPersistence();
  const driver = createModelTurnDriver({
    runtime,
    toolRegistry: registry,
    approvalService: approvals,
    config: () => ({ provider: "mock", model: "m" }),
    systemPrompt: () => "父系统",
  });
  const agentsRef = new AgentManager(persistence, driver);
  registry.register(
    createDelegateTaskTool({
      agents: agentsRef,
      runtime,
      toolRegistry: registry,
      approvalService: approvals,
      fallbackConfig: () => ({ provider: "mock", model: "m" }),
    }),
  );

  const Fastify = (await import("fastify")).default;
  const { SessionCommandController } = await import("../commands.ts");
  const { SessionDirectory } = await import("./directory.ts");
  const { registerSessionRoutes } = await import("./routes.ts");
  const { registerApprovalRoutes } = await import("../approval/routes.ts");

  const server = Fastify({ logger: false });
  const directory = new SessionDirectory();
  const tracker = new SubagentRuntimeTracker(agentsRef, persistence);
  const commands = new SessionCommandController(agentsRef);
  registerSessionRoutes(server, "/api/sessions", persistence, commands, agentsRef, () => directory, {
    coldFollowCache: new ColdFollowCache(),
    subagentTracker: tracker,
  });
  registerApprovalRoutes(server, "/api/sessions", persistence, agentsRef, approvals);

  const abortA = new AbortController();
  const abortB = new AbortController();
  let readerA: Awaited<ReturnType<typeof openSseReader>> | undefined;
  let readerB: Awaited<ReturnType<typeof openSseReader>> | undefined;
  try {
    const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
    const createRes = await fetch(`${baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(createRes.status, 201);
    const { sessionId: parentId } = (await createRes.json()) as { sessionId: string };

    const msgRes = await fetch(`${baseUrl}/api/sessions/${parentId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "req-1", content: [{ type: "text", text: "开始委派" }] }),
    });
    assert.equal(msgRes.status, 202);

    const asked = await askedPromise;

    // 两个新窗口同时连接父会话 /follow
    readerA = await openSseReader(`${baseUrl}/api/sessions/${parentId}/follow`, abortA.signal);
    readerB = await openSseReader(`${baseUrl}/api/sessions/${parentId}/follow`, abortB.signal);

    const snapA = await readerA.nextFrame();
    const snapB = await readerB.nextFrame();
    assert.equal(snapA.type, "snapshot");
    assert.equal(snapB.type, "snapshot");
    assert.equal(snapA.subagents?.length, 1);
    const subSummary = snapA.subagents![0]!;
    assert.equal(subSummary.parentCallId, "parent-delegate-1");
    assert.equal(subSummary.profile, "general");
    assert.equal(subSummary.title, "写入变更说明");
    assert.equal(subSummary.status, "waiting-approval");
    assert.equal(subSummary.stepsUsed, 1);

    assert.equal(snapA.subagentApprovals?.length, 1);
    const pending = snapA.subagentApprovals![0]!;
    assert.equal(pending.subagentSessionId, subSummary.subagentSessionId);
    assert.equal(pending.parentCallId, "parent-delegate-1");
    assert.equal(pending.id, asked.id);
    assert.equal(pending.toolName, "write_file");
    assert.equal(pending.toolVersion, "2.1.0");
    assert.deepEqual(pending.validatedArgs, { target: "notes.md", mode: "overwrite" });
    assert.ok(pending.reason.length > 0);
    assert.deepEqual(snapB.subagentApprovals, snapA.subagentApprovals);

    // 窗口 A 向子会话审批端点提交 allowed-once -> 200
    const approveUrl = `${baseUrl}/api/sessions/${pending.subagentSessionId}/approvals/${pending.id}/decision`;
    const approveRes = await fetch(approveUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "allowed-once" }),
    });
    assert.equal(approveRes.status, 200);

    // 窗口 B 提交冲突决策（rejected）-> 409 幂等返回既有决定
    const conflictRes = await fetch(approveUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "rejected" }),
    });
    assert.equal(conflictRes.status, 409);
    assert.deepEqual(await conflictRes.json(), { id: pending.id, outcome: "allowed-once" });

    // 两个父窗口均收到 subagent/approval(resolved) 且子任务最终完成
    const resolvedA = await waitForFrame(
      readerA.nextFrame,
      (f): f is Extract<FollowFrame, { type: "subagent/approval"; action: "resolved" }> =>
        f.type === "subagent/approval" && f.action === "resolved" && f.id === pending.id,
    );
    const resolvedB = await waitForFrame(
      readerB.nextFrame,
      (f): f is Extract<FollowFrame, { type: "subagent/approval"; action: "resolved" }> =>
        f.type === "subagent/approval" && f.action === "resolved" && f.id === pending.id,
    );
    assert.equal(resolvedA.subagentSessionId, pending.subagentSessionId);
    assert.equal(resolvedB.subagentSessionId, pending.subagentSessionId);

    const completedA = await waitForFrame(
      readerA.nextFrame,
      (f): f is Extract<FollowFrame, { type: "subagent/updated" }> =>
        f.type === "subagent/updated" && f.subagent.status === "completed",
    );
    assert.equal(completedA.subagent.subagentSessionId, pending.subagentSessionId);
    assert.equal(completedA.subagent.stepsUsed, 2);
  } finally {
    abortA.abort();
    abortB.abort();
    await readerA?.close();
    await readerB?.close();
    tracker.close();
    await server.close();
    await agentsRef.close();
    await persistence.close();
  }
});

test("高频流背压隔离：子会话高频输出大量 assistant-stream 分片绝不进入父会话 follow 连接", async () => {
  const persistence = new MemorySessionPersistence();
  const childChunks: MockStep[] = Array.from({ length: 80 }, (_, i) => ({
    chunk: { type: "text" as const, delta: `SUBAGENT_CHUNK_${i}_` },
  }));
  childChunks.push({ chunk: { type: "finish", reason: { kind: "stop" } } });

  const runtime = new LlmRuntime({
    mock: createMockAdapter((request: ModelRequest) => {
      if (request.systemPrompt === SUBAGENT_PROFILES.explore.systemPrompt) {
        return childChunks;
      }
      const hasToolResult = request.messages.some((m) => m.role === "tool");
      if (!hasToolResult) {
        return [
          toolCallStep(0, "parent-stream-call", DELEGATE_TASK_TOOL_NAME, {
            profile: "explore",
            title: "高频流子任务",
            prompt: "输出大量分片",
          }),
          { chunk: { type: "finish", reason: { kind: "tool_calls" } } },
        ];
      }
      return [
        { chunk: { type: "text", delta: "PARENT_FINAL_OK" } },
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

  const tracker = new SubagentRuntimeTracker(agents, persistence);
  const signal = new AbortController();
  try {
    const h = await persistence.create({ sessionId: "parent-backpressure", createdAt: 100 });
    await h.flush();
    await h.close();

    const stream = followSession(
      agents,
      () => new ColdFollowCache().read(persistence, "parent-backpressure"),
      "parent-backpressure",
      signal.signal,
      () => {},
      tracker,
    );

    const first = await stream.next();
    assert.equal(first.done, false);
    const parent = await agents.load("parent-backpressure");
    await parent.prompt({ requestId: "bp-1", content: [{ type: "text", text: "启动高频子任务" }] });

    const seenFrames: FollowFrame[] = [];
    for await (const raw of stream) {
      if (!raw.startsWith("data: ")) continue;
      const frame = followFrameSchema.parse(JSON.parse(raw.slice(6)));
      seenFrames.push(frame);
      if (frame.type === "event" && frame.event.type === "turn/end") break;
    }

    const leakedChildChunk = seenFrames.some(
      (f) => f.type === "assistant-stream"
        && f.frame.type === "chunk"
        && f.frame.chunk.type === "text-delta"
        && f.frame.chunk.text.includes("SUBAGENT_CHUNK_"),
    );
    assert.equal(leakedChildChunk, false, "父会话 follow 绝不能收到子会话的 assistant-stream 分片");

    const subUpdates = seenFrames.filter((f) => f.type === "subagent/updated");
    assert.ok(subUpdates.length >= 2, "父会话 follow 应收到低频 subagent/updated 状态帧");
    assert.equal(subUpdates.at(-1)?.subagent.status, "completed");
  } finally {
    signal.abort();
    tracker.close();
    await agents.close();
    await persistence.close();
  }
});

test("冷重连重建历史子摘要、未闭合崩溃态推导为 interrupted，且子会话自身 follow 不挂载 tracker", async () => {
  const persistence = new MemorySessionPersistence();
  const parentId = "parent-cold-reconnect";
  const ph = await persistence.create({ sessionId: parentId, createdAt: 100 });
  await ph.flush();
  await ph.close();

  // 1. 已完成的冷子会话
  const completedHeader: SubagentSessionHeader = {
    sessionId: "sub-completed",
    createdAt: 110,
    kind: "subagent",
    parentSessionId: parentId,
    parentCallId: "call-done",
    agentProfile: "explore",
    title: "已完成子任务",
    delegationDepth: 1,
  };
  const ch1 = await persistence.create(completedHeader);
  await ch1.append([
    { type: "turn/start", seq: 0, time: 111, data: { turn: 1 } },
    { type: "step/start", seq: 1, time: 112, data: { turn: 1, step: 1 } },
    { type: "step/end", seq: 2, time: 113, data: { turn: 1, step: 1 } },
    { type: "turn/end", seq: 3, time: 115, data: { turn: 1, reason: { kind: "completed" } } },
  ]);
  await ch1.close();

  // 2. 崩溃未闭合（未收 turn/end）子会话
  const crashedHeader: SubagentSessionHeader = {
    sessionId: "sub-crashed",
    createdAt: 120,
    kind: "subagent",
    parentSessionId: parentId,
    parentCallId: "call-crash",
    agentProfile: "general",
    title: "崩溃未闭合子任务",
    delegationDepth: 1,
  };
  const ch2 = await persistence.create(crashedHeader);
  await ch2.append([
    { type: "turn/start", seq: 0, time: 121, data: { turn: 1 } },
    { type: "step/start", seq: 1, time: 122, data: { turn: 1, step: 1 } },
  ]);
  await ch2.close();

  // 3. 空日志子会话（创建后即崩溃）
  const emptyHeader: SubagentSessionHeader = {
    sessionId: "sub-empty",
    createdAt: 130,
    kind: "subagent",
    parentSessionId: parentId,
    parentCallId: "call-empty",
    agentProfile: "explore",
    title: "空日志子任务",
    delegationDepth: 1,
  };
  const ch3 = await persistence.create(emptyHeader);
  await ch3.flush();
  await ch3.close();

  const listChildrenCalls: string[] = [];
  const origListChildren = persistence.listChildren.bind(persistence);
  persistence.listChildren = async (pid: string): Promise<readonly SessionPersistenceSnapshot[]> => {
    listChildrenCalls.push(pid);
    return origListChildren(pid);
  };

  const agents = new AgentManager(persistence, async () => {});
  const tracker = new SubagentRuntimeTracker(agents, persistence);
  const Fastify = (await import("fastify")).default;
  const { SessionCommandController } = await import("../commands.ts");
  const { SessionDirectory } = await import("./directory.ts");
  const { registerSessionRoutes } = await import("./routes.ts");

  const server = Fastify({ logger: false });
  const directory = new SessionDirectory();
  const commands = new SessionCommandController(agents);
  registerSessionRoutes(server, "/api/sessions", persistence, commands, agents, () => directory, {
    coldFollowCache: new ColdFollowCache(),
    subagentTracker: tracker,
  });

  const abortParent = new AbortController();
  const abortChild = new AbortController();
  let parentReader: Awaited<ReturnType<typeof openSseReader>> | undefined;
  let childReader: Awaited<ReturnType<typeof openSseReader>> | undefined;
  try {
    const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
    parentReader = await openSseReader(`${baseUrl}/api/sessions/${parentId}/follow`, abortParent.signal);
    const parentSnap = await parentReader.nextFrame();
    assert.equal(parentSnap.type, "snapshot");
    assert.deepEqual(
      parentSnap.subagents?.map((s) => ({
        id: s.subagentSessionId,
        status: s.status,
        stepsUsed: s.stepsUsed,
      })),
      [
        { id: "sub-completed", status: "completed", stepsUsed: 1 },
        { id: "sub-crashed", status: "interrupted", stepsUsed: 1 },
        { id: "sub-empty", status: "interrupted", stepsUsed: 0 },
      ],
    );

    listChildrenCalls.length = 0;
    childReader = await openSseReader(`${baseUrl}/api/sessions/sub-completed/follow`, abortChild.signal);
    const childSnap = await childReader.nextFrame();
    assert.equal(childSnap.type, "snapshot");
    assert.equal(childSnap.subagents, undefined);
    assert.equal(childSnap.subagentApprovals, undefined);
    assert.deepEqual(listChildrenCalls, [], "冷态子会话自身建立 follow 时不应触发 listChildren");
  } finally {
    abortParent.abort();
    abortChild.abort();
    await parentReader?.close();
    await childReader?.close();
    tracker.close();
    await server.close();
    await agents.close();
    await persistence.close();
  }
});

test("回归：snapshotForParent 冷读其他子会话期间已结算活跃子会话被驱逐仍保留在快照中", async () => {
  const persistence = new MemorySessionPersistence();
  const parentId = "parent-evict-race";
  const ph = await persistence.create({ sessionId: parentId, createdAt: 100 });
  await ph.flush();
  await ph.close();

  // S2：冷态已持久化子会话
  const s2Header: SubagentSessionHeader = {
    sessionId: "sub-s2-cold",
    createdAt: 120,
    kind: "subagent",
    parentSessionId: parentId,
    parentCallId: "call-s2",
    agentProfile: "explore",
    title: "冷态子任务 S2",
    delegationDepth: 1,
  };
  const h2 = await persistence.create(s2Header);
  await h2.append([
    { type: "turn/start", seq: 0, time: 121, data: { turn: 1 } },
    { type: "step/start", seq: 1, time: 122, data: { turn: 1, step: 1 } },
    { type: "turn/end", seq: 2, time: 125, data: { turn: 1, reason: { kind: "completed" } } },
  ]);
  await h2.close();

  const agents = new AgentManager(persistence, async () => {});
  const tracker = new SubagentRuntimeTracker(agents, persistence);

  // S1：通过 createSubagent 创建并在 tracker.#active 中，完成 turn/end 但尚未 releaseSubagent
  const s1Header: SubagentSessionHeader = {
    sessionId: "sub-s1-active",
    createdAt: 110,
    kind: "subagent",
    parentSessionId: parentId,
    parentCallId: "call-s1",
    agentProfile: "general",
    title: "活跃结算子任务 S1",
    delegationDepth: 1,
  };
  const s1Agent = await agents.createSubagent(s1Header, async ({ session, turn }) => {
    await session.commit({ type: "step/start", data: { turn, step: 1 } });
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  });

  try {
    await s1Agent.prompt({ requestId: "r-s1", content: [{ type: "text", text: "运行 S1" }] });
    await s1Agent.waitForIdle();

    // 在冷读 S2 的异步窗口期间驱逐 S1（触发 onStopped 从 tracker.#active 删除）
    const origOpen = persistence.open.bind(persistence);
    let evicted = false;
    persistence.open = async (sessionId, access) => {
      if (sessionId === "sub-s2-cold" && access === "read" && !evicted) {
        evicted = true;
        await agents.releaseSubagent("sub-s1-active", s1Agent);
      }
      return origOpen(sessionId, access);
    };

    const snapshot = await tracker.snapshotForParent(parentId);
    assert.deepEqual(
      snapshot.subagents.map((item) => ({
        id: item.subagentSessionId,
        status: item.status,
        stepsUsed: item.stepsUsed,
      })),
      [
        { id: "sub-s1-active", status: "completed", stepsUsed: 1 },
        { id: "sub-s2-cold", status: "completed", stepsUsed: 1 },
      ],
    );
  } finally {
    tracker.close();
    await agents.close();
    await persistence.close();
  }
});
