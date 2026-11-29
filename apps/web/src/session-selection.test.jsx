// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { App } from "./App.tsx";

const key = "mharness.sessions.current";
const titlesKey = "mharness.sessions.titles";
const legacy = "mharness.session-directory.v1";
const row = (sessionId, blank = false) => ({ sessionId, createdAt: 1, updatedAt: 1, running: false, blank });

test("新键提示经目录确认后恢复，选择在 follow 建立前保存并可通过新建会话切回欢迎态", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; localStorage.clear(); localStorage.setItem(key, JSON.stringify({ sessionId: "a" }));
  const sources = []; const observed = []; let resolveGet;
  class Source { constructor(url) { this.url = url; sources.push(this); if (url.endsWith("/follow")) observed.push(localStorage.getItem(key)); } close() { this.closed = true; } frame(value) { this.onmessage?.({ data: JSON.stringify(value) }); } }
  vi.stubGlobal("EventSource", Source); vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => { resolveGet = resolve; })));
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<App />)); await act(async () => sources[0].frame({ type: "api-session/ready" })); expect(sources).toHaveLength(1);
    await act(async () => resolveGet({ ok: true, json: async () => ({ revision: 0, sessions: [row("a"), row("b")] }) }));
    expect(sources[1].url).toBe("/api/sessions/a/follow"); expect(observed[0]).toBe('{"sessionId":"a"}');
    await act(async () => container.querySelector('nav button[data-session-id="b"]').click());
    expect(observed.at(-1)).toBe('{"sessionId":"b"}');
    await act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent.includes("新建会话")).click());
    expect(localStorage.getItem(key)).toBe("{}"); expect(sources.at(-1).closed).toBe(true); expect(sources[0].closed).not.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); }
});

function harness(initial = {}) {
  localStorage.clear(); for (const [k, value] of Object.entries(initial)) localStorage.setItem(k, JSON.stringify(value));
  const sources = []; const reads = []; let postResolve; const messageCalls = [];
  class Source { constructor(url) { this.url = url; try { this.selectionAtOpen = localStorage.getItem(key); } catch { this.selectionAtOpen = null; } sources.push(this); } close() { this.closed = true; } frame(value) { this.onmessage?.({ data: JSON.stringify(value) }); } }
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("fetch", vi.fn((url, options) => {
    if (options?.method === "POST" && String(url).endsWith("/sessions")) return new Promise((resolve) => { postResolve = resolve; });
    if (options?.method === "POST" && String(url).endsWith("/messages")) {
      messageCalls.push({ url: String(url), body: JSON.parse(options.body) });
      return Promise.resolve({ ok: true, json: async () => ({ accepted: true }) });
    }
    return new Promise((resolve) => reads.push(resolve));
  }));
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  return { sources, reads, messageCalls, container, root, post: (value) => postResolve(value),
    async mount() { await act(async () => root.render(<App />)); },
    async ready(index = 0) { await act(async () => sources[index].frame({ type: "api-session/ready" })); },
    async snapshot(index, sessions) { await act(async () => reads[index]({ ok: true, json: async () => ({ revision: 0, sessions }) })); },
    async click(text) {
      await act(async () => {
        const target = text.startsWith("id:")
          ? container.querySelector(`nav button[data-session-id="${text.slice(3)}"]`)
          : [...container.querySelectorAll("button")].find((button) => button.textContent.includes(text));
        target.click();
      });
    },
    async enter(value) {
      const textarea = container.querySelector("textarea");
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(textarea, value);
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
    async submit() {
      await act(async () => {
        container.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
    },
    async dispose() { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); },
  };
}

test("读取失败后旧提示仍在，重试成功才迁移并打开 follow", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness({ [legacy]: { selected: "a" } });
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request(_name, action) { return Promise.resolve(action()); } } });
  try {
    await h.mount(); await h.ready(); await act(async () => h.reads[0]({ ok: false }));
    expect(localStorage.getItem(key)).toBeNull(); expect(localStorage.getItem(legacy)).not.toBeNull(); expect(h.sources).toHaveLength(1);
    await h.click("重试目录"); await h.ready(1); await h.snapshot(1, [row("a")]);
    expect(h.sources[2].selectionAtOpen).toBe('{"sessionId":"a"}'); expect(localStorage.getItem(legacy)).toBeNull();
  } finally { if (previous) Object.defineProperty(navigator, "locks", previous); else delete navigator.locks; await h.dispose(); }
});

