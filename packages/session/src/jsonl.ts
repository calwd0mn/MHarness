import { z } from "zod";
import { sessionPositionSchema, snapshotSessionEvent, type SessionEvent } from "./events.ts";
import type { SessionHandle, SessionPersistence, SessionPersistenceSnapshot } from "./persistence.ts";
import { Session, type SessionHeader } from "./session.ts";
import { isValidSessionId } from "./session-id.ts";

const DEFAULT_EXPORT_BATCH_SIZE = 500;

const validSessionIdSchema = z.string().refine(isValidSessionId, "无效的会话标识");
const nonEmptyTextSchema = z.string().refine((value) => value.trim().length > 0, "字段不能为空");

const sessionHeaderSchema = z.union([
  z.strictObject({
    sessionId: validSessionIdSchema,
    createdAt: sessionPositionSchema,
    isSeeded: z.literal(false).optional(),
  }),
  z.strictObject({
    sessionId: validSessionIdSchema,
    createdAt: sessionPositionSchema,
    isSeeded: z.literal(true),
    parentSession: validSessionIdSchema,
  }),
  z.strictObject({
    sessionId: validSessionIdSchema,
    createdAt: sessionPositionSchema,
    kind: z.literal("subagent"),
    parentSessionId: validSessionIdSchema,
    parentCallId: nonEmptyTextSchema,
    agentProfile: z.union([z.literal("explore"), z.literal("general")]),
    title: nonEmptyTextSchema,
    delegationDepth: z.number().int().min(1).refine(Number.isSafeInteger, "delegationDepth 必须为安全整数"),
    isSeeded: z.literal(false).optional(),
  }),
]);

const sessionJsonlHeaderLineSchema = z.strictObject({
  type: z.literal("session/header"),
  version: z.literal(1),
  header: sessionHeaderSchema,
  inheritedEventCount: sessionPositionSchema,
});

export interface ExportSessionJsonlOptions {
  /** 已知已提交事件总数（例如来自 `persistence.stat()`）；提供时按批调用 `handle.read(offset, count)`。 */
  readonly totalEvents?: number;
  /** 单批读取或输出的事件数，默认 500。 */
  readonly batchSize?: number;
  /** 批次间是否通过 `setImmediate` 让出事件循环，默认 true。 */
  readonly yieldBetweenBatches?: boolean;
}

export interface ParsedSessionJsonl {
  readonly header: SessionHeader;
  readonly inheritedEventCount: number;
  readonly events: readonly SessionEvent[];
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 格式化 JSONL 首行 `session/header` 记录（以 `\n` 结尾）。 */
export function formatSessionJsonlHeader(header: SessionHeader, inheritedEventCount: number): string {
  return `${JSON.stringify({
    type: "session/header",
    version: 1,
    header,
    inheritedEventCount,
  })}\n`;
}

/** 格式化单条原始 `SessionEvent` JSONL 行（以 `\n` 结尾）。 */
export function formatSessionJsonlEvent(event: SessionEvent): string {
  return `${JSON.stringify(event)}\n`;
}

/** 按批次流式导出会话逻辑日志 JSONL 行（首行头 + 逐行原始事件）。 */
export async function* exportSessionJsonlLines(
  handle: SessionHandle,
  options: ExportSessionJsonlOptions = {},
): AsyncGenerator<string> {
  const batchSize = options.batchSize ?? DEFAULT_EXPORT_BATCH_SIZE;
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new RangeError(`无效的导出批大小: ${batchSize}`);
  }
  if (
    options.totalEvents !== undefined &&
    (!Number.isSafeInteger(options.totalEvents) || options.totalEvents < 0)
  ) {
    throw new RangeError(`无效的总事件数: ${options.totalEvents}`);
  }
  const shouldYield = options.yieldBetweenBatches !== false;

  yield formatSessionJsonlHeader(handle.header, handle.inheritedEventCount);

  if (options.totalEvents !== undefined) {
    const totalEvents = options.totalEvents;
    for (let offset = 0; offset < totalEvents; offset += batchSize) {
      const count = Math.min(batchSize, totalEvents - offset);
      const batch = await handle.read(offset, count);
      for (const event of batch) {
        yield formatSessionJsonlEvent(event);
      }
      if (shouldYield && offset + count < totalEvents) {
        await yieldEventLoop();
      }
    }
    return;
  }

