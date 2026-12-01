import { z } from "zod";
import { attachmentIdSchema } from "@mharness/session/contracts";
import { collectReferencedAttachments } from "@mharness/session/server";
import { defineLocalTool, type RegisteredTool } from "../tools/registry.ts";
import { defineLocalToolOutput, HarnessError } from "../tools/result.ts";
import {
  AttachmentIntegrityError,
  AttachmentNotFoundError,
  type AttachmentStore,
} from "./store.ts";

const DEFAULT_START_LINE = 1;
const DEFAULT_MAX_LINES = 200;
const MAX_READ_BYTES = 32 * 1024;

// 遵循 tools/schema.ts 约束：不使用 .regex()，在 handler 内使用 attachmentIdSchema 校验格式。
const readAttachmentInputSchema = z.strictObject({
  attachmentId: z.string().min(1),
  startLine: z.number().int().min(1).optional(),
  maxLines: z.number().int().min(1).max(500).optional(),
});

// 遵循 tools/schema.ts 约束：输出使用单一 strictObject + 可选字段，不使用 union。
const readAttachmentOutputSchema = z.strictObject({
  name: z.string(),
  bytes: z.number().int().nonnegative(),
  mediaType: z.string().optional(),
  isText: z.boolean(),
  totalLines: z.number().int().nonnegative().optional(),
  returnedStartLine: z.number().int().min(1).optional(),
  returnedEndLine: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
  content: z.string().optional(),
  message: z.string().optional(),
});

type ReadAttachmentInput = z.infer<typeof readAttachmentInputSchema>;
type ReadAttachmentOutput = z.infer<typeof readAttachmentOutputSchema>;

function truncateUtf8ToBytes(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const encoded = Buffer.from(text, "utf8");
  let end = maxBytes;
  // 回退到 UTF-8 字符起始边界，避免截断多字节字符产生替换符。
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) {
    end--;
  }
  return { text: encoded.subarray(0, end).toString("utf8"), truncated: true };
}

function decodeUtf8Text(buffer: Buffer): string | null {
  if (buffer.includes(0x00)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return null;
  }
}

const readAttachmentOutput = defineLocalToolOutput<ReadAttachmentInput, ReadAttachmentOutput>({
  schema: readAttachmentOutputSchema,
  render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
});

/**
 * 创建内置只读附件读取工具 `read_attachment`（`sideEffect: "read-only"`，免人工审批）。
 * 仅允许读取当前会话已提交历史（含 Fork 继承前缀）引用的 `attachmentId`，
 * 支持按 1-based 行号分段读取 UTF-8 文本并施加 `32 KiB` 硬字节上限；非文本文件返回 `isText: false` 与说明。
 * @param store - 底层附件二进制存储。
 * @returns 可注册到 `ToolRegistry` 的内置只读工具。
 */
export function createReadAttachmentTool(store: AttachmentStore): RegisteredTool {
  return defineLocalTool({
    name: "read_attachment",
    version: "1",
    description: "按行分段只读查看当前会话已提交的文本附件内容（单次上限 32 KiB）；非文本二进制文件返回元信息与不可按文本读取说明。",
    sideEffect: "read-only",
    input: readAttachmentInputSchema,
    output: readAttachmentOutput,
    handler: async (args, signal, context): Promise<ReadAttachmentOutput> => {
      if (signal.aborted) {
        throw new HarnessError("读取附件已取消", "AttachmentReadError", "ABORTED");
      }
      if (!attachmentIdSchema.safeParse(args.attachmentId).success) {
        throw new HarnessError("附件标识格式无效", "AttachmentAccessError", "INVALID_ATTACHMENT_ID");
      }
      const session = context?.session;
      if (!session) {
        throw new HarnessError("缺少会话上下文，无法校验附件权限", "AttachmentAccessError", "MISSING_SESSION_CONTEXT");
      }

      const referenced = collectReferencedAttachments(session.snapshot().events).get(args.attachmentId);
      if (!referenced) {
        throw new HarnessError("附件不属于当前会话或无权访问", "AttachmentAccessError", "ATTACHMENT_FORBIDDEN");
      }

      const name = referenced.kind === "file"
        ? referenced.ref.name
        : (referenced.ref.name ?? referenced.ref.attachmentId);
      const mediaType = referenced.ref.mediaType;

      let buffer: Buffer;
      try {
        buffer = await store.readBuffer(args.attachmentId, { expectedBytes: referenced.ref.bytes });
      } catch (error: unknown) {
        if (error instanceof AttachmentNotFoundError) {
          throw new HarnessError("附件存储对象不存在", "AttachmentReadError", "ATTACHMENT_NOT_FOUND");
        }
        if (error instanceof AttachmentIntegrityError) {
          throw new HarnessError("附件内容完整性校验失败", "AttachmentReadError", "ATTACHMENT_INTEGRITY_FAILED");
        }
        throw error;
      }

      const decoded = decodeUtf8Text(buffer);
      if (decoded === null) {
        return {
          name,
          bytes: referenced.ref.bytes,
          ...(mediaType ? { mediaType } : {}),
          isText: false,
          message: "该附件为非 UTF-8 文本或二进制文件，无法按文本直接读取。",
        };
      }

      const lines = decoded.length === 0 ? [] : decoded.split(/\r?\n/);
      const totalLines = lines.length;
      const startLine = args.startLine ?? DEFAULT_START_LINE;
      const maxLines = args.maxLines ?? DEFAULT_MAX_LINES;
      const selected = lines.slice(startLine - 1, startLine - 1 + maxLines);

      // 按行累加 UTF-8 字节预算，保证 returnedEndLine 与实际返回文本严格一致、翻页不丢行。
      const returnedLines: string[] = [];
      let usedBytes = 0;
      let truncated = false;
      for (const line of selected) {
        const lineBytes = Buffer.byteLength(line, "utf8");
        if (returnedLines.length === 0) {
          if (lineBytes > MAX_READ_BYTES) {
            const bounded = truncateUtf8ToBytes(line, MAX_READ_BYTES);
            returnedLines.push(bounded.text);
            truncated = true;
            break;
          }
          returnedLines.push(line);
          usedBytes = lineBytes;
          continue;
        }
        const neededBytes = 1 + lineBytes; // '\n' 分隔符占 1 字节
        if (usedBytes + neededBytes > MAX_READ_BYTES) {
          truncated = true;
          break;
        }
        returnedLines.push(line);
        usedBytes += neededBytes;
      }

      const returnedEndLine = returnedLines.length === 0
        ? startLine - 1
        : startLine + returnedLines.length - 1;

      return {
        name,
        bytes: referenced.ref.bytes,
        ...(mediaType ? { mediaType } : {}),
        isText: true,
        totalLines,
        returnedStartLine: startLine,
        returnedEndLine,
        truncated,
        content: returnedLines.join("\n"),
      };
    },
  });
}
