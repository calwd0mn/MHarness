// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { App } from "./App.tsx";
import { createEventSessionApp } from "../../server/src/app.ts";
import { ApprovalService } from "../../server/src/approval/service.ts";
import { defineLocalTool, ToolRegistry } from "../../server/src/tools/registry.ts";
import { defineLocalToolOutput } from "../../server/src/tools/result.ts";
import { DELEGATE_TASK_TOOL_NAME, SUBAGENT_PROFILES } from "../../server/src/agent/subagent.ts";

const nativeFetch = globalThis.fetch;

async function listen(app) {
  for (let port = 55200; port < 55300; port++) {
    try {
      return await app.listen({ host: "127.0.0.1", port });
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
    }
  }
  throw new Error("没有可用测试端口");
}

async function waitFor(check, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    let value;
    await act(async () => {
      value = await check();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    if (value) return value;
  }
  throw new Error("等待真实子 Agent 链路状态超时");
}

function makeSseResponse(chunks) {
  const body = chunks.map((item) => `data: ${JSON.stringify(item)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

test("真实 createEventSessionApp 联调：父委托触发子审批 → 父 ApprovalDock 批准 → 子完成 → 右侧只读面板查看完整记录", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const dir = await mkdtemp(join(tmpdir(), "mharness-subagent-live-"));
  const db = join(dir, "events.sqlite");

  const prevProvider = process.env.MHARNESS_MODEL_PROVIDER;
  const prevApiKey = process.env.DEEPSEEK_API_KEY;
  process.env.MHARNESS_MODEL_PROVIDER = "deepseek";
  process.env.DEEPSEEK_API_KEY = "test-deepseek-key";

  let writeExecutions = 0;
  const registry = new ToolRegistry();
  registry.register(
    defineLocalTool({
      name: "write_note",
      version: "1.0.0",
      description: "写入测试笔记",
      sideEffect: "side-effect",
      approvalPolicy: "ask",
      input: z.strictObject({ file: z.string() }),
      output: defineLocalToolOutput({
        schema: z.strictObject({ saved: z.string() }),
        render: (_args, value) => [{ type: "text", text: `saved:${value.saved}` }],
      }),
      handler: async ({ file }) => {
        writeExecutions++;
        return { saved: file };
      },
    }),
  );

  const approvals = new ApprovalService();
  const modelFetch = async (_url, init) => {
    const payload = JSON.parse(String(init?.body ?? "{}"));
    const messages = payload.messages ?? [];
    const systemMsg = messages.find((m) => m.role === "system")?.content ?? "";
    const hasToolResult = messages.some((m) => m.role === "tool");

    if (systemMsg === SUBAGENT_PROFILES.general.systemPrompt) {
      if (!hasToolResult) {
        return makeSseResponse([
          {
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "sub-write-1",
                      type: "function",
                      function: { name: "write_note", arguments: JSON.stringify({ file: "live.md" }) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        ]);
      }
      return makeSseResponse([
        {
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "子 Agent 已完成 live.md 写入" },
              finish_reason: "stop",
            },
          ],
        },
      ]);
    }

    if (!hasToolResult) {
      return makeSseResponse([
        {
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "parent-delegate-live",
                    type: "function",
                    function: {
                      name: DELEGATE_TASK_TOOL_NAME,
                      arguments: JSON.stringify({
                        profile: "general",
                        title: "写入联调笔记",
                        prompt: "请写入 live.md",
                      }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      ]);
    }
    return makeSseResponse([
      {
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "父 Agent 已汇总子任务结果" },
            finish_reason: "stop",
          },
        ],
      },
    ]);
  };

  const app = await createEventSessionApp(db, false, undefined, {
    approvalService: approvals,
    toolRegistry: registry,
    modelFetch,
  });

  let root;
  let container;
  const sources = [];
  try {
    const origin = await listen(app);
    const post = (path, body) =>
      nativeFetch(origin + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const created = await post("/api/sessions", {});
    const { sessionId } = await created.json();

    vi.stubGlobal("fetch", (url, options) => nativeFetch(origin + String(url), options));
    class NetworkEventSource {
      constructor(url) {
        this.controller = new AbortController();
        sources.push(this);
        void this.open(origin + url);
      }
      async open(url) {
        try {
          const response = await nativeFetch(url, { signal: this.controller.signal });
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          let pending = "";
          while (!this.controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            pending += value;
            let split;
            while ((split = pending.indexOf("\n\n")) >= 0) {
              const frame = pending.slice(0, split);
              pending = pending.slice(split + 2);
              if (frame.startsWith("data: ")) this.onmessage?.({ data: frame.slice(6) });
            }
          }
        } catch (error) {
          if (!this.controller.signal.aborted) this.onerror?.(error);
        }
      }
      close() {
        this.controller.abort();
      }
    }
    vi.stubGlobal("EventSource", NetworkEventSource);

    localStorage.clear();
    localStorage.setItem("mharness.sessions.current", JSON.stringify({ sessionId }));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<App />));
    await waitFor(() => container.textContent.includes("已连接"));

    const sendRes = await post(`/api/sessions/${sessionId}/messages`, {
      requestId: "live-req-1",
      content: [{ type: "text", text: "派发子任务写入笔记" }],
    });
    expect(sendRes.status).toBe(202);

    // 1. 等待父会话底部 ApprovalDock 展示子会话的 write_note 待审批
    await waitFor(() => {
      const dock = container.querySelector(".approval-dock");
      return dock && dock.textContent.includes("write_note") && dock.textContent.includes("写入联调笔记");
    });
    expect(writeExecutions).toBe(0);

    // 2. 点击「单次允许」批准子会话工具
    const allowBtn = Array.from(container.querySelectorAll(".approval-dock button")).find((b) =>
      b.textContent?.includes("单次允许"),
    );
    expect(allowBtn).toBeTruthy();
    await act(async () => {
      allowBtn.click();
    });

    // 3. 等待子任务完成且父会话收口
    await waitFor(() => container.textContent.includes("父 Agent 已汇总子任务结果"));
    expect(writeExecutions).toBe(1);

    // 4. 点击委托卡打开右侧只读面板并查看完整子会话记录
    const openSubBtn = container.querySelector("[data-open-subagent]");
    expect(openSubBtn).toBeTruthy();
    await act(async () => {
      openSubBtn.click();
    });
    await waitFor(() => {
      const drawer = container.querySelector("[data-subagent-drawer]");
      return drawer && drawer.textContent.includes("子 Agent 已完成 live.md 写入");
    });
    const drawer = container.querySelector("[data-subagent-drawer]");
    expect(drawer.querySelector("textarea")).toBeNull();
    expect(drawer.textContent).toContain("只读");
  } finally {
    if (prevProvider === undefined) delete process.env.MHARNESS_MODEL_PROVIDER;
    else process.env.MHARNESS_MODEL_PROVIDER = prevProvider;
    if (prevApiKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevApiKey;
    for (const s of sources) s.close();
    if (root) await act(async () => root.unmount());
    container?.remove();
    vi.unstubAllGlobals();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
