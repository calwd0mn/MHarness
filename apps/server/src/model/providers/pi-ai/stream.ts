import { isContextOverflow } from "@earendil-works/pi-ai";
import type { AssistantMessage, AssistantMessageEvent, Usage as PiUsage } from "@earendil-works/pi-ai";
import { LlmError, type LlmErrorCode, type LlmFinishReason, type StreamChunk } from "../../adapter.ts";

interface ToolCallBuffer {
  id: string;
  name: string;
  bufferedDeltas: string[];
}

function isValidUsage(usage: PiUsage | undefined): usage is PiUsage {
  return usage !== undefined
    && Number.isSafeInteger(usage.input) && usage.input >= 0
    && Number.isSafeInteger(usage.output) && usage.output >= 0;
}

function hasNonZeroUsage(usage: PiUsage | undefined): usage is PiUsage {
  return isValidUsage(usage) && (usage.input > 0 || usage.output > 0);
}

function isContextOverflowText(message: string): boolean {
  return /\b(?:context_length_exceeded|context_window_exceeded)\b/i.test(message)
    || /\binput tokens? exceed(?:s|ed)? the limit\b/i.test(message)
    || /\bmaximum context length\b[\s\S]*\b(?:exceeded|requested)\b/i.test(message)
    || /\bprompt is too long\b/i.test(message);
}

/**
 * 判断事件是否来自远端流输出（排除 pi-ai 本地同步发出的初始 `start` 事件）。
 * @param event - pi-ai 助手消息流事件。
 * @returns 来自远端返回 true，本地 `start` 返回 false。
 */
export function isRemoteStreamEvent(event: AssistantMessageEvent): boolean {
  return event.type !== "start";
}

/**
 * 将 pi-ai 压平后的错误文本归类为 MHarness 的稳定错误码。
 * @param message - pi-ai 报告的原始错误信息。
 * @returns 归类后的非取消错误码。
 */
export function classifyPiAiError(message: string): Exclude<LlmErrorCode, "ABORTED"> {
  if (isContextOverflowText(message)) return "CONTEXT_WINDOW_EXCEEDED";
  if (/\b429\b|rate.?limit|too many requests/i.test(message)) return "RATE_LIMIT";
  if (/(?:^|\b(?:http|status|code|error)\s*[:=]?\s*)(?:401|403)\b|\b(?:unauthorized|invalid api key|authentication failed|forbidden)\b/i.test(message)) {
    return "AUTH";
  }
  if (/\btime(?:d)?\s*out\b|timeout|\bETIMEDOUT\b/i.test(message)) return "TIMEOUT";
  if (
    /stream ended (?:before|without)\b/i.test(message)
    || /\b(?:network|connection|socket|fetch)\b|\bECONN[A-Z]+\b|\b(?:EPIPE|ENOTFOUND|EAI_AGAIN)\b/i.test(message)
    || /\b(?:other side closed|HTTP2 request did not get a response|WebSocket closed unexpectedly)\b/i.test(message)
    // undici 与 Node 流层在连接中途断开时常仅暴露裸词，pi-ai 压平了原始 cause。
    || /\bterminated\b|premature close/i.test(message)
  ) {
    return "TRANSPORT";
  }
  return "UNKNOWN";
}

/**
 * 将 pi-ai 终态助手消息映射为 MHarness 的 `LlmFinishReason`。
 * @param message - `done` 或 `error` 事件携带的助手消息。
 * @param contextWindow - 可选模型上下文窗口，用于识别静默超限与零输出截断超限。
 * @returns 归一化后的终态原因（不含原始错误文本）。
 */
export function mapStopReason(message: AssistantMessage, contextWindow?: number): LlmFinishReason {
  const overflow = isContextOverflow(message, contextWindow)
    || (message.stopReason === "error"
      && message.errorMessage !== undefined
      && isContextOverflowText(message.errorMessage));
  if (overflow) {
    return new LlmError("CONTEXT_WINDOW_EXCEEDED").toFinishReason();
  }

  switch (message.stopReason) {
    case "stop":
      if (message.content.length === 0) {
        return new LlmError("EMPTY_RESPONSE").toFinishReason();
      }
      return { kind: "stop" };
    case "length":
      return { kind: "max-tokens" };
    case "toolUse":
      return { kind: "tool-calls" };
    case "aborted":
      return { kind: "aborted" };
    case "pending":
    case "deferred":
      return new LlmError("UNKNOWN").toFinishReason();
    case "error": {
      const text = message.errorMessage ?? "pi-ai stream error";
      return new LlmError(classifyPiAiError(text)).toFinishReason();
    }
  }
}

function extractPartialToolMeta(partial: AssistantMessage, contentIndex: number): { id: string; name: string } {
  const block = partial.content[contentIndex];
  if (block?.type === "toolCall") {
    return { id: block.id, name: block.name };
  }
  return { id: "", name: "" };
}

function buildTerminalCause(message: AssistantMessage): Error {
  return new Error(message.errorMessage ?? `pi-ai terminal "${message.stopReason}" for model "${message.model}"`);
}

/**
 * 将 pi-ai 异步事件流翻译为满足 `BlockAssembler` 约束的 MHarness `StreamChunk` 流。
 *
 * 正常终态会先产出合法的 `usage` 再产出 `finish`；失败与取消统一抛出携带原始 `cause` 的 `LlmError`，
 * 以便 `LlmRuntime` 同步触发 `onAdapterError` 并向调用方交付仅含安全固定文案的终态。
 * @param events - 单次请求的 pi-ai 事件流。
 * @param contextWindow - 可选模型上下文窗口，用于超限判定。
 * @param callerSignal - 调用方取消信号；已中止时任何终态均归类为 `ABORTED`。
 * @returns 统一的 `StreamChunk` 异步生成器。
 * @throws 发生业务/协议/传输错误、取消或流未收到终态即关闭时抛出 `LlmError`。
 */
