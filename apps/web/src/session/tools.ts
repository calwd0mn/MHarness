import type { RawSessionEventFrame } from "@mharness/session/contracts";

type Event = RawSessionEventFrame["event"];
type Operation = Extract<Event, { type: "tool/operation" }>;
type Result = Extract<Event, { type: "tool/result" }>;
type Asked = Extract<Event, { type: "approval/asked" }>;
type Decided = Extract<Event, { type: "approval/decided" }>;

/** 工具卡片聚合的已记录事实；标识在同一会话内由轮次、步骤和调用编号组成。 */
export interface ToolView {
  key: string; order: number; turn: number; step: number; callId: string; name: string; rawArguments: string;
  status: string; operationId?: string; version?: string; validatedArgs?: Operation["data"]["validatedArgs"];
  result?: Result["data"]; approval?: Asked["data"]; decision?: Decided["data"]["outcome"];
}

/** 从完整原始事件窗口派生工具事实，重复调用不跨步骤配对。
 * @param records - 当前会话按序接收的原始事件窗口。
 * @returns 按首次调用顺序排列的独立卡片；替换结果不改变历史展示，未开始恢复结果可依据声明建卡。
 */
export function projectTools(records: readonly RawSessionEventFrame[]): ToolView[] {
  const tools = new Map<string, ToolView>();
  const declarations = new Map<string, ToolView>();
  const key = (turn: number, step: number, callId: string) => JSON.stringify([turn, step, callId]);
  for (const { event } of records) {
    if (event.type === "assistant/message") {
      for (const block of event.data.message.content) if (block.type === "tool-call") {
        const id = key(event.data.turn, event.data.step, block.id);
        declarations.set(id, { key: id, order: event.seq, turn: event.data.turn, step: event.data.step, callId: block.id, name: block.name, rawArguments: block.arguments, status: "准备调用" });
      }
    } else if (event.type === "tool/call") {
      const id = key(event.data.turn, event.data.step, event.data.callId);
      const previous = tools.get(id);
      tools.set(id, { ...previous, key: id, order: event.seq, turn: event.data.turn, step: event.data.step, callId: event.data.callId, name: event.data.name, rawArguments: event.data.arguments, status: "准备调用" });
    } else if (event.type === "tool/operation") {
      const tool = tools.get(key(event.data.turn, event.data.step, event.data.callId));
      if (tool) Object.assign(tool, { operationId: event.data.operationId, version: event.data.toolVersion, validatedArgs: event.data.validatedArgs, status: "已校验" });
    } else if (event.type === "approval/asked") {
      const tool = [...tools.values()].find((item) => item.operationId === event.data.operationId);
      if (tool) Object.assign(tool, { approval: event.data, status: "等待审批" });
    } else if (event.type === "approval/decided") {
      const tool = [...tools.values()].find((item) => item.approval?.id === event.data.id);
      if (tool) Object.assign(tool, { decision: event.data.outcome, status: event.data.outcome === "allowed-once" ? "等待结果" : "审批已结束" });
    } else if (event.type === "tool/result") {
      if (event.surfaceOp !== "append") continue;
      const id = key(event.data.turn, event.data.step, event.data.message.source.callId);
      let tool = tools.get(id);
      if (!tool && event.data.error?.code === "TOOL_NOT_STARTED") {
        tool = declarations.get(id);
        if (tool) tools.set(id, tool);
      }
      if (tool) {
        const code = event.data.error?.code;
        const status = code === "TOOL_NOT_STARTED" ? "未开始" : code === "TOOL_OUTCOME_UNKNOWN" ? "结果未确认" : code?.includes("TIMEOUT") ? "超时" : code?.includes("CANCEL") || code?.includes("ABORT") ? "已取消" : event.data.message.content[0].isError ? "失败" : "成功";
        Object.assign(tool, { result: event.data, status });
      }
    } else if (event.type === "turn/end") {
      for (const tool of tools.values()) if (tool.turn === event.data.turn && tool.approval && !tool.decision && !tool.result) tool.status = "审批已失效";
    }
  }
  return [...tools.values()];
}

export type ToolDisplayState = "ongoing" | "done" | "warning" | "error";

export interface ToolDisplayStatus {
  label: string;
  state: ToolDisplayState;
}

/** 零 React/DOM 依赖的审批请求快照，与 `useApprovals` 返回的 `ApprovalRequestState` 结构兼容。 */
export type ApprovalRequestSnapshot =
  | { kind: "pending" | "unknown"; outcome: "allowed-once" | "rejected" }
  | { kind: "confirmed"; response: { kind: "decided"; outcome: string } | { kind: "inactive" } | { kind: "missing" } }
  | { kind: "closed" };

function firstNonEmptyLine(text: string | undefined): string {
  if (!text) return "";
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function truncateLine(text: string, maxLength = 120): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return normalized.slice(0, maxLength - 1) + "…";
}

function formatSummaryValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatArgsObjectSummary(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return "";
  return truncateLine(entries.map(([k, v]) => `${k}=${formatSummaryValue(v)}`).join(", "));
}

/** 将工具事实与可选本地审批请求快照映射为展示标签及状态点语义。
 * 权威事件（result / decision / turn/end 失效）始终优先于 HTTP 先行确认状态。
 */
