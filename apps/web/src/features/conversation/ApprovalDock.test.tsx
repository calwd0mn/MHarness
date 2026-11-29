// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { ApprovalDock } from "./ApprovalDock.tsx";
import type { ToolView } from "../../session/tools.ts";
import type { ApprovalRequestState } from "../../session/use-approvals.ts";
import { click, dispatch, keyDown, mount, type Mounted } from "../../testing/dom.ts";

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
});

function makeTool(id: string, overrides: Partial<ToolView> = {}): ToolView {
  return {
    key: JSON.stringify([1, 1, id]),
    order: 1,
    turn: 1,
    step: 1,
    callId: id,
    name: `tool_${id}`,
    rawArguments: `{"id":"${id}"}`,
    status: "等待审批",
    operationId: `op-${id}`,
    version: "v1",
    validatedArgs: { id },
    approval: { id: `apr-${id}`, operationId: `op-${id}`, toolName: `tool_${id}`, reason: `需要确认 ${id}` },
    ...overrides,
  };
}

function makeApprovals(states: Map<string, ApprovalRequestState> = new Map()) {
  const submit = vi.fn(async () => {});
  return {
    get: vi.fn((_session: string, approvalId: string, _operation: string) => states.get(approvalId)),
    observe: vi.fn(),
    submit,
  };
}

test("无活跃待审批时不渲染任何节点", () => {
  const approvals = makeApprovals();
  mounted = mount(<ApprovalDock tools={[]} sessionId="s1" enabled approvals={approvals} />);
  expect(mounted.container.innerHTML).toBe("");

  const decidedTool = makeTool("a", { decision: "allowed-once" });
  mounted.render(<ApprovalDock tools={[decidedTool]} sessionId="s1" enabled approvals={approvals} />);
  expect(mounted.container.innerHTML).toBe("");

  mounted.render(<ApprovalDock tools={[makeTool("a")]} sessionId={null} enabled approvals={approvals} />);
  expect(mounted.container.innerHTML).toBe("");
});

test("单项待审批直接展示琥珀警示条、工具名、条件版本、原因、已校验参数与双按钮，不显示 1 / N 计数", () => {
  const approvals = makeApprovals();
  const tool = makeTool("write", { name: "write_file", version: "v2", validatedArgs: { path: "a.ts" } });
  mounted = mount(<ApprovalDock tools={[tool]} sessionId="s1" enabled approvals={approvals} />);

  const dock = mounted.container.querySelector('[aria-label="审批详情"]') as HTMLElement;
  expect(dock).not.toBeNull();
  expect(dock.querySelector('[data-state="warning"]')).not.toBeNull();
  expect(dock.textContent).toContain("等待审批");
  expect(dock.textContent).toContain("write_file");
  expect(dock.textContent).toContain("v2");
  expect(dock.textContent).toContain("审批原因：需要确认 write");
  expect(dock.textContent).toContain('"path": "a.ts"');
  expect(dock.textContent).not.toContain("1 /");

  const buttons = [...dock.querySelectorAll("button")];
  expect(buttons.map((b) => b.textContent)).toEqual(["拒绝", "单次允许"]);
  click(buttons[1]);
  expect(approvals.submit).toHaveBeenCalledWith("s1", "apr-write", "op-write", "allowed-once");

  // 无 version 时不渲染 undefined
  const noVersionTool = makeTool("nov", { version: undefined });
  mounted.render(<ApprovalDock tools={[noVersionTool]} sessionId="s1" enabled approvals={approvals} />);
  expect(mounted.container.textContent).not.toContain("undefined");
});

test("多并发待审批瀑布流：先展示 1 / 2，第 1 项 HTTP 确认后切换至第 2 项，全部确认后收起", () => {
  const states = new Map<string, ApprovalRequestState>();
  const approvals = makeApprovals(states);
  const tools = [makeTool("first"), makeTool("second")];

  mounted = mount(<ApprovalDock tools={tools} sessionId="s1" enabled approvals={approvals} />);
  expect(mounted.container.textContent).toContain("1 / 2");
  expect(mounted.container.textContent).toContain("tool_first");
  expect(mounted.container.textContent).not.toContain("tool_second");

  // 第 1 项 HTTP 确认后出队，展示第 2 项且隐藏 1 / N 计数
  states.set("apr-first", { kind: "confirmed", response: { kind: "decided", outcome: "allowed-once" } });
  mounted.render(<ApprovalDock tools={tools} sessionId="s1" enabled approvals={approvals} />);
  expect(mounted.container.textContent).not.toContain("1 /");
  expect(mounted.container.textContent).not.toContain("tool_first");
  expect(mounted.container.textContent).toContain("tool_second");

  // 第 2 项关闭后整体收起
  states.set("apr-second", { kind: "closed" });
  mounted.render(<ApprovalDock tools={tools} sessionId="s1" enabled approvals={approvals} />);
  expect(mounted.container.innerHTML).toBe("");
});

test("保留 useApprovals 请求锁边界：pending 禁用双按钮，unknown 仅允许重试原决定", () => {
  const states = new Map<string, ApprovalRequestState>([
    ["apr-a", { kind: "pending", outcome: "allowed-once" }],
  ]);
  const approvals = makeApprovals(states);
  const tools = [makeTool("a")];

  mounted = mount(<ApprovalDock tools={tools} sessionId="s1" enabled approvals={approvals} />);
  const buttons = () => [...mounted!.container.querySelectorAll("button")];
  expect(buttons()[0].disabled).toBe(true);
  expect(buttons()[1].disabled).toBe(true);
  expect(mounted.container.textContent).toContain("正在提交");

  states.set("apr-a", { kind: "unknown", outcome: "allowed-once" });
  mounted.render(<ApprovalDock tools={tools} sessionId="s1" enabled approvals={approvals} />);
  expect(buttons()[0].disabled).toBe(true); // 拒绝禁用
  expect(buttons()[1].disabled).toBe(false); // 单次允许可重试
  expect(mounted.container.textContent).toContain("结果未知，请重试相同决定");
  click(buttons()[1]);
  expect(approvals.submit).toHaveBeenCalledWith("s1", "apr-a", "op-a", "allowed-once");
});

test("键盘快捷键仅在容器自身聚焦且非重复/非 IME 时触发，不抢内部按钮", () => {
  const approvals = makeApprovals();
  const tools = [makeTool("k")];
  mounted = mount(<ApprovalDock tools={tools} sessionId="s1" enabled approvals={approvals} />);
  const dock = mounted.container.querySelector('[aria-label="审批详情"]') as HTMLElement;
  const rejectBtn = dock.querySelectorAll("button")[0];

  // 内部按钮上按 Enter 不触发容器快捷键
  keyDown(rejectBtn, { key: "Enter" });
  expect(approvals.submit).not.toHaveBeenCalled();

  // repeat: true 不触发
  keyDown(dock, { key: "Enter", repeat: true });
  expect(approvals.submit).not.toHaveBeenCalled();

  // IME 组合输入不触发
  dispatch(dock, new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
  expect(approvals.submit).not.toHaveBeenCalled();

  // 容器自身按 Enter -> allowed-once，按 Escape -> rejected
  expect(keyDown(dock, { key: "Enter" }).defaultPrevented).toBe(true);
  expect(approvals.submit).toHaveBeenLastCalledWith("s1", "apr-k", "op-k", "allowed-once");

  expect(keyDown(dock, { key: "Escape" }).defaultPrevented).toBe(true);
  expect(approvals.submit).toHaveBeenLastCalledWith("s1", "apr-k", "op-k", "rejected");
});
