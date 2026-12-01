// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Composer } from "./ConversationView.tsx";

let root: Root;
let container: HTMLDivElement;

function renderComposer(overrides: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const props: React.ComponentProps<typeof Composer> = {
    text: "",
    setText: vi.fn(),
    selected: "s1",
    submission: undefined,
    send: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    creating: false,
    isTurnRunning: false,
    ...overrides,
  };
  act(() => {
    root.render(<Composer {...props} />);
  });
  return props;
}

function dispatchKeyDown(target: HTMLElement, init: KeyboardEventInit & { keyCode?: number }) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { value: init.keyCode });
  }
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.useRealTimers();
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe("Composer", () => {
  test("空闲态显示纯图标发送按钮，空白草稿禁用，Shift+Enter 换行而 Enter 提交", () => {
    const emptyProps = renderComposer({ text: "   " });
    const sendButton = container.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendButton).not.toBeNull();
    expect(sendButton?.disabled).toBe(true);
    expect(sendButton?.textContent?.trim()).toBe("");
    expect(sendButton?.querySelector("svg path")?.getAttribute("d")).toBe("M3.5 8h9M8.5 4l4 4-4 4");

    const props = renderComposer({ text: "你好" });
    const activeButton = container.querySelector('button[aria-label="发送"]') as HTMLButtonElement;
    expect(activeButton.disabled).toBe(false);

    const textarea = container.querySelector("textarea")!;
    const shiftEnter = dispatchKeyDown(textarea, { key: "Enter", shiftKey: true });
    expect(shiftEnter.defaultPrevented).toBe(false);
    expect(props.send).not.toHaveBeenCalled();

    const plainEnter = dispatchKeyDown(textarea, { key: "Enter" });
    expect(plainEnter.defaultPrevented).toBe(true);
    expect(props.send).toHaveBeenCalledTimes(1);
    expect(emptyProps.send).not.toHaveBeenCalled();
  });

  test("IME 组合保护（isComposing/compositionstart/10ms 尾随窗口/keyCode 229/repeat）及切换会话 reset", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-29T00:00:00.000Z"));
    const props = renderComposer({ text: "你好", selected: "s1" });
    const textarea = container.querySelector("textarea")!;

    // 1. 独立 isComposing: true 不阻止默认行为不提交
    const composingEnter = dispatchKeyDown(textarea, { key: "Enter", isComposing: true });
    expect(composingEnter.defaultPrevented).toBe(false);
    expect(props.send).not.toHaveBeenCalled();

    // 2. keyCode: 229 不阻止默认行为不提交
    const keyCode229 = dispatchKeyDown(textarea, { key: "Enter", keyCode: 229 });
    expect(keyCode229.defaultPrevented).toBe(false);
    expect(props.send).not.toHaveBeenCalled();

    // 3. repeat: true 不提交
    dispatchKeyDown(textarea, { key: "Enter", repeat: true });
    expect(props.send).not.toHaveBeenCalled();

    // 4. compositionstart 期间不提交；compositionend 后 10ms 内尾随窗口不提交；超过 10ms 后正常提交
    act(() => {
      textarea.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    });
    const duringComp = dispatchKeyDown(textarea, { key: "Enter" });
    expect(duringComp.defaultPrevented).toBe(false);
    expect(props.send).not.toHaveBeenCalled();

    act(() => {
      textarea.dispatchEvent(new Event("compositionend", { bubbles: true }));
    });
    vi.advanceTimersByTime(5);
    dispatchKeyDown(textarea, { key: "Enter" });
    expect(props.send).not.toHaveBeenCalled();

    vi.advanceTimersByTime(10);
    dispatchKeyDown(textarea, { key: "Enter" });
    expect(props.send).toHaveBeenCalledTimes(1);

    // 5. 组合中切换 selected 后 ime.reset() 生效，新会话正常 Enter 提交
    act(() => {
      textarea.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    });
    const nextProps = renderComposer({ text: "新会话消息", selected: "s2" });
    dispatchKeyDown(textarea, { key: "Enter" });
    expect(nextProps.send).toHaveBeenCalledTimes(1);
  });

  test("运行态主按钮切换为取消任务，按 Enter 不提交不清空草稿，点击调用 cancel", () => {
    const props = renderComposer({ text: "下一条草稿", isTurnRunning: true });
    const cancelButton = container.querySelector('button[aria-label="取消任务"]') as HTMLButtonElement | null;
    expect(cancelButton).not.toBeNull();
    expect(cancelButton?.disabled).toBe(false);
    expect(container.querySelector('button[aria-label="发送"]')).toBeNull();

    const textarea = container.querySelector("textarea")!;
    const enterEvent = dispatchKeyDown(textarea, { key: "Enter" });
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(props.send).not.toHaveBeenCalled();
    expect(props.setText).not.toHaveBeenCalled();

    act(() => {
      cancelButton!.click();
    });
    expect(props.cancel).toHaveBeenCalledTimes(1);

    // 运行态下程序化 form submit 拦截普通消息，但仍放行 /compact 以兼容既有压缩拒绝路径
    const form = container.querySelector("form")!;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(props.send).not.toHaveBeenCalled();

    const compactProps = renderComposer({ text: "/compact", isTurnRunning: true });
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(compactProps.send).toHaveBeenCalledTimes(1);
  });

  test("预留队列开关未提供 onQueue 时退回取消态，不穿透触发 send", () => {
    const props = renderComposer({
      text: "草稿",
      isTurnRunning: true,
      canQueueWhenRunning: true,
    });
    expect(container.querySelector('button[aria-label="取消任务"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="发送"]')).toBeNull();
    dispatchKeyDown(container.querySelector("textarea")!, { key: "Enter" });
    act(() => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(props.send).not.toHaveBeenCalled();
  });

  test("预留队列开关启用时，运行态保持发送按钮并经 Enter 或点击调用 onQueue", () => {
    const onQueue = vi.fn();
    const props = renderComposer({
      text: "排队消息",
      isTurnRunning: true,
      canQueueWhenRunning: true,
      onQueue,
    });
    const sendButton = container.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendButton).not.toBeNull();
    expect(sendButton?.disabled).toBe(false);

    const textarea = container.querySelector("textarea")!;
    dispatchKeyDown(textarea, { key: "Enter" });
    expect(onQueue).toHaveBeenCalledWith("排队消息");
    expect(props.send).not.toHaveBeenCalled();
    expect(props.cancel).not.toHaveBeenCalled();

    act(() => {
      sendButton!.click();
    });
    expect(onQueue).toHaveBeenCalledTimes(2);
    expect(onQueue).toHaveBeenLastCalledWith("排队消息");
    expect(props.send).not.toHaveBeenCalled();
    expect(props.cancel).not.toHaveBeenCalled();
  });

  test("草稿变化时 textarea 自动增高并在 180px 封顶，且样式禁用拖拽手柄", () => {
    renderComposer({ text: "" });
    const textarea = container.querySelector("textarea")!;

    let currentScrollHeight = 96;
    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      get: () => currentScrollHeight,
    });

    renderComposer({ text: "两行\n文本" });
    expect(textarea.style.height).toBe("96px");

    currentScrollHeight = 320;
    renderComposer({ text: "很多行\n".repeat(20) });
    expect(textarea.style.height).toBe("180px");

    currentScrollHeight = 36;
    renderComposer({ text: "" });
    expect(textarea.style.height).toBe("36px");

    const css = readFileSync(resolve(process.cwd(), "src/features/conversation/ConversationView.module.css"), "utf8");
    const textareaBlock = css.match(/\.composer\s+textarea\s*\{[^}]*\}/)?.[0] ?? "";
    expect(textareaBlock).toContain("resize: none");
  });

  test("欢迎态（selected 为 null）可直接编辑与提交，focusToken 递增时自动聚焦输入框", () => {
    const props = renderComposer({ selected: null, text: "首条欢迎消息", focusToken: 0 });
    const textarea = container.querySelector("textarea")!;
    const sendButton = container.querySelector('button[aria-label="发送"]') as HTMLButtonElement;
    expect(textarea.disabled).toBe(false);
    expect(sendButton.disabled).toBe(false);

    dispatchKeyDown(textarea, { key: "Enter" });
    expect(props.send).toHaveBeenCalledTimes(1);

    textarea.blur();
    expect(document.activeElement).not.toBe(textarea);
    renderComposer({ selected: null, text: "", focusToken: 1 });
    expect(document.activeElement).toBe(textarea);
  });

  test("运行态允许入队时：空草稿显示停止且空 Enter 不停止，非空草稿切换发送，/compact 走 send，清空回停止", () => {
    const onQueue = vi.fn();
    const emptyProps = renderComposer({
      text: "   ",
      isTurnRunning: true,
      canQueueWhenRunning: true,
      onQueue,
    });
    const stopBtn = container.querySelector('button[aria-label="取消任务"]') as HTMLButtonElement | null;
    expect(stopBtn).not.toBeNull();
    expect(container.querySelector('button[aria-label="发送"]')).toBeNull();

    // 空草稿按 Enter 不触发取消也不触发发送
    dispatchKeyDown(container.querySelector("textarea")!, { key: "Enter" });
    expect(emptyProps.cancel).not.toHaveBeenCalled();
    expect(emptyProps.send).not.toHaveBeenCalled();
    expect(onQueue).not.toHaveBeenCalled();

    // 点击停止按钮调用 cancel
    act(() => {
      stopBtn!.click();
    });
    expect(emptyProps.cancel).toHaveBeenCalledTimes(1);

    // 输入非空草稿后切换为发送按钮，且即使有上一条发送中提交也允许继续入队
    const draftProps = renderComposer({
      text: "运行中追加",
      isTurnRunning: true,
      canQueueWhenRunning: true,
      onQueue,
      submission: { requestId: "r-1", text: "上一条", status: "sending" },
    });
    const sendBtn = container.querySelector('button[aria-label="发送"]') as HTMLButtonElement | null;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn?.disabled).toBe(false);
    dispatchKeyDown(container.querySelector("textarea")!, { key: "Enter" });
    expect(onQueue).toHaveBeenCalledWith("运行中追加");
    expect(draftProps.send).not.toHaveBeenCalled();

    // /compact 始终走原有 send 命令路径而不入队
    const compactProps = renderComposer({
      text: "/compact",
      isTurnRunning: true,
      canQueueWhenRunning: true,
      onQueue,
    });
    dispatchKeyDown(container.querySelector("textarea")!, { key: "Enter" });
    expect(compactProps.send).toHaveBeenCalledTimes(1);
    expect(onQueue).toHaveBeenCalledTimes(1);

    // 清空草稿后切回停止按钮
    renderComposer({
      text: "",
      isTurnRunning: true,
      canQueueWhenRunning: true,
      onQueue,
    });
    expect(container.querySelector('button[aria-label="取消任务"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="发送"]')).toBeNull();
  });
});
