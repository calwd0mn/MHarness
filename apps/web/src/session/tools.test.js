import { test } from "node:test";
import assert from "node:assert/strict";
import {
  projectTools,
  resolveToolDisplayStatus,
  formatToolSummary,
  formatToolInput,
  formatToolOutput,
  selectPendingApprovals,
  latestReasoningLine,
} from "./tools.ts";

function makeTool(overrides = {}) {
  return {
    key: JSON.stringify([1, 1, "call-1"]),
    order: 1,
    turn: 1,
    step: 1,
    callId: "call-1",
    name: "read_file",
    rawArguments: '{"path":"src/app.ts","line":12}',
    status: "准备调用",
    ...overrides,
  };
}

function makeResult(content, { isError = false, error } = {}) {
  return {
    turn: 1,
    step: 1,
    message: {
      role: "tool",
      source: { callId: "call-1", name: "read_file" },
      content: [{ type: "tool-result", callId: "call-1", isError, content }],
    },
    ...(error ? { error } : {}),
  };
}

test("resolveToolDisplayStatus 在 HTTP 确认先于 SSE 时完整映射审批状态", () => {
  const waiting = makeTool({
    status: "等待审批",
    operationId: "op-1",
    approval: { id: "apr-1", operationId: "op-1", reason: "需要确认" },
  });

  assert.deepEqual(
    resolveToolDisplayStatus(waiting, { kind: "confirmed", response: { kind: "decided", outcome: "allowed-once" } }),
    { label: "已允许 · 等待结果", state: "ongoing" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(waiting, { kind: "confirmed", response: { kind: "decided", outcome: "rejected" } }),
    { label: "已拒绝", state: "error" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(waiting, { kind: "confirmed", response: { kind: "inactive" } }),
    { label: "审批已失效", state: "warning" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(waiting, { kind: "confirmed", response: { kind: "missing" } }),
    { label: "审批不存在", state: "error" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(waiting, { kind: "confirmed", response: { kind: "decided", outcome: "cancelled" } }),
    { label: "审批已结束", state: "warning" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(waiting, { kind: "confirmed", response: { kind: "decided", outcome: "unavailable" } }),
    { label: "审批已结束", state: "warning" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(waiting, { kind: "closed" }),
    { label: "审批已失效", state: "warning" },
  );
});

test("resolveToolDisplayStatus 在权威事件到达后优先权威状态，并正确映射基础状态", () => {
  const confirmedAllow = { kind: "confirmed", response: { kind: "decided", outcome: "allowed-once" } };

  // result 优先于 HTTP 确认与 decision
  assert.deepEqual(
    resolveToolDisplayStatus(
      makeTool({ status: "成功", decision: "allowed-once", result: makeResult([{ type: "text", text: "ok" }]) }),
      confirmedAllow,
    ),
    { label: "成功", state: "done" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(
      makeTool({
        status: "失败",
        decision: "rejected",
        result: makeResult([{ type: "text", text: "denied" }], {
          isError: true,
          error: { code: "APPROVAL_REJECTED", message: "审批被拒绝" },
        }),
      }),
    ),
    { label: "失败", state: "error" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(
      makeTool({
        status: "超时",
        result: makeResult([], { isError: true, error: { code: "TOOL_TIMEOUT", message: "timeout" } }),
      }),
    ),
    { label: "超时", state: "error" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(
      makeTool({
        status: "已取消",
        result: makeResult([], { isError: true, error: { code: "TOOL_ABORTED", message: "aborted" } }),
      }),
    ),
    { label: "已取消", state: "error" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(
      makeTool({
        status: "未开始",
        result: makeResult([], { isError: true, error: { code: "TOOL_NOT_STARTED", message: "not started" } }),
      }),
    ),
    { label: "未开始", state: "error" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(
      makeTool({
        status: "结果未确认",
        result: makeResult([], { isError: true, error: { code: "TOOL_OUTCOME_UNKNOWN", message: "unknown" } }),
      }),
    ),
    { label: "结果未确认", state: "warning" },
  );

  // decision 无 result 时优先于 HTTP 确认
  assert.deepEqual(
    resolveToolDisplayStatus(makeTool({ status: "等待结果", decision: "allowed-once" })),
    { label: "已允许 · 等待结果", state: "ongoing" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(makeTool({ status: "审批已结束", decision: "rejected" })),
    { label: "已拒绝", state: "error" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(makeTool({ status: "审批已结束", decision: "cancelled" })),
    { label: "审批已结束", state: "warning" },
  );
  assert.deepEqual(
    resolveToolDisplayStatus(makeTool({ status: "审批已结束", decision: "unavailable" })),
    { label: "审批已结束", state: "warning" },
  );

  // 基础状态
  assert.deepEqual(resolveToolDisplayStatus(makeTool({ status: "准备调用" })), { label: "准备调用", state: "ongoing" });
  assert.deepEqual(resolveToolDisplayStatus(makeTool({ status: "已校验" })), { label: "已校验", state: "ongoing" });
  assert.deepEqual(resolveToolDisplayStatus(makeTool({ status: "等待结果" })), { label: "等待结果", state: "ongoing" });
  assert.deepEqual(resolveToolDisplayStatus(makeTool({ status: "等待审批" })), { label: "等待审批", state: "warning" });
  assert.deepEqual(resolveToolDisplayStatus(makeTool({ status: "审批已失效" })), { label: "审批已失效", state: "warning" });
});

test("formatToolSummary 优先展示错误首行，否则提取参数摘要或回退截断原文", () => {
  const errTool = makeTool({
    validatedArgs: { path: "a.ts" },
    result: makeResult([{ type: "text", text: "文本第一行\n第二行" }], {
      isError: true,
      error: { code: "E_FAIL", message: "第一行错误\n第二行细节" },
    }),
  });
  assert.equal(formatToolSummary(errTool), "第一行错误");

  const textErrTool = makeTool({
    result: makeResult([{ type: "text", text: "  \n错误文本首行\n次行" }], { isError: true }),
  });
  assert.equal(formatToolSummary(textErrTool), "错误文本首行");

  const codeOnlyErrTool = makeTool({
    result: makeResult([], { isError: true, error: { code: "INVALID_INPUT", message: "  " } }),
  });
  assert.equal(formatToolSummary(codeOnlyErrTool), "INVALID_INPUT");

  const validatedTool = makeTool({ validatedArgs: { path: "src/index.ts", count: 3 } });
  assert.equal(formatToolSummary(validatedTool), "path=src/index.ts, count=3");

  const rawJsonTool = makeTool({ rawArguments: '{"cmd":"ls -la","cwd":"/tmp"}' });
  assert.equal(formatToolSummary(rawJsonTool), "cmd=ls -la, cwd=/tmp");

  const brokenRawTool = makeTool({ rawArguments: "line1\n  line2   " + "x".repeat(200) });
  const summary = formatToolSummary(brokenRawTool);
  assert.ok(!summary.includes("\n"));
  assert.ok(summary.startsWith("line1 line2 "));
  assert.ok(summary.length <= 120);
});

test("formatToolInput 与 formatToolOutput 正确格式化输入与各类输出块", () => {
  assert.equal(
    formatToolInput(makeTool({ validatedArgs: { a: 1 }, rawArguments: '{"b":2}' })),
    '{\n  "a": 1\n}',
  );
  assert.equal(
    formatToolInput(makeTool({ rawArguments: '{"b":2}' })),
    '{\n  "b": 2\n}',
  );
  assert.equal(
    formatToolInput(makeTool({ rawArguments: "not-json" })),
    "not-json",
  );

  assert.equal(formatToolOutput(makeTool()), "");
  assert.equal(
    formatToolOutput(
      makeTool({
        result: makeResult([
          { type: "text", text: "第一段" },
          { type: "image", url: "https://example.com/a.png" },
        ]),
      }),
    ),
    '第一段\n{\n  "type": "image",\n  "url": "https://example.com/a.png"\n}',
  );
  assert.equal(
    formatToolOutput(
      makeTool({
        result: makeResult([], { isError: true, error: { code: "E_BOOM", message: "发生错误" } }),
      }),
    ),
    "E_BOOM: 发生错误",
  );
  assert.equal(
    formatToolOutput(
      makeTool({
        result: makeResult([{ type: "text", text: "  \n  " }], { isError: true, error: { code: "E_BLANK", message: "空白回退" } }),
      }),
    ),
    "E_BLANK: 空白回退",
  );
});

test("selectPendingApprovals 仅返回未决且本地未确认/未关闭项，保留顺序与跨步独立性", () => {
  const event = (seq, type, data) => ({ type: "event", event: { seq, time: seq, surfaceOp: "append", type, data } });
  const records = [
    event(1, "tool/call", { turn: 1, step: 1, callId: "same", name: "a", arguments: "{}" }),
    event(2, "tool/operation", { turn: 1, step: 1, callId: "same", operationId: "op-1", toolVersion: "1.0", validatedArgs: {} }),
    event(3, "approval/asked", { id: "apr-1", operationId: "op-1", reason: "r1" }),
    event(4, "tool/call", { turn: 1, step: 2, callId: "same", name: "b", arguments: "{}" }),
    event(5, "tool/operation", { turn: 1, step: 2, callId: "same", operationId: "op-2", toolVersion: "1.0", validatedArgs: {} }),
    event(6, "approval/asked", { id: "apr-2", operationId: "op-2", reason: "r2" }),
    event(7, "tool/call", { turn: 2, step: 1, callId: "c3", name: "c", arguments: "{}" }),
    event(8, "tool/operation", { turn: 2, step: 1, callId: "c3", operationId: "op-3", toolVersion: "1.0", validatedArgs: {} }),
    event(9, "approval/asked", { id: "apr-3", operationId: "op-3", reason: "r3" }),
    event(10, "turn/end", { turn: 2, reason: { kind: "aborted" } }),
  ];
  const tools = projectTools(records);

  assert.deepEqual(selectPendingApprovals(tools, null), []);
  assert.deepEqual(
    selectPendingApprovals(tools, "s1").map((t) => t.operationId),
    ["op-1", "op-2"],
  );

  // pending / unknown 仍留队，confirmed / closed 出队
  const states = new Map([
    ["apr-1", { kind: "confirmed", response: { kind: "decided", outcome: "allowed-once" } }],
    ["apr-2", { kind: "unknown", outcome: "allowed-once" }],
  ]);
  assert.deepEqual(
    selectPendingApprovals(tools, "s1", (_s, id) => states.get(id)).map((t) => t.operationId),
    ["op-2"],
  );

  states.set("apr-2", { kind: "pending", outcome: "allowed-once" });
  assert.deepEqual(
    selectPendingApprovals(tools, "s1", (_s, id) => states.get(id)).map((t) => t.operationId),
    ["op-2"],
  );

  states.set("apr-2", { kind: "closed" });
  assert.deepEqual(
    selectPendingApprovals(tools, "s1", (_s, id) => states.get(id)).map((t) => t.operationId),
    [],
  );
});

test("latestReasoningLine 流式取末行非空、结算取首行非空、纯空白返回空串", () => {
  const text = "\n  先检查配置  \n\n  再确认边界 \n  ";
  assert.equal(latestReasoningLine(text, true), "再确认边界");
  assert.equal(latestReasoningLine(text, false), "先检查配置");
  assert.equal(latestReasoningLine(" \n\t\r\n ", true), "");
  assert.equal(latestReasoningLine("", false), "");
});
