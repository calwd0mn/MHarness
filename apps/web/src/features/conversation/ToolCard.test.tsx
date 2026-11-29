// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { ToolCard } from "./ToolCard.tsx";
import type { ToolView } from "../../session/tools.ts";
import type { ApprovalRequestState } from "../../session/use-approvals.ts";
import { click, mount, type Mounted } from "../../testing/dom.ts";

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
});

function makeApprovals(state?: ApprovalRequestState) {
  return {
    get: vi.fn(() => state),
    observe: vi.fn(),
    submit: vi.fn(async () => {}),
  };
}

function makeTool(overrides: Partial<ToolView> = {}): ToolView {
  return {
    key: JSON.stringify([1, 1, "call-1"]),
    order: 1,
    turn: 1,
    step: 1,
    callId: "call-1",
    name: "read_file",
    rawArguments: '{"path":"src/app.ts","line":12}',
    status: "已校验",
    version: "1.2.0",
    validatedArgs: { path: "src/app.ts", line: 12 },
    ...overrides,
  };
}

test("默认折叠为 DisclosureRow，头部展示工具名、状态语义与参数/错误首行摘要", () => {
  const tool = makeTool({
    status: "失败",
    result: {
      turn: 1,
      step: 1,
      message: {
        id: "msg-1",
        role: "user",
        source: { kind: "tool", callId: "call-1" },
        content: [{ type: "tool-result", toolCallId: "call-1", isError: true, content: [{ type: "text", text: "权限不足\n更多细节" }] }],
      },
      error: { name: "ToolError", code: "E_PERM" },
      meta: { durationMs: 42 },
    },
  });

  mounted = mount(<ToolCard tool={tool} sessionId="s1" approvals={makeApprovals()} />);
  const header = mounted.container.querySelector(".tool-card button[aria-expanded]") as HTMLButtonElement;
  expect(header).not.toBeNull();
  expect(header.getAttribute("aria-expanded")).toBe("false");
  expect(header.textContent).toContain("read_file");
  expect(header.textContent).toContain("失败 · 权限不足");
  expect(header.querySelector('[data-state="error"]')).not.toBeNull();
  // 折叠态不渲染 IN/OUT 面板
  expect(mounted.container.textContent).not.toContain("协议详情");
});

test("点击展开后显示 IN/OUT 双栏与等待输出占位，并在协议详情中保留原始参数、版本、已校验参数与结果元数据", () => {
  const pendingTool = makeTool();
  mounted = mount(<ToolCard tool={pendingTool} sessionId="s1" approvals={makeApprovals()} />);
  const header = mounted.container.querySelector(".tool-card button[aria-expanded]") as HTMLButtonElement;
  click(header);
  expect(header.getAttribute("aria-expanded")).toBe("true");
  expect(mounted.container.textContent).toContain("IN");
  expect(mounted.container.textContent).toContain("OUT");
  expect(mounted.container.textContent).toContain('"path": "src/app.ts"');
  expect(mounted.container.textContent).toContain("等待输出");

  // 带结果的完整展开与次级协议详情
  const doneTool = makeTool({
    status: "成功",
    result: {
      turn: 1,
      step: 1,
      message: {
        id: "msg-2",
        role: "user",
        source: { kind: "tool", callId: "call-1" },
        content: [{ type: "tool-result", toolCallId: "call-1", isError: false, content: [{ type: "text", text: "文件内容第一行" }] }],
      },
      meta: { traceId: "trace-99" },
    },
  });
  mounted.render(<ToolCard tool={doneTool} sessionId="s1" approvals={makeApprovals()} />);
  expect(mounted.container.textContent).toContain("文件内容第一行");
  expect(mounted.container.textContent).not.toContain("等待输出");

  const protocolDetails = mounted.container.querySelector("details") as HTMLDetailsElement;
  expect(protocolDetails).not.toBeNull();
  expect(protocolDetails.querySelector("summary")?.textContent).toBe("协议详情");
  expect(protocolDetails.textContent).toContain("原始参数");
  expect(protocolDetails.textContent).toContain("工具版本");
  expect(protocolDetails.textContent).toContain("1.2.0");
  expect(protocolDetails.textContent).toContain("已校验参数");
  expect(protocolDetails.textContent).toContain("trace-99");
});

test("HTTP 审批确认先于 SSE 时，工具行摘要完整展示审批状态映射", () => {
  const waitingTool = makeTool({
    status: "等待审批",
    operationId: "op-1",
    approval: { id: "apr-1", operationId: "op-1", toolName: "read_file", reason: "需要确认" },
  });

  const cases: Array<{ state: ApprovalRequestState; label: string; dot: string }> = [
    { state: { kind: "confirmed", response: { kind: "decided", outcome: "allowed-once" } }, label: "已允许 · 等待结果", dot: "ongoing" },
    { state: { kind: "confirmed", response: { kind: "decided", outcome: "rejected" } }, label: "已拒绝", dot: "error" },
    { state: { kind: "confirmed", response: { kind: "inactive" } }, label: "审批已失效", dot: "warning" },
    { state: { kind: "confirmed", response: { kind: "missing" } }, label: "审批不存在", dot: "error" },
  ];

  for (const item of cases) {
    mounted = mount(<ToolCard tool={waitingTool} sessionId="s1" approvals={makeApprovals(item.state)} />);
    const header = mounted.container.querySelector(".tool-card button[aria-expanded]") as HTMLButtonElement;
    expect(header.textContent).toContain(item.label);
    expect(header.querySelector(`[data-state="${item.dot}"]`)).not.toBeNull();
    mounted.unmount();
    mounted = undefined;
  }
});
