// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { createEventSessionApp } from "../../server/src/app.ts";
import { createModelTurnDriver } from "../../server/src/agent/model-turn.ts";
import { createMockAdapter } from "../../server/src/model/providers/mock.ts";
import { LlmRuntime } from "../../server/src/model/runtime.ts";

const nativeFetch = globalThis.fetch;

async function waitFor(check, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let value;
    await act(async () => {
      value = await check();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    if (value) return value;
  }
  throw new Error("等待全链路验收状态超时");
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

async function typeInto(textarea, value) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(el) {
  await act(async () => {
    el.click();
  });
}

async function pressEnter(el) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
}

/** 拦截目标 SQLite 数据库在 COMMIT 时命中指定事件条件的事务，触发真实回滚。 */
function spyFailCommit(databasePath, sessionId, shouldFail) {
  const execOriginal = DatabaseSync.prototype.exec;
  const prepareOriginal = DatabaseSync.prototype.prepare;
  let failedOnce = false;
  return vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (sql) {
    if (!failedOnce && sql === "COMMIT" && this.isTransaction) {
      const database = prepareOriginal.call(this, "PRAGMA database_list").all().find((row) => row.name === "main");
      if (typeof database?.file === "string" && resolvePath(database.file) === resolvePath(databasePath)) {
        const rows = prepareOriginal.call(this, "SELECT event_json FROM mh_events WHERE session_id = ?").all(sessionId);
        if (rows.some((row) => shouldFail(JSON.parse(String(row.event_json))))) {
          failedOnce = true;
          throw new Error("模拟 SQLite 事务提交失败");
        }
      }
    }
    return execOriginal.call(this, sql);
  });
}

function createLiveEventSourceClass(getOrigin, openSources) {
  return class LiveEventSource {
    constructor(url) {
      this.url = url;
      this.controller = new AbortController();
      this.onmessage = null;
      this.onerror = null;
      openSources.add(this);
      void this.read(getOrigin() + url);
    }
    async read(fullUrl) {
      try {
        const response = await nativeFetch(fullUrl, { signal: this.controller.signal });
        if (!response.ok || !response.body) {
          if (!this.controller.signal.aborted) this.onerror?.();
          return;
        }
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        while (!this.controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let end;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const data = block.split("\n").find((line) => line.startsWith("data:"));
            if (data && !this.controller.signal.aborted) {
              this.onmessage?.({ data: data.slice(5).trim() });
            }
          }
        }
        if (!this.controller.signal.aborted) this.onerror?.();
      } catch {
        if (!this.controller.signal.aborted) this.onerror?.();
      }
    }
    close() {
      this.controller.abort();
      openSources.delete(this);
    }
  };
}

function mountApp(sessionId) {
  localStorage.clear();
  if (sessionId) {
    localStorage.setItem("mharness.sessions.current", JSON.stringify({ sessionId }));
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => {
    root.render(<App />);
  });
  return {
    container,
    unmount() {
      act(() => { root.unmount(); });
      container.remove();
    },
  };
}

const cleanups = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try { await fn(); } catch { /* 清理阶段忽略关闭异常 */ }
  }
});

