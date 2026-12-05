import { test } from "node:test";
import assert from "node:assert/strict";
import { followFrameSchema } from "./follow.ts";

test("follow 帧接受空快照、原始事件、实时结算和终止错误", () => {
  const frames = [
    { type: "snapshot", sessionId: "s1", inheritedEventCount: 0, cursor: -1, records: [], assistantStream: { revision: 0 } },
    { type: "event", event: { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } } },
    { type: "assistant-stream", frame: { type: "end", attemptId: "a", revision: 1, turn: 1, step: 1, index: 0, outcome: { kind: "committed", eventType: "assistant/message", seq: 0 } } },
    { type: "assistant-stream", frame: { type: "end", attemptId: "a", revision: 2, turn: 1, step: 1, index: 0, outcome: { kind: "abandoned" } } },
    { type: "error", error: { code: "follow_sync_failed", message: "失败", details: {} } },
  ];
  for (const frame of frames) assert.equal(followFrameSchema.safeParse(frame).success, true);
  assert.equal(followFrameSchema.safeParse({ type: "assistant-stream", frame: { type: "end", attemptId: "a", revision: 1, turn: 1, step: 1, index: 0, outcome: { kind: "abandoned", seq: 0 } } }).success, false);
});

test("agent 错误允许尚未开始的 Turn，并拒绝无效编号", () => {
  for (const turn of [null, 1]) assert.equal(followFrameSchema.safeParse({ type: "agent/error", turn, message: "失败" }).success, true);
  for (const turn of [undefined, 0, -1]) assert.equal(followFrameSchema.safeParse({ type: "agent/error", turn, message: "失败" }).success, false);
});

test("snapshot 支持可选 subagents 与 subagentApprovals 并兼容旧快照", () => {
  const legacySnapshot = {
    type: "snapshot",
    sessionId: "s1",
    inheritedEventCount: 0,
    cursor: -1,
    records: [],
    assistantStream: { revision: 0 },
  };
  assert.equal(followFrameSchema.safeParse(legacySnapshot).success, true);

  const enrichedSnapshot = {
    ...legacySnapshot,
    subagents: [
      {
        subagentSessionId: "sub-1",
        parentCallId: "call-1",
        profile: "explore",
        title: "检查依赖",
        status: "running",
        stepsUsed: 2,
        createdAt: 100,
        updatedAt: 200,
      },
    ],
    subagentApprovals: [
      {
        subagentSessionId: "sub-1",
        parentCallId: "call-1",
        profile: "general",
        title: "写入文件",
        id: "ap-1",
        operationId: "op-1",
        toolName: "write_file",
        toolVersion: "1.0.0",
        validatedArgs: { path: "demo.txt", flags: [true, 1, null] },
        reason: "写操作需要审批",
      },
    ],
  };
  assert.equal(followFrameSchema.safeParse(enrichedSnapshot).success, true);
});

test("follow 接受 subagent/updated 与 subagent/approval 低频帧并拒绝非法字段或非 JSON validatedArgs", () => {
  const validFrames = [
    {
      type: "subagent/updated",
      subagent: {
        subagentSessionId: "sub-1",
        parentCallId: "call-1",
        profile: "explore",
        title: "探索模块",
        status: "completed",
        stepsUsed: 3,
        createdAt: 10,
        updatedAt: 50,
      },
    },
    {
      type: "subagent/approval",
      action: "added",
      approval: {
        subagentSessionId: "sub-1",
        parentCallId: "call-1",
        profile: "general",
        title: "修改配置",
        id: "ap-1",
        operationId: "op-1",
        toolName: "edit_file",
        reason: "修改文件需审批",
      },
    },
    {
      type: "subagent/approval",
      action: "resolved",
      subagentSessionId: "sub-1",
      id: "ap-1",
    },
  ];
  for (const frame of validFrames) {
    assert.equal(followFrameSchema.safeParse(frame).success, true);
  }

  const invalidFrames = [
    {
      type: "subagent/updated",
      subagent: {
        subagentSessionId: "sub-1",
        parentCallId: "call-1",
        profile: "unknown-role",
        title: "非法角色",
        status: "running",
        stepsUsed: 0,
        createdAt: 10,
        updatedAt: 10,
      },
    },
    {
      type: "subagent/approval",
      action: "added",
      approval: {
        subagentSessionId: "sub-1",
        parentCallId: "call-1",
        profile: "general",
        title: "非法 JSON 参数",
        id: "ap-2",
        operationId: "op-2",
        toolName: "edit_file",
        validatedArgs: { bad: Number.NaN },
        reason: "非 JSON 值",
      },
    },
    {
      type: "subagent/approval",
      action: "resolved",
      subagentSessionId: "sub-1",
      id: "ap-1",
      extra: true,
    },
  ];
  for (const frame of invalidFrames) {
    assert.equal(followFrameSchema.safeParse(frame).success, false);
  }
});

test("实时分片和紧凑快照保留合法 JSON 原字段并拒绝旧格式", () => {
  const chunk = JSON.parse('{"type":"text-delta","index":0,"text":"x","__proto__":{"x":1}}');
  const frame = { type: "assistant-stream", frame: { type: "chunk", attemptId: "a", revision: 1, index: 0, time: 10, chunk } };
  const snapshot = { type: "snapshot", sessionId: "s", inheritedEventCount: 0, cursor: -1, records: [], assistantStream: { revision: 1, activeAttempt: { attemptId: "a", turn: 1, step: 1, nextIndex: 1, stream: [{ type: "chunk", time: 10, chunk }] } } };
  assert.deepEqual(followFrameSchema.parse(frame), frame);
  assert.deepEqual(followFrameSchema.parse(snapshot), snapshot);
  assert.equal(followFrameSchema.safeParse({ ...frame, extra: true }).success, false);
  assert.equal(followFrameSchema.safeParse({ ...frame, frame: { ...frame.frame, chunk: { type: "text", delta: "x" } } }).success, false);
  assert.equal(followFrameSchema.safeParse({ ...snapshot, assistantStream: { ...snapshot.assistantStream, activeAttempt: { ...snapshot.assistantStream.activeAttempt, stream: [{ type: "text-chunks", time0: 1, index: 0, dt: [], texts: [] }] } } }).success, false);
});
