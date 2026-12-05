import { AssistantStreamAccumulator } from "@mharness/session/contracts";
import type { SessionAppendInput } from "@mharness/session/server";
export { AssistantStreamAccumulator, expandAssistantStream } from "@mharness/session/contracts";
export type { AssistantStreamRecord, TimedStreamChunk } from "@mharness/session/contracts";
import { isLlmFinishReason, LlmError, type LlmFinishReason } from "../model/adapter.ts";

import type { StreamBlock, StreamChunk } from "../model/stream-types.ts";

type MutableBlock = { type: "text" | "reasoning"; text: string } | { type: "tool-call"; id: string; name: string; arguments: string };
type BlockState = { block: MutableBlock; closed: boolean };
type ProtocolState = { type: StreamBlock["type"]; closed: boolean; id: string; name: string };

/** 校验一次模型请求的块协议，保留已关闭块的过滤语义。 */
export class StreamProtocolValidator {
  readonly #blocks = new Map<number, ProtocolState>();

  /**
   * 校验分片并更新协议状态；重复开块始终报错，已关闭块的其他后续分片被忽略。
   * @param chunk - 本次接收的模型分片。
   * @returns 可接收时返回 accept，已关闭块的后续分片返回 ignore-closed。
   * @throws 分片或内容块协议无效时抛出 PROTOCOL。
   */
  validate(chunk: StreamChunk): "accept" | "ignore-closed" {
    if (!chunk || typeof chunk !== "object") throw new LlmError("PROTOCOL");
    if (chunk.type === "usage") {
      if (!chunk.usage || !Number.isSafeInteger(chunk.usage.inputTokens) || chunk.usage.inputTokens < 0 || !Number.isSafeInteger(chunk.usage.outputTokens) || chunk.usage.outputTokens < 0) throw new LlmError("PROTOCOL");
      return "accept";
    }
    if (chunk.type === "finish") {
      if (!isLlmFinishReason(chunk.reason)) throw new LlmError("PROTOCOL");
      return "accept";
    }
    if (!validIndex(chunk.index)) throw new LlmError("PROTOCOL");
    const state = this.#blocks.get(chunk.index);
    if (chunk.type === "block-start") {
      if (state || (chunk.blockType !== "text" && chunk.blockType !== "reasoning" && chunk.blockType !== "tool-call")) throw new LlmError("PROTOCOL");
      this.#blocks.set(chunk.index, { type: chunk.blockType, closed: false, id: "", name: "" });
      return "accept";
    }
    if (!state) throw new LlmError("PROTOCOL");
    if (state.closed) return "ignore-closed";
    if (chunk.type === "block-end") {
      if (!chunk.block || chunk.block.type !== state.type) throw new LlmError("PROTOCOL");
      if (chunk.block.type === "tool-call") {
        if ((state.id && state.id !== chunk.block.id) || (state.name && state.name !== chunk.block.name) ||
            typeof chunk.block.id !== "string" || typeof chunk.block.name !== "string" || typeof chunk.block.arguments !== "string") throw new LlmError("PROTOCOL");
      } else if (typeof chunk.block.text !== "string") throw new LlmError("PROTOCOL");
      state.closed = true;
      return "accept";
    }
    if (chunk.type === "tool-call-delta") {
      if (state.type !== "tool-call" || typeof chunk.argumentsDelta !== "string" ||
          (chunk.id !== undefined && typeof chunk.id !== "string") || (chunk.name !== undefined && typeof chunk.name !== "string")) throw new LlmError("PROTOCOL");
      if ((!state.id && !chunk.id) || (!state.name && !chunk.name)) throw new LlmError("PROTOCOL");
      if ((chunk.id !== undefined && state.id && chunk.id !== state.id) ||
          (chunk.name !== undefined && state.name && chunk.name !== state.name)) throw new LlmError("PROTOCOL");
      if (chunk.id !== undefined) state.id = chunk.id;
      if (chunk.name !== undefined) state.name = chunk.name;
      return "accept";
    }
    if ((chunk.type !== "text-delta" && chunk.type !== "reasoning-delta") || typeof chunk.text !== "string" ||
        state.type !== (chunk.type === "text-delta" ? "text" : "reasoning")) throw new LlmError("PROTOCOL");
    return "accept";
  }
}