test("启动旧提示失效时不覆盖另一窗口的新选择", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness({ [legacy]: { selected: "a" } });
  try { await h.mount(); await h.ready(); localStorage.setItem(key, '{"sessionId":"b"}'); await h.snapshot(0, [row("b")]);
    expect(localStorage.getItem(key)).toBe('{"sessionId":"b"}'); expect(h.sources).toHaveLength(1); expect(h.container.querySelector('[aria-current="page"]')).toBeNull();
  } finally { await h.dispose(); }
});

test("欢迎态首条消息创建先于启动快照时写入新选择，旧提示不得迁移覆盖", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness({ [legacy]: { selected: "a" } });
  try {
    await h.mount(); await h.ready();
    await h.enter("启动前首句"); await h.submit();
    await act(async () => h.post({ ok: true, json: async () => ({ sessionId: "b" }) }));
    expect(h.sources[1].selectionAtOpen).toBe('{"sessionId":"b"}');
    await h.snapshot(0, [row("a")]);
    expect(h.container.querySelector("header").textContent).toContain("启动前首句");
    expect(localStorage.getItem(key)).toBe('{"sessionId":"b"}');
    expect(h.messageCalls).toHaveLength(1);
    expect(h.messageCalls[0].url).toBe("/api/sessions/b/messages");
  } finally { await h.dispose(); }
});

test("欢迎态创建在途切走至其他历史会话，中止自动发 /messages 且保留欢迎草稿", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness({ [key]: { sessionId: "a" } });
  try {
    await h.mount(); await h.ready(); await h.snapshot(0, [row("a"), row("c")]);
    await h.click("新建会话");
    await h.enter("保留的欢迎草稿"); await h.submit();
    await h.click("id:a");
    await act(async () => h.post({ ok: true, json: async () => ({ sessionId: "b" }) }));
    expect(h.container.querySelector('[aria-current="page"]').getAttribute("data-session-id")).toBe("a");
    expect(h.messageCalls).toHaveLength(0);
    await h.click("新建会话");
    expect(h.container.querySelector("textarea").value).toBe("保留的欢迎草稿");
  } finally { await h.dispose(); }
});

test("已确认选择在重连快照中缺失时写空并关闭 follow，follow 错误可重试", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness({ [key]: { sessionId: "a" } });
  try { await h.mount(); await h.ready(); await h.snapshot(0, [row("a")]);
    await act(async () => h.sources[1].frame({ type: "error", error: { code: "follow_sync_failed", message: "失败", details: {} } }));
    expect(localStorage.getItem(key)).toBe('{"sessionId":"a"}'); await h.click("重新同步"); expect(h.sources[2].url).toBe("/api/sessions/a/follow");
    localStorage.setItem(key, '{"sessionId":"b"}');
    vi.useFakeTimers(); await act(async () => { h.sources[0].onerror(); await vi.advanceTimersByTimeAsync(250); }); vi.useRealTimers();
    const nextDir = h.sources.findLast((s) => s.url === "/api/session-directory/events");
    await act(async () => nextDir.frame({ type: "api-session/ready" }));
    await h.snapshot(1, []);
    expect(localStorage.getItem(key)).toBe("{}"); expect(h.sources[2].closed).toBe(true);
  } finally { await h.dispose(); }
});

test("没有提示时显示非空目录但不打开 follow；清空后刷新不复活旧键", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness({ [key]: {}, [legacy]: { selected: "a" } });
  try { await h.mount(); await h.ready(); await h.snapshot(0, [row("a"), row("empty", true)]);
    expect(h.sources).toHaveLength(1);
    expect(h.container.querySelector('nav button[data-session-id="a"]')).not.toBeNull();
    expect(h.container.querySelector('nav button[data-session-id="empty"]')).toBeNull();
    await h.click("id:a"); await h.click("新建会话"); expect(localStorage.getItem(key)).toBe("{}");
    await act(async () => h.root.unmount()); const root = createRoot(h.container); await act(async () => root.render(<App />)); await act(async () => h.sources.at(-1).frame({ type: "api-session/ready" })); await h.snapshot(1, [row("a")]);
    expect(h.sources.at(-1).url).toBe("/api/session-directory/events"); await act(async () => root.unmount());
  } finally { h.container.remove(); vi.unstubAllGlobals(); }
});

