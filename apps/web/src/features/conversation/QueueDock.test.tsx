// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { QueueDock, type QueuedMessage } from "./QueueDock.tsx";
import { byLabel, click, dispatch, keyDown, mount, typeInto, type Mounted } from "../../testing/dom.ts";

let mounted: Mounted | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; vi.useRealTimers(); });
const one: QueuedMessage[] = [{ id: "a", text: "第一条" }];
const three: QueuedMessage[] = [{ id: "a", text: "第一条" }, { id: "b", text: "第二条" }, { id: "c", text: "第三条" }];
const handlers = () => ({ onEdit: vi.fn(), onRemove: vi.fn(), onSendNow: vi.fn() });
const rows = () => [...mounted!.container.querySelectorAll("li")];
const editor = () => mounted!.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑待发消息"]');

function startEditing(items = one) {
  const props = handlers();
  mounted = mount(<QueueDock items={items} {...props} />);
  click(byLabel(rows()[0], "编辑"));
  return props;
}

test("空队列不渲染任何节点", () => {
  mounted = mount(<QueueDock items={[]} {...handlers()} />);
  expect(mounted.container.innerHTML).toBe("");
});

test("单条直接展示预览与操作按钮，没有折叠头", () => {
  mounted = mount(<QueueDock items={one} {...handlers()} />);
  expect(mounted.container.querySelector("[aria-expanded]")).toBeNull();
  expect(rows()).toHaveLength(1);
  expect(rows()[0].textContent).toContain("第一条");
  for (const label of ["编辑", "移除", "立即发送"]) byLabel(rows()[0], label);
});

test("多条默认折叠显示计数，点击头部展开与收起", () => {
  mounted = mount(<QueueDock items={three} {...handlers()} />);
  const head = mounted.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  expect(head.textContent).toContain("3 条待发消息");
  expect(head.getAttribute("aria-expanded")).toBe("false");
  expect(rows()).toHaveLength(0);
  click(head);
  expect(head.getAttribute("aria-expanded")).toBe("true");
  expect(rows().map((row) => row.querySelector("p")?.textContent)).toEqual(["第一条", "第二条", "第三条"]);
  click(head);
  expect(rows()).toHaveLength(0);
});

test("移除与立即发送回报对应条目", () => {
  const props = handlers();
  mounted = mount(<QueueDock items={three} {...props} />);
  click(mounted.container.querySelector("button[aria-expanded]")!);
  click(byLabel(rows()[1], "移除"));
  click(byLabel(rows()[2], "立即发送"));
  expect(props.onRemove).toHaveBeenCalledWith("b");
  expect(props.onSendNow).toHaveBeenCalledWith("c");
});

test("行内编辑：聚焦原文，Enter 保存去首尾空白的新文本并退出", () => {
  const props = startEditing();
  const field = editor()!;
  expect(field.value).toBe("第一条");
  expect(document.activeElement).toBe(field);
  typeInto(field, "  改后的内容  ");
  expect(keyDown(field, { key: "Enter" }).defaultPrevented).toBe(true);
  expect(props.onEdit).toHaveBeenCalledExactlyOnceWith("a", "改后的内容");
  expect(editor()).toBeNull();
});

test("Escape 放弃修改；未修改或空白内容按 Enter 不回报编辑", () => {
  const props = startEditing();
  typeInto(editor()!, "不要");
  keyDown(editor()!, { key: "Escape" });
  expect(editor()).toBeNull();
  expect(rows()[0].textContent).toContain("第一条");
  click(byLabel(rows()[0], "编辑"));
  keyDown(editor()!, { key: "Enter" });
  expect(editor()).toBeNull();
  click(byLabel(rows()[0], "编辑"));
  typeInto(editor()!, "   ");
  expect(byLabel<HTMLButtonElement>(rows()[0], "保存").disabled).toBe(true);
  keyDown(editor()!, { key: "Enter" });
  expect(editor()).not.toBeNull();
  expect(props.onEdit).not.toHaveBeenCalled();
});

test("Shift+Enter 保留换行，不保存", () => {
  const props = startEditing();
  expect(keyDown(editor()!, { key: "Enter", shiftKey: true }).defaultPrevented).toBe(false);
  expect(editor()).not.toBeNull();
  expect(props.onEdit).not.toHaveBeenCalled();
});