export async function* toStreamChunks(
  events: AsyncIterable<AssistantMessageEvent>,
  contextWindow?: number,
  callerSignal?: AbortSignal,
): AsyncGenerator<StreamChunk> {
  const toolBuffers = new Map<number, ToolCallBuffer>();

  for await (const event of events) {
    switch (event.type) {
      case "start":
        break;
      case "text_start":
        yield { type: "block-start", index: event.contentIndex, blockType: "text" };
        break;
      case "text_delta":
        yield { type: "text-delta", index: event.contentIndex, text: event.delta };
        break;
      case "text_end":
        yield { type: "block-end", index: event.contentIndex, block: { type: "text", text: event.content } };
        break;
      case "thinking_start":
        yield { type: "block-start", index: event.contentIndex, blockType: "reasoning" };
        break;
      case "thinking_delta":
        yield { type: "reasoning-delta", index: event.contentIndex, text: event.delta };
        break;
      case "thinking_end":
        yield { type: "block-end", index: event.contentIndex, block: { type: "reasoning", text: event.content } };
        break;
      case "toolcall_start": {
        const meta = extractPartialToolMeta(event.partial, event.contentIndex);
        toolBuffers.set(event.contentIndex, { id: meta.id, name: meta.name, bufferedDeltas: [] });
        yield { type: "block-start", index: event.contentIndex, blockType: "tool-call" };
        break;
      }
      case "toolcall_delta": {
        const meta = extractPartialToolMeta(event.partial, event.contentIndex);
        let state = toolBuffers.get(event.contentIndex);
        if (!state) {
          state = { id: meta.id, name: meta.name, bufferedDeltas: [] };
          toolBuffers.set(event.contentIndex, state);
        } else {
          if (!state.id && meta.id) state.id = meta.id;
          if (!state.name && meta.name) state.name = meta.name;
        }
        // BlockAssembler 要求 tool-call-delta 的 id 与 name 均非空；未就绪前先缓冲，避免误报 PROTOCOL。
        if (!state.id || !state.name) {
          state.bufferedDeltas.push(event.delta);
          break;
        }
        if (state.bufferedDeltas.length > 0) {
          const flushed = state.bufferedDeltas.join("") + event.delta;
          state.bufferedDeltas = [];
          yield {
            type: "tool-call-delta",
            index: event.contentIndex,
            id: state.id,
            name: state.name,
            argumentsDelta: flushed,
          };
        } else {
          yield {
            type: "tool-call-delta",
            index: event.contentIndex,
            id: state.id,
            name: state.name,
            argumentsDelta: event.delta,
          };
        }
        break;
      }
      case "toolcall_end": {
        const state = toolBuffers.get(event.contentIndex);
        toolBuffers.delete(event.contentIndex);
        if (state && state.bufferedDeltas.length > 0 && event.toolCall.id && event.toolCall.name) {
          yield {
            type: "tool-call-delta",
            index: event.contentIndex,
            id: event.toolCall.id,
            name: event.toolCall.name,
            argumentsDelta: state.bufferedDeltas.join(""),
          };
        }
        yield {
          type: "block-end",
          index: event.contentIndex,
          block: {
            type: "tool-call",
            id: event.toolCall.id,
            name: event.toolCall.name,
            arguments: JSON.stringify(event.toolCall.arguments ?? {}),
          },
        };
        break;
      }
      case "done": {
        const message = event.message;
        if (callerSignal?.aborted) {
          throw new LlmError("ABORTED", {}, { cause: callerSignal.reason });
        }
        const reason = mapStopReason(message, contextWindow);
        if (reason.kind === "aborted") {
          throw new LlmError("ABORTED", {}, { cause: buildTerminalCause(message) });
        }
        if (reason.kind === "error") {
          // 失败终态忽略 SDK 默认零用量，仅保留真实非零用量用于诊断。
          if (hasNonZeroUsage(message.usage)) {
            yield { type: "usage", usage: { inputTokens: message.usage.input, outputTokens: message.usage.output } };
          }
          throw new LlmError(reason.failure.code, {}, { cause: buildTerminalCause(message) });
        }
        if (isValidUsage(message.usage)) {
          yield { type: "usage", usage: { inputTokens: message.usage.input, outputTokens: message.usage.output } };
        }
        yield { type: "finish", reason };
        return;
      }
      case "error": {
        const message = event.error;
        if (callerSignal?.aborted || message.stopReason === "aborted") {
          throw new LlmError("ABORTED", {}, { cause: callerSignal?.aborted ? callerSignal.reason : buildTerminalCause(message) });
        }
        const reason = mapStopReason(message, contextWindow);
        if (reason.kind === "aborted") {
          throw new LlmError("ABORTED", {}, { cause: buildTerminalCause(message) });
        }
        if (hasNonZeroUsage(message.usage)) {
          yield { type: "usage", usage: { inputTokens: message.usage.input, outputTokens: message.usage.output } };
        }
        if (reason.kind === "error") {
          throw new LlmError(reason.failure.code, {}, { cause: buildTerminalCause(message) });
        }
        throw new LlmError("UNKNOWN", {}, { cause: buildTerminalCause(message) });
      }
    }
  }

  if (callerSignal?.aborted) {
    throw new LlmError("ABORTED", {}, { cause: callerSignal.reason });
  }
  throw new LlmError("STREAM_CLOSED");
}