test("存储拒绝访问时仍能选择和切回欢迎态", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness();
  const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
  try { await h.mount(); await h.ready(); await h.snapshot(0, [row("a")]); await h.click("id:a");
    expect(h.container.querySelector('[aria-current="page"]').getAttribute("data-session-id")).toBe("a");
    await h.click("新建会话"); expect(h.container.querySelector('[aria-current="page"]')).toBeNull();
  } finally { get.mockRestore(); set.mockRestore(); await h.dispose(); }
});

test("两个窗口保持各自选择，普通更新不回写当前选择键，标题缓存正常写入", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; localStorage.clear(); const sources = [];
  class Source { constructor(url) { this.url = url; sources.push(this); } close() { this.closed = true; } frame(value) { this.onmessage?.({ data: JSON.stringify(value) }); } }
  vi.stubGlobal("EventSource", Source); vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ revision: 0, sessions: [row("a"), row("b")] }) })));
  const containers = [document.createElement("div"), document.createElement("div")]; containers.forEach((node) => document.body.append(node));
  const roots = containers.map((node) => createRoot(node));
  try {
    await act(async () => roots.forEach((root) => root.render(<App />)));
    await act(async () => { sources[0].frame({ type: "api-session/ready" }); sources[1].frame({ type: "api-session/ready" }); });
    expect(sources.map(({ url }) => url)).toEqual([
      "/api/session-directory/events",
      "/api/session-directory/events",
    ]);
    expect(localStorage.getItem(key)).toBeNull();
    await act(async () => containers[0].querySelectorAll("nav button")[0].click());
    await act(async () => containers[1].querySelectorAll("nav button")[1].click());
    expect(localStorage.getItem(key)).toBe('{"sessionId":"b"}');
    const firstFollow = sources.find((source) => source.url === "/api/sessions/a/follow");
    const write = vi.spyOn(Storage.prototype, "setItem");
    try {
      await act(async () => {
        sources[0].frame({ type: "api-session/status", revision: 1, sessionId: "a", running: true });
        firstFollow.frame({ type: "snapshot", sessionId: "a", inheritedEventCount: 0, cursor: -1, records: [], assistantStream: { revision: 0 } });
        firstFollow.frame({
          type: "event",
          event: {
            type: "user/message", seq: 0, time: 2, surfaceOp: "append",
            data: {
              id: "message", role: "user", source: { kind: "user" }, turn: 1, requestId: "request",
              content: [{ type: "text", text: "会话 A 收到的消息" }],
            },
          },
        });
      });
      expect(containers[0].textContent).toContain("会话 A 收到的消息");
      expect(write.mock.calls.filter(([storageKey]) => storageKey === key)).toEqual([]);
      expect(JSON.parse(localStorage.getItem(titlesKey)).a.title).toBe("会话 A 收到的消息");
    } finally {
      write.mockRestore();
    }
    expect(containers[0].querySelector('[aria-current="page"]').getAttribute("data-session-id")).toBe("a");
    expect(containers[1].querySelector('[aria-current="page"]').getAttribute("data-session-id")).toBe("b");
    expect(localStorage.getItem(key)).toBe('{"sessionId":"b"}');
    await act(async () => roots[0].unmount()); const replacement = createRoot(containers[0]); await act(async () => replacement.render(<App />));
    const latestDirectory = sources.findLast((source) => source.url === "/api/session-directory/events"); await act(async () => latestDirectory.frame({ type: "api-session/ready" }));
    expect(containers[0].querySelector('[aria-current="page"]').getAttribute("data-session-id")).toBe("b"); await act(async () => replacement.unmount());
  } finally { await act(async () => roots[1].unmount()); containers.forEach((node) => node.remove()); vi.unstubAllGlobals(); }
});