test("全链路验收 1：运行中入队与同 Turn 步间引导", { timeout: 20_000 }, async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const dir = await mkdtemp(join(tmpdir(), "mharness-inbox-live-1-"));
  const openSources = new Set();
  const step1Gate = deferred();
  const seenPrompts = [];

  const adapter = {
    async *generate(request) {
      const lastUser = request.messages.findLast((m) => m.role === "user")?.text ?? "";
      seenPrompts.push(lastUser);
      yield { type: "block-start", index: 0, blockType: "text" };
      if (seenPrompts.length === 1) {
        yield { type: "text-delta", index: 0, text: "第一段回答" };
        await step1Gate.promise;
        yield { type: "block-end", index: 0, block: { type: "text", text: "第一段回答" } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      const reply = `收到引导：${lastUser}`;
      yield { type: "text-delta", index: 0, text: reply };
      yield { type: "block-end", index: 0, block: { type: "text", text: reply } };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };

  const driver = createModelTurnDriver({
    runtime: new LlmRuntime({ mock: adapter }),
    config: () => ({ provider: "mock", model: "test-model" }),
    systemPrompt: () => "测试助手",
  });
  const app = await createEventSessionApp(join(dir, "session.sqlite"), false, driver);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(async () => {
    step1Gate.resolve();
    for (const s of [...openSources]) s.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  vi.stubGlobal("fetch", (url, init) => nativeFetch(String(url).startsWith("/") ? origin + url : url, init));
  vi.stubGlobal("EventSource", createLiveEventSourceClass(() => origin, openSources));

  const { sessionId } = await (await nativeFetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })).json();

  const view = mountApp(sessionId);
  cleanups.push(() => view.unmount());

  await waitFor(() => view.container.querySelector("form.composer textarea"));
  const textarea = () => view.container.querySelector("form.composer textarea");

  await typeInto(textarea(), "首个问题");
  await pressEnter(textarea());
  await waitFor(() => view.container.textContent.includes("第一段回答"));
  expect(view.container.querySelector('form.composer button[aria-label="取消任务"]')).not.toBeNull();

  await typeInto(textarea(), "紧急补充要求");
  expect(view.container.querySelector('form.composer button[aria-label="发送"]')).not.toBeNull();
  await pressEnter(textarea());

  await waitFor(() => {
    const dock = view.container.querySelector('.queue-dock[aria-label="待发消息"]');
    return dock && dock.textContent.includes("紧急补充要求") && dock.querySelector('button[aria-label="立即发送"]');
  });
  expect(view.container.querySelector('form.composer button[aria-label="取消任务"]')).not.toBeNull();

  await click(view.container.querySelector('.queue-dock button[aria-label="立即发送"]'));
  await waitFor(() => {
    const dock = view.container.querySelector('.queue-dock[aria-label="待发消息"]');
    return dock && dock.textContent.includes("待生效引导") && dock.querySelector('button[aria-label="立即发送"]').disabled;
  });

  step1Gate.resolve();
  await waitFor(() =>
    view.container.textContent.includes("收到引导：紧急补充要求") &&
    view.container.querySelector('.queue-dock[aria-label="待发消息"]') === null,
  );
  expect(seenPrompts).toEqual(["首个问题", "紧急补充要求"]);
});

test("全链路验收 2：停止保留、重连不派发、丢响应同号重试不重复与新入队唤醒旧队首优先", { timeout: 20_000 }, async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const dir = await mkdtemp(join(tmpdir(), "mharness-inbox-live-2-"));
  const openSources = new Set();
  const firstTurnGate = deferred();
  const seenPrompts = [];

  const adapter = {
    async *generate(request, signal) {
      const lastUser = request.messages.findLast((m) => m.role === "user")?.text ?? "";
      seenPrompts.push(lastUser);
      yield { type: "block-start", index: 0, blockType: "text" };
      if (seenPrompts.length === 1) {
        yield { type: "text-delta", index: 0, text: "首轮处理中" };
        await new Promise((resolve) => {
          firstTurnGate.promise.then(resolve);
          signal?.addEventListener("abort", resolve, { once: true });
        });
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
      }
      const reply = `回复：${lastUser}`;
      yield { type: "text-delta", index: 0, text: reply };
      yield { type: "block-end", index: 0, block: { type: "text", text: reply } };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };

  const driver = createModelTurnDriver({
    runtime: new LlmRuntime({ mock: adapter }),
    config: () => ({ provider: "mock", model: "test-model" }),
    systemPrompt: () => "测试助手",
  });
  const app = await createEventSessionApp(join(dir, "session.sqlite"), false, driver);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(async () => {
    firstTurnGate.resolve();
    for (const s of [...openSources]) s.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  let dropNextMessageResponse = false;
  const sentRequestIds = [];
  vi.stubGlobal("fetch", async (url, init) => {
    const target = String(url).startsWith("/") ? origin + url : url;
    if (String(url).endsWith("/messages") && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body));
      sentRequestIds.push(parsed.requestId);
      if (dropNextMessageResponse) {
        dropNextMessageResponse = false;
        await nativeFetch(target, init);
        throw new TypeError("simulated response drop");
      }
    }
    return nativeFetch(target, init);
  });
  vi.stubGlobal("EventSource", createLiveEventSourceClass(() => origin, openSources));

  const { sessionId } = await (await nativeFetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })).json();

  let view = mountApp(sessionId);
  cleanups.push(() => view.unmount());

  await waitFor(() => view.container.querySelector("form.composer textarea"));
  const textarea = () => view.container.querySelector("form.composer textarea");

  await typeInto(textarea(), "首轮任务");
  await pressEnter(textarea());
  await waitFor(() => view.container.textContent.includes("首轮处理中"));

  await typeInto(textarea(), "队列第一条");
  await pressEnter(textarea());
  await waitFor(() => view.container.querySelector(".queue-dock")?.textContent.includes("队列第一条"));

  dropNextMessageResponse = true;
  await typeInto(textarea(), "队列第二条");
  await pressEnter(textarea());
  await waitFor(() => view.container.querySelector(".queue-dock")?.textContent.includes("2 条待发消息"));

  await click(view.container.querySelector('form.composer button[aria-label="取消任务"]'));
  await waitFor(() => view.container.querySelector('form.composer button[aria-label="发送"]') !== null);
  expect(view.container.querySelector(".queue-dock").textContent).toContain("2 条待发消息");
  expect(seenPrompts).toEqual(["首轮任务"]);

  // 重连 follow 不自动派发
  view.unmount();
  view = mountApp(sessionId);
  await waitFor(() => view.container.querySelector(".queue-dock")?.textContent.includes("2 条待发消息"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(seenPrompts).toEqual(["首轮任务"]);

  // 同编号重试不重复也不唤醒
  const retryRes = await nativeFetch(`${origin}/api/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: sentRequestIds[2], content: [{ type: "text", text: "队列第二条" }] }),
  });
  expect(retryRes.status).toBe(202);
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(seenPrompts).toEqual(["首轮任务"]);
  expect(view.container.querySelector(".queue-dock").textContent).toContain("2 条待发消息");

  // 发送新普通消息唤醒，旧队首优先领取
  await typeInto(view.container.querySelector("form.composer textarea"), "唤醒消息");
  await pressEnter(view.container.querySelector("form.composer textarea"));
  await waitFor(() =>
    view.container.textContent.includes("回复：唤醒消息") &&
    view.container.querySelector(".queue-dock") === null,
  );
  expect(seenPrompts).toEqual(["首轮任务", "队列第一条", "队列第二条", "唤醒消息"]);
});

test("全链路验收 3：领取前重启后的冷目录可见性与侧栏标题锁定（编辑/移除不改写）", { timeout: 20_000 }, async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const dir = await mkdtemp(join(tmpdir(), "mharness-inbox-live-3-"));
  const dbPath = join(dir, "session.sqlite");
  const openSources = new Set();

  const makeApp = async () => {
    const driver = createModelTurnDriver({
      runtime: new LlmRuntime({
        mock: createMockAdapter(() => [
          { chunk: { type: "text", delta: "ok" } },
          { chunk: { type: "finish", reason: { kind: "stop" } } },
        ]),
      }),
      config: () => ({ provider: "mock", model: "test-model" }),
      systemPrompt: () => "",
    });
    const app = await createEventSessionApp(dbPath, false, driver);
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    return { app, origin };
  };

  const first = await makeApp();
  let firstClosed = false;
  cleanups.push(async () => {
    if (!firstClosed) await first.app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { sessionId } = await (await nativeFetch(`${first.origin}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })).json();

  // 注入首次领取提交失败，确保首条 enqueue 已持久化但尚未领取，随即关闭模拟重启
  const failSpy = spyFailCommit(dbPath, sessionId, (event) => event.type === "turn/start");
  const enqueueRes = await nativeFetch(`${first.origin}/api/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "req-crash-1", content: [{ type: "text", text: "崩溃前首条待发标题" }] }),
  });
  expect(enqueueRes.status).toBe(202);
  await new Promise((resolve) => setTimeout(resolve, 100));
  firstClosed = true;
  await first.app.close();
  failSpy.mockRestore();

  const second = await makeApp();
  cleanups.push(async () => {
    for (const s of [...openSources]) s.close();
    await second.app.close();
  });

  vi.stubGlobal("fetch", (url, init) => nativeFetch(String(url).startsWith("/") ? second.origin + url : url, init));
  vi.stubGlobal("EventSource", createLiveEventSourceClass(() => second.origin, openSources));

  const view = mountApp(sessionId);
  cleanups.push(() => view.unmount());

  await waitFor(() => {
    const row = view.container.querySelector(`[data-session-id="${sessionId}"]`);
    const dock = view.container.querySelector('.queue-dock[aria-label="待发消息"]');
    return row && row.textContent.includes("崩溃前首条待发标题") && dock && dock.textContent.includes("崩溃前首条待发标题");
  });

  // 编辑待发项 -> 侧栏标题锁定不变
  await click(view.container.querySelector('.queue-dock button[aria-label="编辑"]'));
  await typeInto(view.container.querySelector('.queue-dock textarea[aria-label="编辑待发消息"]'), "编辑后文案");
  await click(view.container.querySelector('.queue-dock button[aria-label="保存"]'));
  await waitFor(() => view.container.querySelector(".queue-dock")?.textContent.includes("编辑后文案"));
  expect(view.container.querySelector(`[data-session-id="${sessionId}"]`).textContent).toContain("崩溃前首条待发标题");

  // 移除待发项 -> 侧栏仍保留该会话且标题不变
  await click(view.container.querySelector('.queue-dock button[aria-label="移除"]'));
  await waitFor(() => view.container.querySelector(".queue-dock") === null);
  expect(view.container.querySelector(`[data-session-id="${sessionId}"]`).textContent).toContain("崩溃前首条待发标题");
});

test("全链路验收 4：首次领取失败（turn: null 通知）与终态提交失败自动驱逐停驻后新入队唤醒", { timeout: 20_000 }, async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const dir = await mkdtemp(join(tmpdir(), "mharness-inbox-live-4-"));
  const dbPath = join(dir, "session.sqlite");
  const openSources = new Set();
  const seenPrompts = [];
  const turn2Gate = deferred();

  const adapter = {
    async *generate(request) {
      const lastUser = request.messages.findLast((m) => m.role === "user")?.text ?? "";
      seenPrompts.push(lastUser);
      yield { type: "block-start", index: 0, blockType: "text" };
      if (lastUser === "触发驱逐轮次") {
        yield { type: "text-delta", index: 0, text: "即将驱逐" };
        await turn2Gate.promise;
        yield { type: "block-end", index: 0, block: { type: "text", text: "即将驱逐" } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      const reply = `完成：${lastUser}`;
      yield { type: "text-delta", index: 0, text: reply };
      yield { type: "block-end", index: 0, block: { type: "text", text: reply } };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };

  const driver = createModelTurnDriver({
    runtime: new LlmRuntime({ mock: adapter }),
    config: () => ({ provider: "mock", model: "test-model" }),
    systemPrompt: () => "",
  });
  const app = await createEventSessionApp(dbPath, false, driver);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(async () => {
    turn2Gate.resolve();
    for (const s of [...openSources]) s.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  vi.stubGlobal("fetch", (url, init) => nativeFetch(String(url).startsWith("/") ? origin + url : url, init));
  vi.stubGlobal("EventSource", createLiveEventSourceClass(() => origin, openSources));

  const { sessionId } = await (await nativeFetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })).json();

  // 4a: 注入首次领取提交失败
  const firstClaimSpy = spyFailCommit(dbPath, sessionId, (event) => event.type === "turn/start");

  const view = mountApp(sessionId);
  cleanups.push(() => view.unmount());
  await waitFor(() => view.container.querySelector("form.composer textarea"));

  await typeInto(view.container.querySelector("form.composer textarea"), "首次失败队首");
  await pressEnter(view.container.querySelector("form.composer textarea"));
  await waitFor(() =>
    view.container.textContent.includes("执行错误：消息已排队，但启动执行失败") &&
    view.container.querySelector(".queue-dock")?.textContent.includes("首次失败队首"),
  );
  firstClaimSpy.mockRestore();
  expect(seenPrompts).toEqual([]);

  // 新普通消息唤醒，旧队首优先领取
  await typeInto(view.container.querySelector("form.composer textarea"), "第一次唤醒");
  await pressEnter(view.container.querySelector("form.composer textarea"));
  await waitFor(() =>
    view.container.textContent.includes("完成：第一次唤醒") &&
    view.container.querySelector(".queue-dock") === null,
  );
  expect(seenPrompts).toEqual(["首次失败队首", "第一次唤醒"]);

  // 4b: 运行中入队后触发终态提交失败自动驱逐 -> 重连后停驻 -> 新入队唤醒旧队首优先
  await typeInto(view.container.querySelector("form.composer textarea"), "触发驱逐轮次");
  await pressEnter(view.container.querySelector("form.composer textarea"));
  await waitFor(() => view.container.textContent.includes("即将驱逐"));

  await typeInto(view.container.querySelector("form.composer textarea"), "驱逐后停驻队首");
  await pressEnter(view.container.querySelector("form.composer textarea"));
  await waitFor(() => view.container.querySelector(".queue-dock")?.textContent.includes("驱逐后停驻队首"));

  const turnEndSpy = spyFailCommit(dbPath, sessionId, (event) => event.type === "turn/end" && event.data.turn === 3);
  turn2Gate.resolve();
  await waitFor(() =>
    view.container.textContent.includes("已中断") &&
    view.container.querySelector(".queue-dock")?.textContent.includes("驱逐后停驻队首") &&
    view.container.querySelector('form.composer button[aria-label="发送"]') !== null,
  );
  turnEndSpy.mockRestore();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(seenPrompts).toEqual(["首次失败队首", "第一次唤醒", "触发驱逐轮次"]);

  await typeInto(view.container.querySelector("form.composer textarea"), "驱逐后唤醒");
  await pressEnter(view.container.querySelector("form.composer textarea"));
  await waitFor(() =>
    view.container.textContent.includes("完成：驱逐后唤醒") &&
    view.container.querySelector(".queue-dock") === null,
  );
  expect(seenPrompts).toEqual(["首次失败队首", "第一次唤醒", "触发驱逐轮次", "驱逐后停驻队首", "驱逐后唤醒"]);
});

test("全链路验收 5：双窗口队列收敛与旧编辑迟到响应不覆盖新内容", { timeout: 20_000 }, async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const dir = await mkdtemp(join(tmpdir(), "mharness-inbox-live-5-"));
  const openSources = new Set();
  const holdGate = deferred();

  const adapter = {
    async *generate(request, options) {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: "双窗口运行中" };
      await new Promise((resolve) => {
        holdGate.promise.then(resolve);
        options?.signal?.addEventListener("abort", resolve, { once: true });
      });
      yield { type: "block-end", index: 0, block: { type: "text", text: "双窗口运行中" } };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };

  const driver = createModelTurnDriver({
    runtime: new LlmRuntime({ mock: adapter }),
    config: () => ({ provider: "mock", model: "test-model" }),
    systemPrompt: () => "",
  });
  const app = await createEventSessionApp(join(dir, "session.sqlite"), false, driver);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(async () => {
    holdGate.resolve();
    for (const s of [...openSources]) s.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const holdEditResponse = deferred();
  let holdOldEdit = false;
  vi.stubGlobal("fetch", async (url, init) => {
    const target = String(url).startsWith("/") ? origin + url : url;
    const response = await nativeFetch(target, init);
    if (holdOldEdit && String(url).includes("/inbox/") && String(url).endsWith("/actions")) {
      holdOldEdit = false;
      await holdEditResponse.promise;
    }
    return response;
  });
  vi.stubGlobal("EventSource", createLiveEventSourceClass(() => origin, openSources));

  const { sessionId } = await (await nativeFetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })).json();

  const winA = mountApp(sessionId);
  const winB = mountApp(sessionId);
  cleanups.push(() => { winA.unmount(); winB.unmount(); });

  await waitFor(() => winA.container.querySelector("form.composer textarea") && winB.container.querySelector("form.composer textarea"));

  await typeInto(winA.container.querySelector("form.composer textarea"), "主任务");
  await pressEnter(winA.container.querySelector("form.composer textarea"));
  await waitFor(() => winA.container.textContent.includes("双窗口运行中") && winB.container.textContent.includes("双窗口运行中"));

  await typeInto(winA.container.querySelector("form.composer textarea"), "初始待发");
  await pressEnter(winA.container.querySelector("form.composer textarea"));
  await waitFor(() =>
    winA.container.querySelector(".queue-dock")?.textContent.includes("初始待发") &&
    winB.container.querySelector(".queue-dock")?.textContent.includes("初始待发"),
  );

  // 窗口 A 发起编辑（响应被挂起），窗口 B 观察到后提交更新编辑
  holdOldEdit = true;
  await click(winA.container.querySelector('.queue-dock button[aria-label="编辑"]'));
  await typeInto(winA.container.querySelector('.queue-dock textarea[aria-label="编辑待发消息"]'), "窗口A旧编辑");
  await click(winA.container.querySelector('.queue-dock button[aria-label="保存"]'));
  await waitFor(() => winB.container.querySelector(".queue-dock")?.textContent.includes("窗口A旧编辑"));

  await click(winB.container.querySelector('.queue-dock button[aria-label="编辑"]'));
  await typeInto(winB.container.querySelector('.queue-dock textarea[aria-label="编辑待发消息"]'), "窗口B最新内容");
  await click(winB.container.querySelector('.queue-dock button[aria-label="保存"]'));
  await waitFor(() =>
    winA.container.querySelector(".queue-dock")?.textContent.includes("窗口B最新内容") &&
    winB.container.querySelector(".queue-dock")?.textContent.includes("窗口B最新内容"),
  );

  // 放行窗口 A 旧编辑迟到响应，窗口 A 保持窗口 B 最新内容
  holdEditResponse.resolve();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(winA.container.querySelector(".queue-dock").textContent).toContain("窗口B最新内容");
  expect(winA.container.querySelector(".queue-dock").textContent).not.toContain("窗口A旧编辑");

  // 窗口 B 移除待发项，窗口 A 同步收敛为空
  await click(winB.container.querySelector('.queue-dock button[aria-label="移除"]'));
  await waitFor(() => winA.container.querySelector(".queue-dock") === null && winB.container.querySelector(".queue-dock") === null);
});