  const events = await handle.read();
  for (let offset = 0; offset < events.length; offset += batchSize) {
    const end = Math.min(offset + batchSize, events.length);
    for (let i = offset; i < end; i++) {
      yield formatSessionJsonlEvent(events[i]!);
    }
    if (shouldYield && end < events.length) {
      await yieldEventLoop();
    }
  }
}

/** 导出完整会话逻辑日志 JSONL 字符串。 */
export async function exportSessionJsonl(
  handle: SessionHandle,
  options?: ExportSessionJsonlOptions,
): Promise<string> {
  const parts: string[] = [];
  for await (const line of exportSessionJsonlLines(handle, options)) {
    parts.push(line);
  }
  return parts.join("");
}

async function readAllText(input: string | AsyncIterable<string>): Promise<string> {
  if (typeof input === "string") return input;
  const parts: string[] = [];
  for await (const chunk of input) {
    parts.push(chunk);
  }
  return parts.join("");
}

function parseJsonLine(line: string, lineNumber: number): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new SyntaxError(`JSONL 第 ${lineNumber} 行解析失败: ${detail}`);
  }
}

/**
 * 解析并完整校验会话逻辑日志 JSONL：
 * - 仅剥离至多一个末尾换行符，拒绝内部空行；
 * - 校验首行 `session/header`（version 1）、合法会话头与继承计数；
 * - 逐行按连续 `seq` 校验事件并通过 `Session` 完整重放校验 surface 与修剪/继承不变量。
 */
export async function parseSessionJsonl(
  input: string | AsyncIterable<string>,
): Promise<ParsedSessionJsonl> {
  const rawText = await readAllText(input);
  if (rawText.length === 0) {
    throw new Error("JSONL 内容为空，缺少首行 session/header");
  }

  const normalized = rawText.endsWith("\r\n")
    ? rawText.slice(0, -2)
    : rawText.endsWith("\n")
      ? rawText.slice(0, -1)
      : rawText;

  if (normalized.length === 0) {
    throw new Error("JSONL 内容为空，缺少首行 session/header");
  }

  const lines = normalized.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.length === 0) {
      throw new Error(`JSONL 第 ${i + 1} 行为非法空行`);
    }
  }

  const rawHeaderLine = parseJsonLine(lines[0]!, 1);
  const parsedHeader = sessionJsonlHeaderLineSchema.parse(rawHeaderLine);
  const { header, inheritedEventCount } = parsedHeader;
  if (header.isSeeded !== true && inheritedEventCount !== 0) {
    throw new RangeError("非分支会话的 inheritedEventCount 必须为 0");
  }

  const events: SessionEvent[] = [];
  for (let i = 1; i < lines.length; i++) {
    const rawEvent = parseJsonLine(lines[i]!, i + 1);
    events.push(snapshotSessionEvent(rawEvent, i - 1, "replay"));
  }

  // 通过完整 Session restore 重放校验继承标记、工具配对、修剪配对与 surface 替换规则
  const replayed = new Session(header, {
    seed: {
      kind: "restore",
      events,
      inheritedEventCount,
    },
  });

  return {
    header: replayed.header,
    inheritedEventCount: replayed.inheritedEventCount,
    events: replayed.snapshot().events,
  };
}

/**
 * 将 JSONL 逻辑日志无损导入目标持久化后端。
 * 先完成全部解析与重放校验，再创建并原子提交会话，保证非法输入不在目标后端留下半提交会话。
 */
export async function importSessionJsonl(
  persistence: SessionPersistence,
  input: string | AsyncIterable<string>,
): Promise<SessionPersistenceSnapshot> {
  const { header, inheritedEventCount, events } = await parseSessionJsonl(input);
  const handle = await persistence.create(header, { inheritedEventCount });
  try {
    if (events.length > 0) {
      await handle.append(events);
    } else {
      await handle.flush();
    }
  } finally {
    await handle.close();
  }

  const snapshot = await persistence.stat(header.sessionId);
  if (!snapshot) {
    throw new Error(`导入会话后无法读取快照: ${header.sessionId}`);
  }
  return snapshot;
}