test("异步锁写入完成后才打开 follow，等待期间切回欢迎态不会迟到打开", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness(); const queue = [];
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request(name, callback) { return new Promise((resolve, reject) => queue.push({ name, run: () => { try { resolve(callback()); } catch (error) { reject(error); } } })); } } });
  try {
    await h.mount(); await h.ready(); await h.snapshot(0, [row("a"), row("b")]); await h.click("id:a");
    expect(queue).toHaveLength(1); expect(h.sources).toHaveLength(1);
    await act(async () => queue.shift().run()); expect(h.sources[1].url).toBe("/api/sessions/a/follow"); expect(h.sources[1].selectionAtOpen).toBe('{"sessionId":"a"}');
    await h.click("id:b"); expect(h.sources).toHaveLength(2); expect(h.sources[1].closed).toBe(true); expect(h.container.querySelector("header").textContent).toContain("正在同步");
    await h.click("新建会话");
    expect(h.container.querySelector("header").textContent).toContain("正在清除恢复提示");
    await h.enter("失败测试"); await h.submit();
    await act(async () => h.post({ ok: false, status: 500 }));
    expect(h.container.textContent).toContain("创建会话失败");
    await act(async () => queue.shift().run());
    expect(h.container.querySelector("header").textContent).toContain("正在清除恢复提示");
    await act(async () => queue.shift().run());
    expect(h.container.querySelector("header").textContent).not.toContain("正在清除恢复提示");
    expect(h.container.textContent).toContain("创建会话失败");
    expect(h.sources.some((source) => source.url === "/api/sessions/b/follow")).toBe(false); expect(localStorage.getItem(key)).toBe("{}");
  } finally { if (previous) Object.defineProperty(navigator, "locks", previous); else delete navigator.locks; await h.dispose(); }
});

test("等待写入时选中项在重连快照中缺失，旧 follow 不会迟到打开", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness(); const queue = [];
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request(_name, callback) { return new Promise((resolve) => queue.push(() => resolve(callback()))); } } });
  try {
    await h.mount(); await h.ready(); await h.snapshot(0, [row("a")]); await h.click("id:a");
    vi.useFakeTimers(); await act(async () => { h.sources[0].onerror(); await vi.advanceTimersByTimeAsync(250); }); vi.useRealTimers();
    const nextDir = h.sources.findLast((s) => s.url === "/api/session-directory/events");
    await act(async () => nextDir.frame({ type: "api-session/ready" }));
    await h.snapshot(1, []);
    await act(async () => queue.shift()()); await act(async () => queue.shift()());
    expect(h.sources.some((source) => source.url.endsWith("/follow"))).toBe(false); expect(localStorage.getItem(key)).toBe("{}");
  } finally { if (previous) Object.defineProperty(navigator, "locks", previous); else delete navigator.locks; await h.dispose(); }
});

test("锁请求失败仍打开内存中选中的会话", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness(); const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request() { return Promise.reject(new Error("blocked")); } } });
  try { await h.mount(); await h.ready(); await h.snapshot(0, [row("a")]); await h.click("id:a"); expect(h.sources[1].url).toBe("/api/sessions/a/follow"); expect(localStorage.getItem(key)).toBeNull(); }
  finally { if (previous) Object.defineProperty(navigator, "locks", previous); else delete navigator.locks; await h.dispose(); }
});

test("同批改选后切回原会话，follow 等待最近一次选择写入", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const h = harness();
  const grants = [];
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request(_name, callback) {
      return new Promise((resolve) => grants.push(() => resolve(callback())));
    } },
  });
  try {
    await h.mount(); await h.ready(); await h.snapshot(0, [row("a"), row("b")]);
    await h.click("id:a");
    const [a, b] = h.container.querySelectorAll("nav button");
    await act(async () => { b.click(); a.click(); });
    expect(grants).toHaveLength(3);
    await act(async () => grants.shift()());
    expect(h.sources).toHaveLength(1);
    await act(async () => grants.shift()());
    expect(localStorage.getItem(key)).toBe('{"sessionId":"b"}');
    expect(h.sources).toHaveLength(1);
    await act(async () => grants.shift()());
    expect(h.sources[1].url).toBe("/api/sessions/a/follow");
    expect(h.sources[1].selectionAtOpen).toBe('{"sessionId":"a"}');
  } finally {
    if (previous) Object.defineProperty(navigator, "locks", previous);
    else delete navigator.locks;
    await h.dispose();
  }
});

