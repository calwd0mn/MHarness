// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

let sources = [];
let fetchCalls = [];

class MockEventSource {
  constructor(url) {
    this.url = url;
    this.closed = false;
    this.onmessage = null;
    this.onerror = null;
    sources.push(this);
  }
  emit(payload) {
    if (this.closed) return;
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
  close() {
    this.closed = true;
  }
}

function findSource(fragment) {
  return [...sources].reverse().find((item) => item.url.includes(fragment) && !item.closed);
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  sources = [];
  fetchCalls = [];
  localStorage.clear();
  vi.stubGlobal("EventSource", MockEventSource);
  vi.stubGlobal("fetch", async (url, init) => {
    const target = String(url);
    fetchCalls.push({ url: target, method: init?.method ?? "GET", body: init?.body });
    if (target.endsWith("/api/sessions")) {
      return new Response(
        JSON.stringify({
          revision: 1,
          sessions: [
            { sessionId: "parent-1", createdAt: 1000, updatedAt: 2000, blank: false, running: true },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (target.includes("/approvals/") && target.endsWith("/decision")) {
      const parsed = JSON.parse(String(init?.body ?? "{}"));
      const id = target.split("/approvals/")[1]?.split("/")[0] ?? "ap";
      return new Response(
        JSON.stringify({ id, outcome: parsed.outcome }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

test("DSH 风格委托卡、顶栏目录、单连接只读钻取面板、恢复提示隔离与跨会话 ApprovalDock", async () => {
  localStorage.setItem("mharness.sessions.current", JSON.stringify({ sessionId: "parent-1" }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(<App />);
  });
  await flush();

  const dirSource = findSource("/api/session-directory/events");
  expect(dirSource).toBeTruthy();
  await act(async () => {
    dirSource.emit({ type: "api-session/ready" });
  });
  await flush();

  const parentFollow = findSource("/api/sessions/parent-1/follow");
  expect(parentFollow).toBeTruthy();

  await act(async () => {
    parentFollow.emit({
      type: "snapshot",
      sessionId: "parent-1",
      inheritedEventCount: 0,
      cursor: 4,
      records: [
        { type: "event", event: { type: "turn/start", seq: 0, time: 1000, data: { turn: 1 } } },
        { type: "event", event: { type: "step/start", seq: 1, time: 1001, data: { turn: 1, step: 1 } } },
        {
          type: "event",
          event: {
            type: "tool/call",
            seq: 2,
            time: 1002,
            data: {
              turn: 1,
              step: 1,
              callId: "call-del-1",
              name: "delegate_task",
              arguments: JSON.stringify({ profile: "explore", title: "检索协议层", prompt: "查看 follow.ts" }),
            },
          },
        },
        {
          type: "event",
          event: {
            type: "tool/operation",
            seq: 3,
            time: 1003,
            data: {
              turn: 1,
              step: 1,
              callId: "call-del-1",
              operationId: "op-del-1",
              toolName: "delegate_task",
              toolVersion: "1.0.0",
              validatedArgs: { profile: "explore", title: "检索协议层", prompt: "查看 follow.ts" },
            },
          },
        },
        {
          type: "event",
          event: {
            type: "tool/call",
            seq: 4,
            time: 1004,
            data: {
              turn: 1,
              step: 1,
              callId: "call-del-2",
              name: "delegate_task",
              arguments: JSON.stringify({ profile: "general", title: "修改配置文件", prompt: "更新 config" }),
            },
          },
        },
      ],
      assistantStream: { revision: 0 },
      subagents: [
        {
          subagentSessionId: "sub-1",
          parentCallId: "call-del-1",
          profile: "explore",
          title: "检索协议层",
          status: "completed",
          stepsUsed: 2,
          createdAt: 1005,
          updatedAt: 1020,
        },
        {
          subagentSessionId: "sub-2",
          parentCallId: "call-del-2",
          profile: "general",
          title: "修改配置文件",
          status: "waiting-approval",
          stepsUsed: 1,
          createdAt: 1006,
          updatedAt: 1025,
        },
      ],
      subagentApprovals: [
        {
          subagentSessionId: "sub-2",
          parentCallId: "call-del-2",
          profile: "general",
          title: "修改配置文件",
          id: "sub-ap-1",
          operationId: "sub-op-1",
          toolName: "write_file",
          toolVersion: "1.0.0",
          validatedArgs: { target: "config.json" },
          reason: "写入配置文件需确认",
        },
      ],
    });
  });
  await flush();

  // 1. 父消息流渲染紧凑委托披露卡（角色标签、任务 title、步数）
  expect(container.textContent).toContain("检索协议层");
  expect(container.textContent).toContain("2 步");
  expect(container.textContent).toContain("修改配置文件");

  // 2. 父顶栏子 Agent 目录入口
  const catalogBtn = container.querySelector('button[aria-label*="子 Agent"]');
  expect(catalogBtn).toBeTruthy();
  await act(async () => {
    catalogBtn.click();
  });
  await flush();
  const catalogItems = container.querySelectorAll('[data-subagent-catalog-item]');
  expect(catalogItems.length).toBe(2);

  // 3. 点击第一个目录项打开右侧只读面板
  await act(async () => {
    catalogItems[0].click();
  });
  await flush();

  const sub1Source = findSource("/api/sessions/sub-1/follow");
  expect(sub1Source).toBeTruthy();
  expect(sub1Source.closed).toBe(false);

  await act(async () => {
    sub1Source.emit({
      type: "snapshot",
      sessionId: "sub-1",
      inheritedEventCount: 0,
      cursor: 0,
      records: [
        {
          type: "event",
          event: {
            type: "assistant/message",
            seq: 0,
            time: 1015,
            surfaceOp: "append",
            data: {
              turn: 1,
              step: 1,
              finishReason: { kind: "stop" },
              stream: [],
              includeInModelContext: true,
              message: {
                id: "sub-a-1",
                role: "assistant",
                source: { provider: "mock", model: "m" },
                content: [{ type: "text", text: "子会话只读分析结论" }],
              },
            },
          },
        },
      ],
      assistantStream: { revision: 0 },
    });
  });
  await flush();

  const drawer = container.querySelector('[data-subagent-drawer]');
  expect(drawer).toBeTruthy();
  expect(drawer.textContent).toContain("子会话只读分析结论");
  expect(drawer.querySelector("textarea")).toBeNull();
  expect(drawer.querySelector('[role="status"]')?.textContent).toContain("只读");
  expect(drawer.textContent).not.toContain("发送第一条消息");

  // 4. 切换查看第二个子 Agent，立即关闭 sub-1 的 EventSource（始终最多 1 条子连接）
  const openSub2CardBtn = container.querySelector('[data-open-subagent="sub-2"]');
  expect(openSub2CardBtn).toBeTruthy();
  await act(async () => {
    openSub2CardBtn.click();
  });
  await flush();

  expect(sub1Source.closed).toBe(true);
  const sub2Source = findSource("/api/sessions/sub-2/follow");
  expect(sub2Source).toBeTruthy();
  expect(sub2Source.closed).toBe(false);
  const activeSubSources = sources.filter(
    (s) => (s.url.includes("/sub-1/") || s.url.includes("/sub-2/")) && !s.closed,
  );
  expect(activeSubSources.length).toBe(1);

  // 5. 关闭右侧面板，释放 sub-2 的 EventSource，且 localStorage 恢复提示仍为 parent-1
  const closeDrawerBtn = drawer.querySelector('button[aria-label="关闭子 Agent 面板"]');
  expect(closeDrawerBtn).toBeTruthy();
  await act(async () => {
    closeDrawerBtn.click();
  });
  await flush();

  expect(sub2Source.closed).toBe(true);
  expect(container.querySelector('[data-subagent-drawer]')).toBeNull();
  expect(JSON.parse(localStorage.getItem("mharness.sessions.current") ?? "{}")).toEqual({
    sessionId: "parent-1",
  });

  // 6. ApprovalDock 展示子会话待审批并标注来源，点击「单次允许」发往子会话端点
  const dock = container.querySelector(".approval-dock");
  expect(dock).toBeTruthy();
  expect(dock.textContent).toContain("write_file");
  expect(dock.textContent).toContain("修改配置文件");
  const allowBtn = Array.from(dock.querySelectorAll("button")).find((b) => b.textContent?.includes("单次允许"));
  expect(allowBtn).toBeTruthy();
  await act(async () => {
    allowBtn.click();
  });
  await flush();

  const decisionCall = fetchCalls.find((c) => c.url.includes("/approvals/sub-ap-1/decision"));
  expect(decisionCall).toBeTruthy();
  expect(decisionCall.url).toContain("/api/sessions/sub-2/approvals/sub-ap-1/decision");

  await act(async () => {
    root.unmount();
  });
});

test("回归：无 subagentSessionId 的失败 delegate_task 展示错误摘要，且 SubagentCatalogAction 按 Escape 关闭并归还焦点", async () => {
  localStorage.setItem("mharness.sessions.current", JSON.stringify({ sessionId: "parent-1" }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(<App />);
  });
  await flush();

  const dirSource = findSource("/api/session-directory/events");
  expect(dirSource).toBeTruthy();
  await act(async () => {
    dirSource.emit({ type: "api-session/ready" });
  });
  await flush();

  const parentFollow = findSource("/api/sessions/parent-1/follow");
  expect(parentFollow).toBeTruthy();

  await act(async () => {
    parentFollow.emit({
      type: "snapshot",
      sessionId: "parent-1",
      inheritedEventCount: 0,
      cursor: 3,
      records: [
        { type: "event", event: { type: "turn/start", seq: 0, time: 1000, data: { turn: 1 } } },
        { type: "event", event: { type: "step/start", seq: 1, time: 1001, data: { turn: 1, step: 1 } } },
        {
          type: "event",
          event: {
            type: "tool/call",
            seq: 2,
            time: 1002,
            data: {
              turn: 1,
              step: 1,
              callId: "call-pre-fail",
              name: "delegate_task",
              arguments: JSON.stringify({ profile: "explore", title: "越深委托失败", prompt: "测试深度限制" }),
            },
          },
        },
        {
          type: "event",
          event: {
            type: "tool/result",
            seq: 3,
            time: 1003,
            surfaceOp: "append",
            sourceEventSeqs: [2],
            data: {
              turn: 1,
              step: 1,
              error: { name: "SubagentDepthError", code: "DEPTH_EXCEEDED" },
              message: {
                id: "m-fail",
                role: "user",
                source: { kind: "tool", callId: "call-pre-fail" },
                content: [
                  {
                    type: "tool-result",
                    toolCallId: "call-pre-fail",
                    isError: true,
                    content: [{ type: "text", text: "子 Agent 嵌套深度超过上限。" }],
                  },
                ],
              },
            },
          },
        },
      ],
      assistantStream: { revision: 0 },
      subagents: [
        {
          subagentSessionId: "sub-ok",
          parentCallId: "call-other",
          profile: "explore",
          title: "健康子任务",
          status: "completed",
          stepsUsed: 1,
          createdAt: 900,
          updatedAt: 950,
        },
      ],
    });
  });
  await flush();

  // 1. 无 subagentSessionId 的失败 delegate_task 必须展示可读错误摘要，且不出现空失败卡
  const delegateCard = container.querySelector(".delegate-card");
  expect(delegateCard).toBeTruthy();
  expect(delegateCard.textContent).toContain("越深委托失败");
  expect(delegateCard.textContent).toContain("子 Agent 嵌套深度超过上限。");

  // 2. SubagentCatalogAction 打开后按 Escape 关闭并将焦点归还触发按钮
  const catalogBtn = container.querySelector('button[aria-label*="子 Agent"]');
  expect(catalogBtn).toBeTruthy();
  await act(async () => {
    catalogBtn.click();
  });
  await flush();
  const menuItem = container.querySelector("[data-subagent-catalog-item]");
  expect(menuItem).toBeTruthy();
  menuItem.focus();
  expect(document.activeElement).toBe(menuItem);

  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await flush();

  expect(container.querySelector("[data-subagent-catalog-item]")).toBeNull();
  expect(document.activeElement).toBe(catalogBtn);

  await act(async () => {
    root.unmount();
  });
});
