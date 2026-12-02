import { test } from "node:test";
import assert from "node:assert/strict";
import { FollowController } from "./follow-controller.ts";
import {
  findSubagentForTool,
  projectTools,
  selectDockApprovals,
} from "./tools.ts";

test("FollowController 消费 snapshot、subagent/updated 与 subagent/approval 增量帧", async () => {
  const states = [];
  let callbacks;
  const controller = new FollowController({
    connect(_id, cb) {
      callbacks = cb;
      return { close() {} };
    },
    onState(next) {
      states.push(next);
    },
    retryDelays: [],
  });

  controller.select("parent-1");
  callbacks.frame({
    type: "snapshot",
    sessionId: "parent-1",
    inheritedEventCount: 0,
    cursor: -1,
    records: [],
    assistantStream: { revision: 0 },
    subagents: [
      {
        subagentSessionId: "sub-2",
        parentCallId: "call-2",
        profile: "general",
        title: "修改配置",
        status: "running",
        stepsUsed: 1,
        createdAt: 200,
        updatedAt: 210,
      },
    ],
    subagentApprovals: [
      {
        subagentSessionId: "sub-2",
        parentCallId: "call-2",
        profile: "general",
        title: "修改配置",
        id: "ap-1",
        operationId: "op-1",
        toolName: "write_file",
        toolVersion: "1.0.0",
        validatedArgs: { target: "a.txt" },
        reason: "写操作需确认",
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 10));

  let latest = states.at(-1);
  assert.equal(latest.status, "ready");
  assert.equal(latest.subagents.length, 1);
  assert.equal(latest.subagents[0].subagentSessionId, "sub-2");
  assert.equal(latest.subagentApprovals.length, 1);
  assert.equal(latest.subagentApprovals[0].id, "ap-1");

  // 新增更早 createdAt 的子会话与更新既有子会话
  callbacks.frame({
    type: "subagent/updated",
    subagent: {
      subagentSessionId: "sub-1",
      parentCallId: "call-1",
      profile: "explore",
      title: "只读探索",
      status: "running",
      stepsUsed: 0,
      createdAt: 100,
      updatedAt: 100,
    },
  });
  callbacks.frame({
    type: "subagent/updated",
    subagent: {
      subagentSessionId: "sub-2",
      parentCallId: "call-2",
      profile: "general",
      title: "修改配置",
      status: "completed",
      stepsUsed: 2,
      createdAt: 200,
      updatedAt: 260,
    },
  });
  callbacks.frame({
    type: "subagent/approval",
    action: "resolved",
    subagentSessionId: "sub-2",
    id: "ap-1",
  });
  callbacks.frame({
    type: "subagent/approval",
    action: "added",
    approval: {
      subagentSessionId: "sub-1",
      parentCallId: "call-1",
      profile: "general",
      title: "新审批",
      id: "ap-2",
      operationId: "op-2",
      toolName: "edit_file",
      reason: "需审批",
    },
  });
  await new Promise((r) => setTimeout(r, 10));

  latest = states.at(-1);
  assert.deepEqual(
    latest.subagents.map((item) => ({ id: item.subagentSessionId, status: item.status, steps: item.stepsUsed })),
    [
      { id: "sub-1", status: "running", steps: 0 },
      { id: "sub-2", status: "completed", steps: 2 },
    ],
  );
  assert.deepEqual(
    latest.subagentApprovals.map((item) => `${item.subagentSessionId}:${item.id}`),
    ["sub-1:ap-2"],
  );

  controller.dispose();
});

test("selectDockApprovals 合并父子待审批并携带正确 targetSessionId 与来源标注", () => {
  const tools = projectTools([
    {
      type: "event",
      event: { type: "tool/call", seq: 0, time: 1, data: { turn: 1, step: 1, callId: "p-call", name: "parent_write", arguments: "{}" } },
    },
    {
      type: "event",
      event: { type: "tool/operation", seq: 1, time: 2, data: { turn: 1, step: 1, callId: "p-call", operationId: "p-op", toolName: "parent_write", toolVersion: "1.0", validatedArgs: { x: 1 } } },
    },
    {
      type: "event",
      event: { type: "approval/asked", seq: 2, time: 3, data: { id: "p-ap", operationId: "p-op", toolName: "parent_write", reason: "父写操作" } },
    },
  ]);

  const subApprovals = [
    {
      subagentSessionId: "sub-a",
      parentCallId: "call-sub",
      profile: "general",
      title: "子任务写文件",
      id: "s-ap-1",
      operationId: "s-op-1",
      toolName: "write_file",
      toolVersion: "2.0",
      validatedArgs: { target: "a.md" },
      reason: "子写操作",
    },
    {
      subagentSessionId: "sub-b",
      parentCallId: "call-sub-2",
      profile: "general",
      title: "已确认的子审批",
      id: "s-ap-2",
      operationId: "s-op-2",
      toolName: "write_file",
      reason: "应被过滤",
    },
  ];

  const merged = selectDockApprovals(tools, "parent-1", subApprovals, (session, approvalId) => {
    if (session === "sub-b" && approvalId === "s-ap-2") {
      return { kind: "confirmed", response: { kind: "decided", outcome: "allowed-once" } };
    }
    return undefined;
  });

  assert.equal(merged.length, 2);
  assert.equal(merged[0].targetSessionId, "parent-1");
  assert.equal(merged[0].approvalId, "p-ap");
  assert.equal(merged[0].subagentSource, undefined);

  assert.equal(merged[1].targetSessionId, "sub-a");
  assert.equal(merged[1].approvalId, "s-ap-1");
  assert.deepEqual(merged[1].subagentSource, {
    subagentSessionId: "sub-a",
    profile: "general",
    title: "子任务写文件",
  });
});

test("findSubagentForTool 优先按 parentCallId 匹配，回退读 tool.result.meta.subagentSessionId", () => {
  const subagents = [
    {
      subagentSessionId: "sub-1",
      parentCallId: "call-1",
      profile: "explore",
      title: "任务一",
      status: "completed",
      stepsUsed: 2,
      createdAt: 10,
      updatedAt: 20,
    },
    {
      subagentSessionId: "sub-2",
      parentCallId: "call-other",
      profile: "general",
      title: "任务二",
      status: "completed",
      stepsUsed: 1,
      createdAt: 30,
      updatedAt: 40,
    },
  ];

  const byCallId = findSubagentForTool(
    {
      key: "[1,1,\"call-1\"]",
      order: 1,
      turn: 1,
      step: 1,
      callId: "call-1",
      name: "delegate_task",
      rawArguments: "{}",
      status: "成功",
    },
    subagents,
  );
  assert.equal(byCallId?.subagentSessionId, "sub-1");

  const byMeta = findSubagentForTool(
    {
      key: "[1,1,\"call-fallback\"]",
      order: 2,
      turn: 1,
      step: 1,
      callId: "call-fallback",
      name: "delegate_task",
      rawArguments: "{}",
      status: "成功",
      result: {
        turn: 1,
        step: 1,
        meta: { subagentSessionId: "sub-2" },
        message: {
          id: "m1",
          role: "user",
          source: { kind: "tool", callId: "call-fallback" },
          content: [{ type: "tool-result", toolCallId: "call-fallback", isError: false, content: [] }],
        },
      },
    },
    subagents,
  );
  assert.equal(byMeta?.subagentSessionId, "sub-2");
});
