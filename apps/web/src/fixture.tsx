import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { QueueScenario } from "./fixtures/QueueScenario.tsx";
import { compareDirectoryEntries } from "./session/directory-controller.ts";
import "./theme.css";
import "./style.css";

const frame = (seq: number, type: string, data: object, extra: object = {}) => ({ type: "event", event: { seq, time: seq + 1, type, data, ...extra } });

const gfmMarkdown = [
  "# 会话阅读体验",
  "",
  `${"这是一段用于检查换行与滚动的长文本。".repeat(40)}`,
  "",
  "| 模块 | 状态 | 说明 |",
  "| --- | --- | --- |",
  "| 披露行 | 已接入 | 24px 紧凑行与双栏卡片 |",
  "| 审批面板 | 已接入 | ~~内嵌卡片~~ 底部瀑布流 |",
  "",
  "- [x] 安全 GFM Markdown 与代码顶栏",
  "- [ ] 端到端浏览器验收",
  "",
  "> 流式阶段冻结前序已闭合顶层块，避免代码块重挂载。",
  "",
  "```ts",
  'const example = "fixture";',
  "export const version = 5;",
  "```",
  "",
  "[参考链接](https://example.com)",
].join("\n");

const records = [
  frame(0, "turn/start", { turn: 1 }),
  frame(1, "step/start", { turn: 1, step: 1 }),
  frame(2, "user/message", { id: "u", role: "user", source: { kind: "user" }, turn: 1, requestId: "r", content: [{ type: "text", text: "请解释这段长内容并执行示例工具。" }] }, { surfaceOp: "append" }),
  frame(3, "command/run", { commandId: "cmd-compact", name: "compact", source: { kind: "user" } }),
  frame(4, "compaction/summary", { compactionId: "cmp-fixture", sourceCommandId: "cmd-compact", summary: "已保留近期关键上下文与工具结果摘要。", shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], route: { provider: "fixture", model: "fixture" } }),
  frame(5, "compaction/end", { compactionId: "cmp-fixture", turn: null, sourceCommandId: "cmd-compact", status: "succeeded" }),
  frame(6, "command/done", { commandId: "cmd-compact", kind: "success", text: "已压缩" }),
  frame(7, "assistant/message", { turn: 1, step: 1, message: { id: "m", role: "assistant", source: { provider: "fixture", model: "fixture" }, content: [{ type: "reasoning", text: "第一行思考：检查上下文。\n第二行思考：准备调用示例工具。" }, { type: "text", text: gfmMarkdown }, { type: "tool-call", id: "call", name: "示例工具", arguments: '{"query":"这是很长的工具参数"}' }] }, finishReason: { kind: "tool_calls" }, stream: [], includeInModelContext: true }, { surfaceOp: "append" }),
  frame(8, "tool/call", { turn: 1, step: 1, callId: "call", name: "示例工具", arguments: '{"query":"这是很长的工具参数"}' }),
  frame(9, "tool/operation", { turn: 1, step: 1, callId: "call", operationId: "op", toolName: "示例工具", toolVersion: "1.0", validatedArgs: { query: "隔离夹具" } }),
  frame(10, "approval/asked", { id: "approval", operationId: "op", toolName: "示例工具", reason: "隔离审批示例" }),
];

const complete = [
  ...records,
  frame(11, "tool/result", { turn: 1, step: 1, operationId: "op", message: { id: "result", role: "user", source: { kind: "tool", callId: "call" }, content: [{ type: "tool-result", toolCallId: "call", isError: false, content: [{ type: "text", text: "隔离工具结果" }] }] } }, { surfaceOp: "append", sourceEventSeqs: [8] }),
  frame(12, "step/end", { turn: 1, step: 1 }),
  frame(13, "turn/end", { turn: 1, reason: { kind: "completed" } }),
];

const multiApprovalRecords = [
  ...records,
  frame(11, "tool/call", { turn: 1, step: 1, callId: "call-2", name: "写入文件", arguments: '{"path":"notes.md"}' }),
  frame(12, "tool/operation", { turn: 1, step: 1, callId: "call-2", operationId: "op-2", toolName: "写入文件", toolVersion: "2.0", validatedArgs: { path: "notes.md", overwrite: true } }),
  frame(13, "approval/asked", { id: "approval-2", operationId: "op-2", toolName: "写入文件", reason: "需要写入工作区文件" }),
];

const streamingRecords = [
  frame(0, "turn/start", { turn: 1 }),
  frame(1, "step/start", { turn: 1, step: 1 }),
  frame(2, "user/message", { id: "u-stream", role: "user", source: { kind: "user" }, turn: 1, requestId: "r-stream", content: [{ type: "text", text: "请流式输出表格与代码示例。" }] }, { surfaceOp: "append" }),
];