export function resolveToolDisplayStatus(tool: ToolView, request?: ApprovalRequestSnapshot): ToolDisplayStatus {
  if (tool.result) {
    const code = tool.result.error?.code;
    if (code === "TOOL_NOT_STARTED") return { label: "未开始", state: "error" };
    if (code === "TOOL_OUTCOME_UNKNOWN") return { label: "结果未确认", state: "warning" };
    if (code?.includes("TIMEOUT")) return { label: "超时", state: "error" };
    if (code?.includes("CANCEL") || code?.includes("ABORT")) return { label: "已取消", state: "error" };
    if (tool.result.message.content[0]?.isError) return { label: "失败", state: "error" };
    return { label: "成功", state: "done" };
  }
  if (tool.decision) {
    if (tool.decision === "allowed-once") return { label: "已允许 · 等待结果", state: "ongoing" };
    if (tool.decision === "rejected") return { label: "已拒绝", state: "error" };
    return { label: "审批已结束", state: "warning" };
  }
  if (tool.status === "审批已失效") return { label: "审批已失效", state: "warning" };
  if (tool.approval && request) {
    if (request.kind === "confirmed") {
      if (request.response.kind === "decided") {
        if (request.response.outcome === "allowed-once") return { label: "已允许 · 等待结果", state: "ongoing" };
        if (request.response.outcome === "rejected") return { label: "已拒绝", state: "error" };
        return { label: "审批已结束", state: "warning" };
      }
      if (request.response.kind === "inactive") return { label: "审批已失效", state: "warning" };
      if (request.response.kind === "missing") return { label: "审批不存在", state: "error" };
    }
    if (request.kind === "closed") return { label: "审批已失效", state: "warning" };
  }
  if (tool.status === "等待审批") return { label: "等待审批", state: "warning" };
  if (tool.status === "准备调用" || tool.status === "已校验" || tool.status === "等待结果") {
    return { label: tool.status, state: "ongoing" };
  }
  if (tool.status === "成功") return { label: "成功", state: "done" };
  if (tool.status === "失败" || tool.status === "超时" || tool.status === "已取消" || tool.status === "未开始") {
    return { label: tool.status, state: "error" };
  }
  if (tool.status === "结果未确认" || tool.status === "审批已结束") {
    return { label: tool.status, state: "warning" };
  }
  return { label: tool.status, state: "ongoing" };
}

function readErrorMessage(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "message" in error && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return undefined;
}

/** 生成工具折叠行单行摘要：失败优先取错误首行，否则提取关键参数 key=value 摘要或回退截断原始参数。 */
export function formatToolSummary(tool: ToolView): string {
  if (tool.result && (tool.result.error || tool.result.message.content[0]?.isError)) {
    const errMsg = firstNonEmptyLine(readErrorMessage(tool.result.error));
    if (errMsg) return truncateLine(errMsg);
    const contentBlocks = tool.result.message.content[0]?.content ?? [];
    for (const block of contentBlocks) {
      if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
        const line = firstNonEmptyLine(block.text);
        if (line) return truncateLine(line);
      }
    }
    if (tool.result.error?.code) return truncateLine(tool.result.error.code);
  }
  if (tool.validatedArgs !== undefined) {
    const objSummary = formatArgsObjectSummary(tool.validatedArgs);
    if (objSummary !== null) return objSummary;
    return truncateLine(JSON.stringify(tool.validatedArgs));
  }
  if (tool.rawArguments) {
    try {
      const parsed: unknown = JSON.parse(tool.rawArguments);
      const objSummary = formatArgsObjectSummary(parsed);
      if (objSummary !== null) return objSummary;
    } catch {
      // 非 JSON 参数回退截断单行原文
    }
    return truncateLine(tool.rawArguments);
  }
  return "";
}

/** 格式化工具输入栏文本：优先 validatedArgs，否则尝试美化 rawArguments JSON，非 JSON 保留原文。 */
export function formatToolInput(tool: ToolView): string {
  if (tool.validatedArgs !== undefined) {
    return JSON.stringify(tool.validatedArgs, null, 2);
  }
  if (!tool.rawArguments) return "";
  try {
    return JSON.stringify(JSON.parse(tool.rawArguments), null, 2);
  } catch {
    return tool.rawArguments;
  }
}

/** 格式化工具输出栏文本：提取文本块内容，未知块以 JSON 字符串呈现，错误无文本时回退错误码与说明。 */
export function formatToolOutput(tool: ToolView): string {
  if (!tool.result) return "";
  const blocks = tool.result.message.content[0]?.content ?? [];
  const parts: string[] = [];
  for (const block of blocks) {
    if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
      parts.push(block.text);
    } else {
      parts.push(JSON.stringify(block, null, 2));
    }
  }
  const text = parts.join("\n");
  if (text.trim()) return text;
  if (tool.result.error) {
    const code = tool.result.error.code;
    const message = readErrorMessage(tool.result.error)?.trim();
    return message ? `${code}: ${message}` : code;
  }
  return "";
}

/** 按原顺序筛选当前会话所有活跃待审批工具项（不含已决、已有结果、turn/end 失效及本地已 confirmed/closed 项）。 */
export function selectPendingApprovals(
  tools: readonly ToolView[],
  sessionId: string | null,
  getRequest?: (session: string, approvalId: string, operationId: string) => ApprovalRequestSnapshot | undefined,
): ToolView[] {
  if (sessionId === null) return [];
  return tools.filter((tool) => {
    if (!tool.approval || !tool.operationId) return false;
    if (tool.decision || tool.result || tool.status === "审批已失效") return false;
    const req = getRequest?.(sessionId, tool.approval.id, tool.operationId);
    if (req && (req.kind === "confirmed" || req.kind === "closed")) return false;
    return true;
  });
}

/** 提取推理块摘要行：流式阶段取最新非空行，结算后取首行非空行，纯空白返回空串。 */
export function latestReasoningLine(reasoning: string, streaming: boolean): string {
  const lines = reasoning.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return "";
  return streaming ? lines[lines.length - 1] : lines[0];
}