test("输入法组合、229、组合结束 10ms 内与长按重复的回车都不保存，且组合期 Escape 不退出编辑", () => {
  vi.useFakeTimers();
  const props = startEditing();
  const field = editor()!;
  typeInto(field, "中文");
  // 未触发 compositionstart 时单独验证 event.nativeEvent.isComposing 路径
  expect(keyDown(field, { key: "Enter", isComposing: true }).defaultPrevented).toBe(false);
  expect(keyDown(field, { key: "Escape", isComposing: true }).defaultPrevented).toBe(false);
  expect(editor()).not.toBeNull();
  dispatch(field, new CompositionEvent("compositionstart", { bubbles: true }));
  expect(keyDown(field, { key: "Enter" }).defaultPrevented).toBe(false);
  expect(keyDown(field, { key: "Escape" }).defaultPrevented).toBe(false);
  expect(editor()).not.toBeNull();
  dispatch(field, new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
  keyDown(field, { key: "Enter" });
  expect(keyDown(field, { key: "Enter", keyCode: 229 }).defaultPrevented).toBe(false);
  expect(keyDown(field, { key: "Escape", keyCode: 229 }).defaultPrevented).toBe(false);
  vi.advanceTimersByTime(10);
  keyDown(field, { key: "Enter", repeat: true });
  expect(props.onEdit).not.toHaveBeenCalled();
  expect(editor()).not.toBeNull();
  keyDown(field, { key: "Enter" });
  expect(props.onEdit).toHaveBeenCalledExactlyOnceWith("a", "中文");
});

test("保存与取消按钮等价于 Enter 与 Escape", () => {
  const props = startEditing();
  typeInto(editor()!, "按钮保存");
  click(byLabel(rows()[0], "保存"));
  expect(props.onEdit).toHaveBeenCalledWith("a", "按钮保存");
  click(byLabel(rows()[0], "编辑"));
  click(byLabel(rows()[0], "取消编辑"));
  expect(editor()).toBeNull();
});

test("正在编辑的条目被外部移除后退出编辑态", () => {
  const props = handlers();
  mounted = mount(<QueueDock items={three} {...props} />);
  click(mounted.container.querySelector("button[aria-expanded]")!);
  click(byLabel(rows()[1], "编辑"));
  expect(editor()).not.toBeNull();
  mounted.render(<QueueDock items={[three[0], three[2]]} {...props} />);
  expect(editor()).toBeNull();
  mounted.render(<QueueDock items={three} {...props} />);
  expect(editor()).toBeNull();
});

test("多条展开后缩减为单条或空队列，再回到多条时恢复默认折叠", () => {
  const props = handlers();
  mounted = mount(<QueueDock items={three} {...props} />);
  click(mounted.container.querySelector("button[aria-expanded]")!);
  expect(mounted.container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("true");
  mounted.render(<QueueDock items={one} {...props} />);
  mounted.render(<QueueDock items={three} {...props} />);
  expect(mounted.container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");
  expect(rows()).toHaveLength(0);
  click(mounted.container.querySelector("button[aria-expanded]")!);
  mounted.render(<QueueDock items={[]} {...props} />);
  mounted.render(<QueueDock items={three} {...props} />);
  expect(mounted.container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");
  expect(rows()).toHaveLength(0);
});

test("输入法组合中取消编辑后再次进入编辑，Enter 与 Escape 仍正常工作", () => {
  const props = startEditing();
  dispatch(editor()!, new CompositionEvent("compositionstart", { bubbles: true }));
  click(byLabel(rows()[0], "取消编辑"));
  expect(editor()).toBeNull();
  click(byLabel(rows()[0], "编辑"));
  typeInto(editor()!, "重新编辑");
  expect(keyDown(editor()!, { key: "Escape" }).defaultPrevented).toBe(true);
  expect(editor()).toBeNull();
  click(byLabel(rows()[0], "编辑"));
  typeInto(editor()!, "二次保存");
  expect(keyDown(editor()!, { key: "Enter" }).defaultPrevented).toBe(true);
  expect(props.onEdit).toHaveBeenCalledExactlyOnceWith("a", "二次保存");
  expect(editor()).toBeNull();
});

test("键盘 Enter 保存与 Escape 取消退出编辑后焦点归还编辑按钮", () => {
  startEditing();
  keyDown(editor()!, { key: "Escape" });
  expect(document.activeElement).toBe(byLabel(rows()[0], "编辑"));
  click(byLabel(rows()[0], "编辑"));
  typeInto(editor()!, "保存后归还焦点");
  keyDown(editor()!, { key: "Enter" });
  expect(document.activeElement).toBe(byLabel(rows()[0], "编辑"));
});

test("展示状态标签、引导禁用态以及暂态项的重试与关闭按钮", () => {
  const onRetry = vi.fn();
  const onDismiss = vi.fn();
  const props = handlers();
  const items: QueuedMessage[] = [
    {
      id: "step-1",
      text: "待引导消息",
      queue: "next-step",
      statusLabel: "待生效引导",
      canEdit: true,
      canRemove: true,
      canSteer: false,
    },
    {
      id: "pending-1",
      text: "发送中消息",
      statusLabel: "发送中",
      canEdit: false,
      canRemove: false,
      canSteer: false,
    },
    {
      id: "uncertain-1",
      text: "结果未知消息",
      statusLabel: "结果未知",
      canEdit: false,
      canRemove: false,
      canSteer: false,
      onRetry,
    },
    {
      id: "rejected-1",
      text: "已拒绝消息",
      statusLabel: "未受理",
      canEdit: false,
      canRemove: false,
      canSteer: false,
      onDismiss,
    },
  ];
  mounted = mount(<QueueDock items={items} {...props} />);
  click(mounted.container.querySelector("button[aria-expanded]")!);
  const rendered = rows();
  expect(rendered).toHaveLength(4);

  expect(rendered[0].textContent).toContain("待生效引导");
  expect(byLabel<HTMLButtonElement>(rendered[0], "立即发送").disabled).toBe(true);
  expect(byLabel<HTMLButtonElement>(rendered[0], "编辑").disabled).toBe(false);

  expect(rendered[1].textContent).toContain("发送中");
  expect(rendered[1].querySelector('button[aria-label="编辑"]')).toBeNull();
  expect(rendered[1].querySelector('button[aria-label="移除"]')).toBeNull();
  expect(rendered[1].querySelector('button[aria-label="立即发送"]')).toBeNull();

  expect(rendered[2].textContent).toContain("结果未知");
  click(byLabel(rendered[2], "重试"));
  expect(onRetry).toHaveBeenCalledTimes(1);

  expect(rendered[3].textContent).toContain("未受理");
  click(byLabel(rendered[3], "关闭"));
  expect(onDismiss).toHaveBeenCalledTimes(1);
});
