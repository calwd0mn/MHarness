import { snapshotSessionJson } from "@mharness/session/server";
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

/** 按绝对毫秒记录的模型分片。 */
export type TimedStreamChunk<T = unknown> = { time: number; chunk: T };
/** 可无损展开的单条分片或连续增量记录。 */
export type AssistantStreamRecord =
  | { type: "chunk"; time: number; chunk: StreamChunk }
  | { type: "text-chunks" | "reasoning-chunks"; time0: number; index: number; dt: number[]; texts: string[] }
  | { type: "tool-call-chunks"; time0: number; index: number; dt: number[]; id: string; name?: string; args: string[] };

function freezeJson<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

function keysMatch(value: object, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key)) && keys.every((key) => required.includes(key) || optional.includes(key));
}

function validIndex(index: unknown): index is number {
  return Number.isSafeInteger(index) && (index as number) >= 0 && !Object.is(index, -0);
}

/** 按接收时刻在线保存可无损展开的分片。 */
export class AssistantStreamAccumulator {
  readonly #prefix: AssistantStreamRecord[] = [];
  #tail?: AssistantStreamRecord;
  #lastTime = 0;

  /**
   * 保存分片的独立快照；不可无损表示为会话 JSON 的分片不会进入记录。
   * @param chunk - 调用方交付的模型分片。
   * @param time - 分片接收的绝对毫秒，默认使用当前时钟。
   * @returns 包含独立分片快照和接收时刻的记录。
   * @throws 分片或时间无法无损保存时抛出异常。
   */
  push(chunk: StreamChunk, time = Date.now()): TimedStreamChunk<StreamChunk> {
    if (!Number.isSafeInteger(time) || Object.is(time, -0)) throw new TypeError("无效的分片时间");
    const copy = freezeJson(snapshotSessionJson(chunk));
    const gap = time - this.#lastTime;
    const safeGap = Number.isSafeInteger(gap) && this.#lastTime + gap === time && !Object.is(gap, -0);
    const tail = this.#tail;
    if (copy !== null && typeof copy === "object" && (copy.type === "text-delta" || copy.type === "reasoning-delta") && validIndex(copy.index) &&
        typeof copy.text === "string" && keysMatch(copy, ["type", "index", "text"])) {
      const type = copy.type === "text-delta" ? "text-chunks" : "reasoning-chunks";
      if (tail && tail.type === type && tail.index === copy.index && safeGap) {
        tail.dt.push(gap); tail.texts.push(copy.text); this.#lastTime = time; return { time, chunk: copy };
      }
      this.#append({ type, time0: time, index: copy.index, dt: [], texts: [copy.text] }, time);
    } else if (copy !== null && typeof copy === "object" && copy.type === "tool-call-delta" && validIndex(copy.index) && typeof copy.id === "string" && copy.id.length > 0 &&
        (!Object.hasOwn(copy, "name") || (typeof copy.name === "string" && copy.name.length > 0)) &&
        typeof copy.argumentsDelta === "string" && keysMatch(copy, ["type", "index", "id", "argumentsDelta"], ["name"])) {
      if (tail?.type === "tool-call-chunks" && tail.index === copy.index && tail.id === copy.id &&
          Object.hasOwn(tail, "name") === Object.hasOwn(copy, "name") && tail.name === copy.name && safeGap) {
        tail.dt.push(gap); tail.args.push(copy.argumentsDelta); this.#lastTime = time; return { time, chunk: copy };
      }
      this.#append({ type: "tool-call-chunks", time0: time, index: copy.index, dt: [], id: copy.id,
        ...(Object.hasOwn(copy, "name") ? { name: copy.name } : {}), args: [copy.argumentsDelta] }, time);
    } else this.#append({ type: "chunk", time, chunk: copy }, time);
    return { time, chunk: copy };
  }

  #append(record: AssistantStreamRecord, time: number): void {
    if (this.#tail) this.#prefix.push(freezeJson(this.#tail));
    this.#tail = record;
    this.#lastTime = time;
  }

  /** 返回独立冻结的快照；后续写入不会改变已返回的数据。 */
  snapshot(): readonly AssistantStreamRecord[] {
    return Object.freeze(this.#tail ? [...this.#prefix, freezeJson(snapshotSessionJson(this.#tail))] : [...this.#prefix]);
  }
}

