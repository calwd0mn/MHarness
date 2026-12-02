import type { FileBlock, ImageBlock, RawSessionEventFrame } from "@mharness/session/contracts";
import { extractAttachmentBlocks } from "./attachments.ts";
import type { FollowState } from "./follow-controller.ts";

export type Message = {
  key: string;
  order: number;
  role: string;
  text: string;
  note?: string;
  reasoning?: string;
  attachments?: readonly (ImageBlock | FileBlock)[];
};
type CommandState = "ongoing" | "done" | "warning" | "error";
type CommandCard = { id: string; order: number; name: string; args?: string; result: string; summary?: string; state: CommandState };

/**
 * 从已安装的共享日志投影命令卡；继承记录缺少结果时不推断仍在执行，纯空白结果使用结局默认文本。
 * @param state - 当前订阅窗口及继承边界。
 * @returns 以运行记录顺序排列的独立命令卡。
 */
export function commandCards(state: FollowState): CommandCard[] {
  const cards = new Map<string, CommandCard>();
  const settled = new Set<string>();
  const compactionResult = {
    succeeded: { result: "已压缩", state: "done" as const },
    failed: { result: "压缩失败", state: "error" as const },
    cancelled: { result: "压缩已取消", state: "warning" as const },
    interrupted: { result: "压缩已中断", state: "warning" as const },
  };
  for (const { event } of state.records) {
    if (event.type === "command/run") {
      const inherited = event.seq < state.inheritedEventCount;
      cards.set(event.data.commandId, {
        id: event.data.commandId,
        order: event.seq,
        name: event.data.name,
        args: event.data.args,
        result: inherited ? "结果未记录" : state.status === "ready" ? "执行中" : "结果未知",
        state: inherited ? "warning" : state.status === "ready" ? "ongoing" : "warning",
      });
    } else if (event.type === "command/done") {
      const card = cards.get(event.data.commandId);
      if (card) {
        card.result = event.data.text?.trim() ? event.data.text : (event.data.kind === "success" ? "已完成" : "执行失败");
        card.state = event.data.kind === "success" ? "done" : "error";
        settled.add(event.data.commandId);
      }
    } else if (event.type === "compaction/summary" && event.data.sourceCommandId) {
      const card = cards.get(event.data.sourceCommandId);
      if (card) card.summary = event.data.summary;
    } else if (event.type === "compaction/end" && event.data.sourceCommandId) {
      const card = cards.get(event.data.sourceCommandId);
      if (card && !settled.has(event.data.sourceCommandId)) {
        const mapped = compactionResult[event.data.status];
        card.result = mapped.result;
        card.state = mapped.state;
      }
    }
  }
  return [...cards.values()];
}
/** 根据原始事件和实时草稿构造消息；结算等待期间仅显示草稿。
 * @param state - 当前订阅已安装的事件窗口与活动草稿。
 * @returns 按事件顺序排列的消息；key 用于草稿和正式消息的节点交接，order 用于与工具卡片合并。
 */
export function messages(state: FollowState): Message[] {
  const result: Message[] = [];
  for (const { event } of state.records) {
    if (event.type === "turn/end" && event.data.reason.kind === "error")
      result.push({
        key: `event-${event.seq}`,
        order: event.seq,
        role: "系统",
        text: `本轮失败：${event.data.reason.error.message}`,
      });
    if (
      event.type === "user/message" &&
      event.data.source.kind === "user" &&
      event.surfaceOp === "append"
    ) {
      const attachments = extractAttachmentBlocks(event.data.content);
      result.push({
        key: `event-${event.seq}`,
        order: event.seq,
        role: "你",
        text: event.data.content
          .flatMap((block) => block.type === "text" ? [block.text] : [])
          .join(""),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    }
    if (
      (event.type === "assistant/message" ||
        event.type === "assistant/attempt") &&
      state.draft?.pendingSeq !== undefined &&
      event.seq === state.draft.pendingSeq
    )
      continue;
    if (event.type === "assistant/message") {
      const text = event.data.message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      const reasoning = event.data.message.content.filter((block) => block.type === "reasoning").map((block) => block.text).join("");
      if (text || reasoning)
        result.push({
          key: state.settledNodeIds[event.seq] ?? `event-${event.seq}`,
          order: event.seq,
          role: "助手",
          text,
          reasoning,
        });
    }
    if (event.type === "assistant/attempt" && !event.data.text)
      result.push({
        key: state.settledNodeIds[event.seq] ?? `event-${event.seq}`,
        order: event.seq,
        role: "系统",
        text: event.data.outcome === "cancelled" ? "助手尝试已取消" : event.data.outcome === "truncated" ? "助手尝试已截断" : "助手尝试失败",
      });
    if (event.type === "assistant/attempt" && event.data.text)
      result.push({
        key: state.settledNodeIds[event.seq] ?? `event-${event.seq}`,
        order: event.seq,
        role: "助手",
        text: event.data.text,
        note: event.data.outcome === "cancelled" ? "已取消" : event.data.outcome === "truncated" ? "已截断" : "失败",
      });
  }
  if (state.draft) {
    const draft = state.draft;
    // 优先读取 FollowController 增量维护的正文与推理；旧结构（仅 chunks）回退为扫描。
    const text = typeof draft.text === "string"
      ? draft.text
      : draft.chunks.filter((chunk) => chunk.type === "text").map((chunk) => chunk.delta).join("");
    const reasoning = typeof draft.reasoning === "string"
      ? draft.reasoning
      : draft.chunks.filter((chunk) => chunk.type === "reasoning").map((chunk) => chunk.delta).join("");
    if (text || reasoning)
      result.push({
        key: state.draft.nodeId,
        order: state.records.length,
        role: "助手",
        text,
        note: "正在生成",
        reasoning,
      });
  }
  return result;
}
const turnEndLabels = {
  completed: "已完成",
  aborted: "已取消",
  blocked: "已阻塞",
  "max-tokens": "已达上限",
  interrupted: "已中断",
} as const;

/** 从最新轮次事件派生当前自然中文状态。 */
export function lastTurn(
  records: readonly RawSessionEventFrame[],
): string | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const event = records[i].event;
    if (event.type === "turn/end") {
      return event.data.reason.kind === "error"
        ? `失败：${event.data.reason.error.message}`
        : turnEndLabels[event.data.reason.kind];
    }
    if (event.type === "turn/start") return "正在处理";
  }
}

