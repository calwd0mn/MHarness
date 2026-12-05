import { z } from "zod";
import { snapshotSessionJson } from "../events.ts";

const integer = z.int().refine((value) => !Object.is(value, -0));
const position = integer.refine((value) => value >= 0);
const failureCodeSchema = z.enum(["CONTEXT_WINDOW_EXCEEDED", "AUTH", "RATE_LIMIT", "TRANSPORT", "PROTOCOL", "EMPTY_RESPONSE", "STREAM_CLOSED", "TIMEOUT", "UNKNOWN"]);

/** 模型请求的终态；失败诊断的重试间隔以毫秒计。 */
export const llmFinishReasonSchema = z.union([
  z.looseObject({ kind: z.enum(["stop", "tool-calls", "max-tokens"]) }),
  z.looseObject({ kind: z.literal("aborted") }),
  z.looseObject({ kind: z.literal("error"), failure: z.looseObject({
    code: failureCodeSchema, message: z.string(), httpStatus: z.int().min(100).max(599).optional(),
    retryAfterMs: z.int().nonnegative().optional(), timeoutPhase: z.enum(["request", "idle"]).optional(),
  }) }),
]) satisfies z.ZodType<LlmFinishReason>;
/** 单次模型请求的结束原因；max-tokens 表示模型输出被截断。 */
export type LlmFinishReason =
  | Readonly<{ kind: "stop" | "tool-calls" | "max-tokens" }>
  | Readonly<{ kind: "aborted" }>
  | Readonly<{ kind: "error"; failure: Readonly<{ code: z.infer<typeof failureCodeSchema>; message: string; httpStatus?: number; retryAfterMs?: number; timeoutPhase?: "request" | "idle" }> }>;

/** 完整内容块；空工具标识和名称可表示未完成的工具块。 */
export const streamBlockSchema = z.union([
  z.looseObject({ type: z.enum(["text", "reasoning"]), text: z.string() }),
  z.looseObject({ type: z.literal("tool-call"), id: z.string(), name: z.string(), arguments: z.string() }),
]) satisfies z.ZodType<StreamBlock>;
/** 以块索引关联的完整内容。 */
export type StreamBlock =
  | Readonly<{ type: "text" | "reasoning"; text: string }>
  | Readonly<{ type: "tool-call"; id: string; name: string; arguments: string }>;

const streamChunkStructureSchema = z.union([
  z.looseObject({ type: z.literal("block-start"), index: position, blockType: z.enum(["text", "reasoning", "tool-call"]) }),
  z.looseObject({ type: z.enum(["text-delta", "reasoning-delta"]), index: position, text: z.string() }),
  z.looseObject({ type: z.literal("tool-call-delta"), index: position, id: z.string().min(1).optional(), name: z.string().min(1).optional(), argumentsDelta: z.string() }),
  z.looseObject({ type: z.literal("block-end"), index: position, block: streamBlockSchema }),
  z.looseObject({ type: z.literal("usage"), usage: z.looseObject({ inputTokens: position, outputTokens: position }) }),
  z.looseObject({ type: z.literal("finish"), reason: llmFinishReasonSchema }),
]) satisfies z.ZodType<StreamChunk>;
/** 模型分片的结构校验；保留所有合法会话 JSON 字段，不检查跨分片状态。 */
export const streamChunkSchema = z.custom<StreamChunk>((value) => {
  try {
    snapshotSessionJson(value);
    return streamChunkStructureSchema.safeParse(value).success;
  } catch {
    return false;
  }
});
/** 模型流中一个分片。 */
export type StreamChunk =
  | Readonly<{ type: "block-start"; index: number; blockType: StreamBlock["type"] }>
  | Readonly<{ type: "text-delta" | "reasoning-delta"; index: number; text: string }>
  | Readonly<{ type: "tool-call-delta"; index: number; id?: string; name?: string; argumentsDelta: string }>
  | Readonly<{ type: "block-end"; index: number; block: StreamBlock }>
  | Readonly<{ type: "usage"; usage: Readonly<{ inputTokens: number; outputTokens: number }> }>
  | Readonly<{ type: "finish"; reason: LlmFinishReason }>;

/** 带绝对毫秒时间的实时分片校验。 */
export const timedStreamChunkSchema = z.strictObject({ time: integer, chunk: streamChunkSchema });
/** 按绝对毫秒记录的分片；诊断流可包含未知载荷。 */
export type TimedStreamChunk<T = unknown> = { time: number; chunk: T };
function addTime(time: number, gap: number): number | undefined {
  const next = time + gap;
  return Number.isSafeInteger(next) && next - time === gap && !Object.is(next, -0) ? next : undefined;
}

function validTimes(record: { time0: number; dt: number[] }): boolean {
  let time = record.time0;
  for (const gap of record.dt) {
    const next = addTime(time, gap);
    if (next === undefined) return false;
    time = next;
  }
  return true;
}

const textRecord = (type: "text-chunks" | "reasoning-chunks") => z.strictObject({ type: z.literal(type), time0: integer, index: position, dt: z.array(integer), texts: z.array(z.string()).min(1) }).refine((record) => record.dt.length === record.texts.length - 1 && validTimes(record));
/** 可无损展开的实时单片或连续增量记录。 */
export const assistantStreamRecordSchema = z.union([
  z.strictObject({ type: z.literal("chunk"), time: integer, chunk: streamChunkSchema }),
  textRecord("text-chunks"), textRecord("reasoning-chunks"),
  z.strictObject({ type: z.literal("tool-call-chunks"), time0: integer, index: position, dt: z.array(integer), id: z.string().min(1), name: z.string().min(1).optional(), args: z.array(z.string()).min(1) }).refine((record) => record.dt.length === record.args.length - 1 && validTimes(record)),
]) satisfies z.ZodType<AssistantStreamRecord>;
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
 * 展开紧凑记录，不对单条分片执行业务协议校验；强类型重载要求调用方已信任或校验所有单片。
 * 诊断记录可能含非法分片时，应以 unknown 调用以保留未知载荷类型。
 * @param stream - 待展开的紧凑记录数组。
 * @returns 按原顺序恢复的分片和绝对毫秒。
 * @throws 记录结构、时间或 JSON 数据无效时抛出 TypeError。
 */
export function expandAssistantStream(stream: readonly AssistantStreamRecord[]): readonly TimedStreamChunk<StreamChunk>[];
export function expandAssistantStream(stream: unknown): readonly TimedStreamChunk[];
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
        const next = addTime(time, gap as number);
        if (next === undefined) throw new TypeError("无效的分片时间");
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