/**
 * 严格校验并展开新格式诊断流，不对单条分片执行业务协议校验。
 * @param stream - 待展开的紧凑记录数组。
 * @returns 按原顺序恢复的分片和绝对毫秒。
 * @throws 记录结构、时间或 JSON 数据无效时抛出 TypeError。
 */
export function expandAssistantStream(stream: unknown): readonly TimedStreamChunk[] {
  const data: unknown = snapshotSessionJson(stream);
  if (!Array.isArray(data)) throw new TypeError("无效的诊断流");
  const result: TimedStreamChunk[] = [];
  for (const item of data as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new TypeError("无效的诊断记录");
    const record = item as Record<string, unknown>;
    if (record.type === "chunk") {
      if (!keysMatch(record, ["type", "time", "chunk"]) || !Number.isSafeInteger(record.time) || Object.is(record.time, -0)) throw new TypeError("无效的单条记录");
      result.push({ time: record.time as number, chunk: record.chunk });
      continue;
    }
    const tool = record.type === "tool-call-chunks";
    if (!tool && record.type !== "text-chunks" && record.type !== "reasoning-chunks") throw new TypeError("未知的诊断记录");
    const field = tool ? "args" : "texts";
    if (!keysMatch(record, ["type", "time0", "index", "dt", field, ...(tool ? ["id"] : [])], tool ? ["name"] : []) ||
        !Number.isSafeInteger(record.time0) || Object.is(record.time0, -0) || !validIndex(record.index) ||
        !Array.isArray(record.dt) || !Array.isArray(record[field]) || record[field].length === 0 ||
        record.dt.length !== record[field].length - 1 || !record[field].every((value: unknown) => typeof value === "string") ||
        (tool && (typeof record.id !== "string" || !record.id || (Object.hasOwn(record, "name") && (typeof record.name !== "string" || !record.name))))) throw new TypeError("无效的增量记录");
    let time = record.time0 as number;
    for (let index = 0; index < record[field].length; index++) {
      if (index > 0) {
        const gap: unknown = record.dt[index - 1];
        if (!Number.isSafeInteger(gap) || Object.is(gap, -0)) throw new TypeError("无效的分片时差");
        const next = time + (gap as number);
        if (!Number.isSafeInteger(next) || next - time !== gap || Object.is(next, -0)) throw new TypeError("无效的分片时间");
        time = next;
      }
      const value = record[field][index] as string;
      const chunk: StreamChunk = tool
        ? { type: "tool-call-delta", index: record.index, id: record.id as string, ...(Object.hasOwn(record, "name") ? { name: record.name as string } : {}), argumentsDelta: value }
        : { type: record.type === "text-chunks" ? "text-delta" : "reasoning-delta", index: record.index, text: value };
      result.push({ time, chunk });
    }
  }
  return result;
}

/** 一次模型请求的内部观察帧；展示序号由观察层分配。 */
export type AssistantStreamFrame =
  | { type: "assistant/start"; attemptId: string; turn: number; step: number }
  | { type: "assistant/chunk"; attemptId: string; chunk: StreamChunk }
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
  /** 返回独立冻结的诊断流快照。 */
  get stream(): readonly AssistantStreamRecord[] { return this.#accumulator.snapshot(); }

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
    let snapshot: StreamChunk;
    try { snapshot = this.#accumulator.push(chunk).chunk; }
    catch { throw new LlmError("PROTOCOL"); }
    if (this.#validator.validate(snapshot) === "ignore-closed") return;
    this.#assembler.push(snapshot);
    this.publish({ type: "assistant/chunk", attemptId: this.attemptId, chunk: snapshot });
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