/** 按首次出现顺序组装内容；未开块的增量可自动建块，首次关闭确定最终值。 */
export class BlockAssembler {
  readonly #blocks = new Map<number, BlockState>();
  usage?: { inputTokens: number; outputTokens: number };
  finish?: LlmFinishReason;

  /**
   * 接收一个分片；已关闭块的后续分片以及类型不匹配的增量被忽略。
   * @param chunk - 本次接收的模型分片；需要严格协议检查的调用方应先使用校验器。
   */
  push(chunk: StreamChunk): void {
    if (chunk.type === "usage") { this.usage = { ...chunk.usage }; return; }
    if (chunk.type === "finish") { this.finish = chunk.reason; return; }
    let state = this.#blocks.get(chunk.index);
    if (state?.closed) return;
    if (chunk.type === "block-start") {
      if (!state) this.#blocks.set(chunk.index, { closed: false, block: chunk.blockType === "tool-call"
        ? { type: "tool-call", id: "", name: "", arguments: "" }
        : { type: chunk.blockType, text: "" } });
      return;
    }
    if (chunk.type === "block-end") {
      if (!state) this.#blocks.set(chunk.index, { block: { ...chunk.block }, closed: true });
      else { state.block = { ...chunk.block }; state.closed = true; }
      return;
    }
    if (!state) {
      const block: MutableBlock = chunk.type === "tool-call-delta"
        ? { type: "tool-call", id: "", name: "", arguments: "" }
        : { type: chunk.type === "text-delta" ? "text" : "reasoning", text: "" };
      state = { block, closed: false };
      this.#blocks.set(chunk.index, state);
    }
    if (chunk.type === "tool-call-delta") {
      if (state.block.type !== "tool-call") return;
      if (chunk.id !== undefined) state.block.id = chunk.id;
      if (chunk.name !== undefined) state.block.name = chunk.name;
      state.block.arguments += chunk.argumentsDelta;
    } else if (state.block.type === (chunk.type === "text-delta" ? "text" : "reasoning")) {
      state.block.text += chunk.text;
    }
  }

  /** 已组装内容，按块首次出现顺序返回独立副本。 */
  get content(): StreamBlock[] { return [...this.#blocks.values()].map(({ block }) => ({ ...block })); }
  /** 工具块是否均已关闭、具有非空标识和名称，且标识互不重复。 */
  get completeTools(): boolean {
    const tools = [...this.#blocks.values()].filter((state) => state.block.type === "tool-call");
    const ids = tools.map(({ block }) => block.type === "tool-call" ? block.id : "");
    return tools.length > 0 && new Set(ids).size === ids.length && tools.every(({ block, closed }) =>
      closed && block.type === "tool-call" && Boolean(block.id && block.name));
  }
}

function validIndex(index: unknown): index is number {
  return Number.isSafeInteger(index) && (index as number) >= 0 && !Object.is(index, -0);
}
/** 一次模型请求的内部观察帧；展示序号由观察层分配。 */
export type AssistantStreamFrame =
  | { type: "assistant/start"; attemptId: string; turn: number; step: number }
  | { type: "assistant/chunk"; attemptId: string; time: number; chunk: StreamChunk }
  | { type: "assistant/end"; attemptId: string; turn: number; step: number;
      outcome: { kind: "committed"; eventType: "assistant/message" | "assistant/attempt"; seq: number } | { kind: "abandoned" } };

/** 管理一次请求的聚合和发布；每个已开始的实例最多发布一个结束帧。 */
export class AssistantStreamAttempt {
  readonly #accumulator = new AssistantStreamAccumulator();
  readonly #assembler = new BlockAssembler();
  readonly #validator = new StreamProtocolValidator();
  #started = false;
  #ended = false;

  /**
   * 创建独立请求尝试，调用方在取得流并检查取消后启动发布。
   * @param attemptId - 当前 Agent 生命周期内唯一的标识。
   * @param turn - 所属 Turn。
   * @param step - 所属 Step。
   * @param publish - 同步发布内部观察帧的函数。
   */
  constructor(readonly attemptId: string, readonly turn: number, readonly step: number,
    readonly publish: (frame: AssistantStreamFrame) => void) {}

  /** 按首次出现顺序返回内容块的独立副本，工具参数保留原始字符串。 */
  get content(): StreamBlock[] { return this.#assembler.content; }
  /** 返回工具调用块的独立副本，参数保留原始字符串。 */
  get toolCalls(): Extract<StreamBlock, { type: "tool-call" }>[] {
    return this.content.filter((part): part is Extract<StreamBlock, { type: "tool-call" }> => part.type === "tool-call");
  }
  /** 返回所有文本块拼接后的内容。 */
  get text(): string { return this.content.flatMap(part => part.type === "text" ? [part.text] : []).join(""); }
  /** 返回最近一次用量的独立副本。 */
  get usage(): { inputTokens: number; outputTokens: number } | undefined {
    const usage = this.#assembler.usage;
    return usage ? { ...usage } : undefined;
  }
  /** 返回最近一次结束原因。 */
  get finish(): LlmFinishReason | undefined { return this.#assembler.finish; }
  /** 返回工具块是否完整且标识唯一。 */
  get completeTools(): boolean { return this.#assembler.completeTools; }
  /** 返回独立冻结的诊断流快照，单片可能未通过协议校验。 */
  get stream(): Extract<SessionAppendInput, { type: "assistant/attempt" }>["data"]["stream"] { return this.#accumulator.snapshot(); }

  /** 发布开始帧。 */
  start(): void {
    if (this.#started || this.#ended) throw new Error("Attempt 已开始或结束");
    this.#started = true;
    this.publish({ type: "assistant/start", attemptId: this.attemptId, turn: this.turn, step: this.step });
  }

  /**
   * 将同一分片快照写入记录和组装器，校验通过后发布。
   * @param chunk - 本次模型流分片。
   * @throws 内容块协议无效时抛出 LlmError；可安全记录的分片仍保留在诊断流中。
   */
  push(chunk: StreamChunk): void {
    if (!this.#started || this.#ended) throw new Error("Attempt 不在发布中");
    let timed: { time: number; chunk: StreamChunk };
    try { timed = this.#accumulator.push(chunk); }
    catch { throw new LlmError("PROTOCOL"); }
    const snapshot = timed.chunk;
    if (this.#validator.validate(snapshot) === "ignore-closed") return;
    this.#assembler.push(snapshot);
    this.publish({ type: "assistant/chunk", attemptId: this.attemptId, time: timed.time, chunk: snapshot });
  }

  /**
   * 异步等待结算事件落盘提交；提交确认后置位结束并发布引用该事件的结束帧。
   * @param persist - 异步提交并返回结算事件引用的操作。
   * @returns 已提交的结算事件引用。
   * @throws 不在发布中或提交失败时拒绝；失败时不置位结束，由调用方在收尾时执行 abandon。
   */
  async commit<T extends { type: "assistant/message" | "assistant/attempt"; seq: number }>(
    persist: () => Promise<T>,
  ): Promise<T> {
    if (!this.#started || this.#ended) throw new Error("Attempt 不在发布中");
    const event = await persist();
    this.#ended = true;
    this.publish({ type: "assistant/end", attemptId: this.attemptId, turn: this.turn, step: this.step,
      outcome: { kind: "committed", eventType: event.type, seq: event.seq } });
    return event;
  }

  /** 已开始但未结算时发布一次 abandoned；未开始或已结束时无操作。 */
  abandon(): void {
    if (!this.#started || this.#ended) return;
    this.#ended = true;
    this.publish({ type: "assistant/end", attemptId: this.attemptId, turn: this.turn, step: this.step,
      outcome: { kind: "abandoned" } });
  }
}