test("无锁时有效旧提示仍在本页恢复，启动不会迁移或清理共享键", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness({ [legacy]: { selected: "a" } });
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
  try {
    await h.mount(); await h.ready(); await h.snapshot(0, [row("a")]);
    expect(h.sources[1].url).toBe("/api/sessions/a/follow");
    expect(localStorage.getItem(key)).toBeNull(); expect(localStorage.getItem(legacy)).not.toBeNull();
    await h.click("新建会话"); expect(localStorage.getItem(key)).toBe("{}"); expect(localStorage.getItem(legacy)).toBeNull();
  } finally { if (previous) Object.defineProperty(navigator, "locks", previous); else delete navigator.locks; await h.dispose(); }
});

test("双窗口惰性创建会话后严格按 blank=false 与活动时间同步侧栏", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; localStorage.clear(); localStorage.setItem(key, JSON.stringify({ sessionId: "a" }));
  const sources = []; let resolvePost;
  class Source { constructor(url) { this.url = url; sources.push(this); } close() { this.closed = true; } frame(value) { this.onmessage?.({ data: JSON.stringify(value) }); } }
  vi.stubGlobal("EventSource", Source);
  const a = { ...row("a"), createdAt: 1, updatedAt: 2 }; const b = { ...row("b"), createdAt: 1, updatedAt: 1 };
  vi.stubGlobal("fetch", vi.fn((url, options) => {
    if (options?.method === "POST" && String(url).endsWith("/sessions")) return new Promise((resolve) => { resolvePost = resolve; });
    if (options?.method === "POST") return Promise.resolve({ ok: true, json: async () => ({ accepted: true }) });
    return Promise.resolve({ ok: true, json: async () => ({ revision: 0, sessions: [a, b] }) });
  }));
  const containers = [document.createElement("div"), document.createElement("div")]; containers.forEach((node) => document.body.append(node)); const roots = containers.map((node) => createRoot(node));
  const ids = (container) => [...container.querySelectorAll("nav button")].map((item) => item.getAttribute("data-session-id"));
  try {
    await act(async () => roots.forEach((root) => root.render(<App />)));
    await act(async () => { sources[0].frame({ type: "api-session/ready" }); sources[1].frame({ type: "api-session/ready" }); });
    await act(async () => [...containers[1].querySelectorAll("button")].find((button) => button.textContent.includes("新建会话")).click());
    const textarea = containers[1].querySelector("textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(textarea, "窗口二首句");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      containers[1].querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    const summary = { sessionId: "x", createdAt: 3, updatedAt: 3, blank: true, running: false };
    await act(async () => { for (const source of sources.slice(0, 2)) source.frame({ type: "api-session/added", revision: 1, summary }); });
    await act(async () => resolvePost({ ok: true, status: 201, json: async () => ({ sessionId: "x" }) }));
    expect(ids(containers[0])).toEqual(["a", "b"]); expect(ids(containers[1])).toEqual(["a", "b"]);
    expect(containers[0].querySelector('[aria-current="page"]').getAttribute("data-session-id")).toBe("a");
    expect(containers[1].querySelector("header").textContent).toContain("窗口二首句");
    expect(localStorage.getItem(key)).toBe('{"sessionId":"x"}');
    const write = vi.spyOn(Storage.prototype, "setItem");
    try {
      await act(async () => sources[0].frame({ type: "api-session/status", revision: 2, sessionId: "x", running: true }));
      expect(ids(containers[0])).toEqual(["a", "b"]);
      await act(async () => sources[0].frame({ type: "api-session/updated", revision: 3, sessionId: "x", blank: false, seq: 0 }));
      expect(ids(containers[0])).toEqual(["x", "a", "b"]);
      await act(async () => sources[0].frame({ type: "api-session/activity", revision: 4, sessionId: "b", updatedAt: 3 }));
      expect(ids(containers[0])).toEqual(["b", "x", "a"]);
      expect(containers[0].querySelector('[aria-current="page"]').getAttribute("data-session-id")).toBe("a");
      expect(localStorage.getItem(key)).toBe('{"sessionId":"x"}');
      expect(write.mock.calls.filter(([storageKey]) => storageKey === key)).toEqual([]);
    } finally { write.mockRestore(); }
  } finally { await act(async () => roots.forEach((root) => root.unmount())); containers.forEach((node) => node.remove()); vi.unstubAllGlobals(); }
});

