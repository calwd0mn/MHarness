// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { act } from "react";
import { StateDot, type StateKind } from "./StateDot.tsx";
import { DisclosureRow } from "./DisclosureRow.tsx";
import { click, dispatch, keyDown, mount, type Mounted } from "../../testing/dom.ts";

let mounted: Mounted | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; vi.unstubAllGlobals(); });
const glyph = <svg data-testid="glyph" />;
const header = () => mounted!.container.querySelector("button")!;

test("StateDot 四类状态均有语义属性与辅助技术文本，可覆盖文案", () => {
  const expected: Record<StateKind, string> = { ongoing: "进行中", done: "已完成", warning: "需要注意", error: "失败" };
  for (const [state, label] of Object.entries(expected) as [StateKind, string][]) {
    mounted = mount(<StateDot state={state} />);
    const dot = mounted.container.querySelector(`[data-state="${state}"]`)!;
    expect(dot.textContent).toBe(label);
    expect(dot.querySelector('[aria-hidden="true"]')).not.toBeNull();
    mounted.unmount();
  }
  mounted = mount(<StateDot state="error" label="已超时" />);
  expect(mounted.container.textContent).toBe("已超时");
});

test("默认收起，点击展开后渲染面板，并以 aria 关联头部与区域", () => {
  mounted = mount(<DisclosureRow icon={glyph} label="示例工具" summary="query=隔离" state="ongoing"><p>详情</p></DisclosureRow>);
  const button = header();
  const region = mounted.container.querySelector('[role="region"]') as HTMLElement;
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(button.textContent).toContain("示例工具");
  expect(button.textContent).toContain("进行中");
  expect(button.textContent).toContain("query=隔离");
  expect(region.hidden).toBe(true);
  expect(region.textContent).toBe("");
  expect(button.getAttribute("aria-controls")).toBe(region.id);
  expect(region.getAttribute("aria-labelledby")).toBe(button.id);
  click(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(region.hidden).toBe(false);
  expect(region.textContent).toBe("详情");
});

test("Enter 与 Space 切换展开并阻止原生激活，重复按键与其他键不切换", () => {
  mounted = mount(<DisclosureRow icon={glyph} label="推理"><p>全文</p></DisclosureRow>);
  const button = header();
  expect(keyDown(button, { key: "Enter" }).defaultPrevented).toBe(true);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(keyDown(button, { key: " " }).defaultPrevented).toBe(true);
  expect(button.getAttribute("aria-expanded")).toBe("false");
  keyDown(button, { key: "Enter", repeat: true });
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(keyDown(button, { key: "a" }).defaultPrevented).toBe(false);
  expect(button.getAttribute("aria-expanded")).toBe("false");
  const up = new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true });
  expect(dispatch(button, up).defaultPrevented).toBe(true);
});

test("悬停或聚焦时左侧图标切换为展开箭头，离开后恢复", () => {
  mounted = mount(<DisclosureRow icon={glyph} label="命令"><p>结果</p></DisclosureRow>);
  const button = header();
  const icon = () => button.querySelector("[data-icon]")!;
  expect(icon().getAttribute("data-icon")).toBe("glyph");
  expect(icon().querySelector('[data-testid="glyph"]')).not.toBeNull();
  dispatch(button, new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
  expect(icon().getAttribute("data-icon")).toBe("chevron");
  dispatch(button, new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
  expect(icon().getAttribute("data-icon")).toBe("glyph");
  act(() => button.focus());
  expect(icon().getAttribute("data-icon")).toBe("chevron");
  act(() => button.blur());
  expect(icon().getAttribute("data-icon")).toBe("glyph");
});

test("无详情内容时渲染为不可展开的静态行", () => {
  mounted = mount(<DisclosureRow icon={glyph} label="/compact" state="done" />);
  expect(mounted.container.querySelector("button")).toBeNull();
  expect(mounted.container.querySelector('[role="region"]')).toBeNull();
  expect(mounted.container.querySelector('[data-icon="glyph"]')).not.toBeNull();
  expect(mounted.container.textContent).toContain("已完成");
});

test("受控模式只回报下一状态，不自行切换", () => {
  const onExpandedChange = vi.fn();
  mounted = mount(<DisclosureRow icon={glyph} label="工具" expanded={false} onExpandedChange={onExpandedChange}><p>x</p></DisclosureRow>);
  click(header());
  expect(onExpandedChange).toHaveBeenCalledWith(true);
  expect(header().getAttribute("aria-expanded")).toBe("false");
});

test("进行中显示扫光；偏好减少动态效果时移除扫光并随偏好变化更新", () => {
  mounted = mount(<DisclosureRow icon={glyph} label="工具" state="ongoing"><p>x</p></DisclosureRow>);
  expect(mounted.container.querySelector("[data-sweep]")).not.toBeNull();
  mounted.render(<DisclosureRow icon={glyph} label="工具" state="done"><p>x</p></DisclosureRow>);
  expect(mounted.container.querySelector("[data-sweep]")).toBeNull();
  mounted.unmount();

  const listeners = new Set<() => void>();
  const media = { matches: true, addEventListener: (_: string, fn: () => void) => listeners.add(fn), removeEventListener: (_: string, fn: () => void) => listeners.delete(fn) };
  vi.stubGlobal("matchMedia", (query: string) => { expect(query).toBe("(prefers-reduced-motion: reduce)"); return media; });
  mounted = mount(<DisclosureRow icon={glyph} label="工具" state="ongoing"><p>x</p></DisclosureRow>);
  expect(mounted.container.querySelector("[data-sweep]")).toBeNull();
  media.matches = false;
  act(() => { for (const fn of listeners) fn(); });
  expect(mounted.container.querySelector("[data-sweep]")).not.toBeNull();
});

test("空字符串或 false 的 summary 不渲染摘要节点，缺少 addEventListener 的 matchMedia 不报错", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  mounted = mount(<DisclosureRow icon={glyph} label="/compact" summary="" state="ongoing"><p>详情</p></DisclosureRow>);
  expect(mounted.container.querySelector("[data-sweep]")).toBeNull();
  // 仅包含 icon、label、StateDot 三个子元素，不含空 summary span
  expect(header().children).toHaveLength(3);
  mounted.render(<DisclosureRow icon={glyph} label="/compact" summary={false} state="done"><p>详情</p></DisclosureRow>);
  expect(header().children).toHaveLength(3);
});