const streamingAttempt = {
  revision: 3,
  activeAttempt: {
    attemptId: "fixture-stream",
    turn: 1,
    step: 1,
    stream: [
      { type: "chunk", time: 1, chunk: { type: "reasoning-delta", index: 0, text: "正在整理流式块级冻结结构…\n校验代码块语言顶栏。" } },
      { type: "chunk", time: 2, chunk: { type: "text-delta", index: 1, text: "```ts\nconst frozen = true;\n```\n\n| 阶段 | 状态 |\n| --- | --- |\n| 前序块 | 已冻结 |\n\n正在继续流式追加尾部正文…" } },
    ],
    nextIndex: 2,
  },
};

const parameters = new URLSearchParams(location.search);
const mode = parameters.get("theme");
const scenario = parameters.get("scenario");
let fixtureConnections = 0;
// 显式主题交给 theme.css 的 data-theme 规则，夹具不再维护第二份颜色表。
if (mode === "light" || mode === "dark") document.documentElement.dataset.theme = mode;

const now = Date.now();
const fixtureValues = new Map<string, string>(
  scenario === "welcome"
    ? [
        [
          "mharness.sessions.titles",
          JSON.stringify({
            "fixture-running": { title: "流式渲染性能压测", source: "first-message", updatedAt: now - 15_000 },
            "fixture-history": { title: "排查审批面板瀑布流", source: "first-message", updatedAt: now - 300_000 },
          }),
        ],
      ]
    : [["mharness.sessions.current", JSON.stringify({ sessionId: "fixture" })]],
);
const fixtureStorage: Storage = {
  get length() { return fixtureValues.size; },
  clear() { fixtureValues.clear(); },
  getItem(key) { return fixtureValues.get(key) ?? null; },
  key(index) { return [...fixtureValues.keys()][index] ?? null; },
  removeItem(key) { fixtureValues.delete(key); },
  setItem(key, value) { fixtureValues.set(key, String(value)); },
};
Object.defineProperty(window, "localStorage", { value: fixtureStorage, configurable: true });

let directoryRevision = 0;
const fixtureSessions = scenario === "welcome"
  ? [
      { sessionId: "fixture-running", createdAt: now - 60_000, updatedAt: now - 15_000, running: true, blank: false },
      { sessionId: "fixture-history", createdAt: now - 600_000, updatedAt: now - 300_000, running: false, blank: false },
    ]
  : [{ sessionId: "fixture", createdAt: 1, updatedAt: 1, running: scenario === "streaming", blank: false }];

const directorySources = new Set<FixtureSource>();
class FixtureSource {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    if (url.endsWith("/session-directory/events")) {
      directorySources.add(this);
      queueMicrotask(() => { if (directorySources.has(this)) this.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "api-session/ready" }) })); });
      return;
    }
    const id = decodeURIComponent(url.split("/").at(-2) ?? "fixture");
    const windowRecords = id === "fixture"
      ? (scenario === "result"
        ? complete
        : scenario === "multi-approval"
          ? multiApprovalRecords
          : scenario === "streaming"
            ? streamingRecords
            : records)
      : id === "fixture-history"
        ? complete
        : id === "fixture-running"
          ? streamingRecords
          : [];
    const assistantStream = (id === "fixture" && scenario === "streaming") || id === "fixture-running"
      ? streamingAttempt
      : { revision: 0 };
    const fail = id === "fixture" && scenario === "failed" && fixtureConnections++ === 0;
    queueMicrotask(() => {
      this.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "snapshot", sessionId: id, inheritedEventCount: 0, cursor: windowRecords.length - 1, records: windowRecords, assistantStream }) }));
      if (fail) setTimeout(() => this.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "error", error: { code: "follow_sync_failed", message: "隔离同步故障", details: {} } }) })), 100);
    });
  }
  close() { directorySources.delete(this); }
}
Object.defineProperty(window, "EventSource", { value: FixtureSource, configurable: true });
let created = 0;
window.fetch = async (input, init) => {
  const url = String(input);
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as { outcome?: string } : {};
  if (url.endsWith("/sessions") && init?.method === "POST") {
    const sessionId = `fixture-${++created}`;
    const createdNow = Date.now();
    const summary = { sessionId, createdAt: createdNow, updatedAt: createdNow, running: false, blank: true };
    fixtureSessions.push(summary);
    const data = JSON.stringify({ type: "api-session/added", revision: ++directoryRevision, summary });
    for (const source of directorySources) queueMicrotask(() => { if (directorySources.has(source)) source.onmessage?.(new MessageEvent("message", { data })); });
    return new Response(JSON.stringify({ sessionId }), { status: 201, headers: { "Content-Type": "application/json" } });
  }
  const approvalId = /\/approvals\/([^/]+)\/decision/.exec(url)?.[1] ?? "approval";
  const payload = url.endsWith("/sessions")
    ? { revision: directoryRevision, sessions: [...fixtureSessions].sort(compareDirectoryEntries) }
    : url.includes("/decision")
      ? { id: approvalId, outcome: body.outcome }
      : { accepted: true };
  return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
};
const root = document.getElementById("root");
// ?scenario=queue 单独展示受控待发队列；其余场景渲染完整工作区（default/result/multi-approval/streaming/welcome/failed）。
if (root) createRoot(root).render(scenario === "queue" ? <QueueScenario /> : <App />);