test("点击新建会话零 POST 且输入框获焦，顶栏无关闭会话与取消任务按钮", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness({ [key]: { sessionId: "a" } });
  try {
    await h.mount(); await h.ready(); await h.snapshot(0, [row("a")]);
    const headerButtons = [...h.container.querySelectorAll("header button")].map((b) => b.textContent);
    expect(headerButtons.some((text) => text.includes("关闭会话") || text.includes("取消任务"))).toBe(false);
    await h.click("新建会话");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(h.container.querySelector("textarea"));
  } finally { await h.dispose(); }
});

test("欢迎态输入 /compact 不创建会话并提示无可压缩会话", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness();
  try {
    await h.mount(); await h.ready(); await h.snapshot(0, [row("a")]);
    await h.enter("/compact"); await h.submit();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(h.container.textContent).toContain("当前没有可压缩的会话，请先发送消息。");
  } finally { await h.dispose(); }
});

test("欢迎态创建成功但首条 /messages 网络未知时，留在新 sessionId 下重试沿用原 sessionId 与 requestId", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; localStorage.clear();
  const sources = []; const calls = [];
  class Source { constructor(url) { this.url = url; sources.push(this); } close() {} frame(value) { this.onmessage?.({ data: JSON.stringify(value) }); } }
  vi.stubGlobal("EventSource", Source);
  let failMessage = true;
  vi.stubGlobal("fetch", vi.fn(async (url, options) => {
    calls.push({ url: String(url), method: options?.method ?? "GET", body: options?.body ? JSON.parse(options.body) : undefined });
    if (options?.method === "POST" && String(url).endsWith("/sessions")) return { ok: true, json: async () => ({ sessionId: "lazy-1" }) };
    if (options?.method === "POST" && String(url).endsWith("/messages")) {
      if (failMessage) { failMessage = false; throw new Error("network lost"); }
      return { ok: true, json: async () => ({ accepted: true }) };
    }
    return { ok: true, json: async () => ({ revision: 0, sessions: [] }) };
  }));
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<App />));
    await act(async () => sources[0].frame({ type: "api-session/ready" }));
    const textarea = container.querySelector("textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(textarea, "首条消息");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => container.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(container.textContent).toContain("发送结果未知，可重试");
    expect(localStorage.getItem(key)).toBe('{"sessionId":"lazy-1"}');
    const firstMsgCall = calls.find((c) => c.url === "/api/sessions/lazy-1/messages");
    expect(firstMsgCall).toBeTruthy();

    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent.includes("重试此消息")).click());
    await act(async () => container.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    const sessionCreates = calls.filter((c) => c.method === "POST" && c.url === "/api/sessions");
    const msgCalls = calls.filter((c) => c.url === "/api/sessions/lazy-1/messages");
    expect(sessionCreates).toHaveLength(1);
    expect(msgCalls).toHaveLength(2);
    expect(msgCalls[1].body.requestId).toBe(firstMsgCall.body.requestId);
  } finally { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); }
});

test("侧栏收起后 .shell 具备 shell-collapsed 类释放列宽，顶栏保留展开入口并可恢复", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; const h = harness({ [key]: { sessionId: "a" } });
  try {
    await h.mount(); await h.ready(); await h.snapshot(0, [row("a")]);
    const shell = h.container.querySelector("main.shell");
    expect(shell.classList.contains("shell-collapsed")).toBe(false);
    await h.click("收起会话导航");
    expect(shell.classList.contains("shell-collapsed")).toBe(true);
    expect(h.container.querySelector("aside.sidebar")).toBeNull();
    const expandBtn = h.container.querySelector('header button[aria-expanded="false"]');
    expect(expandBtn?.textContent).toContain("展开会话导航");
    await h.click("展开会话导航");
    expect(shell.classList.contains("shell-collapsed")).toBe(false);
    expect(h.container.querySelector("aside.sidebar")).not.toBeNull();
  } finally { await h.dispose(); }
});