/** 判断自有事件末尾（seq >= inheritedEventCount）是否存在尚未被 turn/end 闭合的 turn/start。 */
export function hasActiveTurn(records: readonly RawSessionEventFrame[], inheritedEventCount = 0): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const event = records[i].event;
    if (event.seq < inheritedEventCount) return false;
    if (event.type === "turn/end") return false;
    if (event.type === "turn/start") return true;
  }
  return false;
}

/**
 * 返回自有事件末尾尚未闭合的 Turn 编号与开始时间；继承前缀或已闭合时返回 undefined。
 * @param records - 当前窗口原始事件。
 * @param inheritedEventCount - fork 继承前缀长度。
 */
export function activeTurnInfo(
  records: readonly RawSessionEventFrame[],
  inheritedEventCount = 0,
): { turn: number; time: number } | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const event = records[i].event;
    if (event.seq < inheritedEventCount) return undefined;
    if (event.type === "turn/end") return undefined;
    if (event.type === "turn/start") return { turn: event.data.turn, time: event.time };
  }
  return undefined;
}

const MIN_EPOCH_MS = 1_000_000_000_000;
const MAX_FUTURE_SKEW_MS = 60_000;
const MAX_AGE_MS = 86_400_000;

/**
 * 解析 Turn 起点：真实近期毫秒时间戳直接沿用；合成小整数、明显超前或过期的时间回退到本窗口首次观察时间。
 * @param eventTime - turn/start 事件时间。
 * @param observedAtMs - 本窗口首次观察到该 Turn 的本地时间。
 * @param nowMs - 当前本地时间。
 */
export function resolveTurnStartEpochMs(eventTime: number | undefined, observedAtMs: number, nowMs: number): number {
  if (
    typeof eventTime === "number" &&
    Number.isFinite(eventTime) &&
    eventTime >= MIN_EPOCH_MS &&
    eventTime <= nowMs + MAX_FUTURE_SKEW_MS &&
    nowMs - eventTime <= MAX_AGE_MS
  )
    return eventTime;
  return observedAtMs;
}

/** 将毫秒耗时格式化为自然中文（不足一分钟仅显示秒）。 */
export function formatElapsedDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
}

/**
 * 精确无死锁判定当前选中会话是否处于运行态（含活动 Turn 与有界压缩）。
 * 断线失败、跨会话切换、fork 继承前缀或重启孤儿 accepted 态均不会锁死发送入口。
 */
export function isSessionTurnRunning(input: {
  selected: string | null;
  directoryRunning?: boolean;
  state: Pick<FollowState, "sessionId" | "status" | "records" | "inheritedEventCount">;
  isCompacting: boolean;
  submissionStatus?: string;
  confirmedRecord?: boolean;
}): boolean {
  if (input.selected === null) return false;
  if (input.directoryRunning === true) return true;
  const matched = input.state.sessionId === input.selected;
  const activeTurn = matched && input.state.status === "ready" && hasActiveTurn(input.state.records, input.state.inheritedEventCount);
  if (activeTurn) return true;
  if (input.isCompacting) return true;
  if (input.submissionStatus === "accepted" && !input.confirmedRecord) {
    const restartOrphan = matched && input.state.status === "ready" && !activeTurn && input.directoryRunning === false;
    const failedDisconnect = matched && input.state.status === "failed" && !input.directoryRunning;
    if (!restartOrphan && !failedDisconnect) return true;
  }
  return false;
}
