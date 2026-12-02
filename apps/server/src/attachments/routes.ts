import {
  attachmentIdSchema,
  attachmentUploadResponseSchema,
  type FileAttachmentRef,
  type ImageAttachmentRef,
} from "@mharness/session/contracts";
import {
  collectReferencedAttachments,
  isValidSessionId,
  readPersistedSessionHistory,
  type Session,
  type SessionPersistence,
} from "@mharness/session/server";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Readable } from "node:stream";
import {
  AttachmentValidationError,
  probeImageMetadata,
  sanitizeAttachmentFilename,
} from "./image-probe.ts";
import type { AttachmentReceiptStore } from "./receipts.ts";
import {
  AttachmentIntegrityError,
  AttachmentLimitError,
  AttachmentNotFoundError,
  type AttachmentStore,
} from "./store.ts";

/** 默认单张图片上传字节上限：10 MiB。 */
export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** 默认单个通用文件上传字节上限：50 MiB。 */
export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;

/** 附件 HTTP 路由装配选项。 */
export interface RegisterAttachmentRoutesOptions {
  /** 底层内容寻址附件存储。 */
  readonly store: AttachmentStore;
  /** 进程内短期暂存凭证管理器。 */
  readonly receipts: AttachmentReceiptStore;
  /** 冷会话历史持久化读取依赖。 */
  readonly persistence: SessionPersistence;
  /** 热会话优先查询回调（例如 `agents.get(sessionId)?.session`）。 */
  readonly getHotSession: (sessionId: string) => Session | undefined;
  /** 附件路由前缀，默认 `/api/attachments`。 */
  readonly uploadPath?: string;
  /** 会话路由前缀，默认 `/api/sessions`。 */
  readonly sessionsPath?: string;
  /** 单张图片大小上限（字节），默认 `10 MiB`。 */
  readonly maxImageBytes?: number;
  /** 单个通用文件大小上限（字节），默认 `50 MiB`。 */
  readonly maxFileBytes?: number;
}

interface UploadQuery {
  readonly sessionId?: string;
  readonly filename?: string;
  readonly kind?: string;
}

interface SessionAttachmentParams {
  readonly sessionId: string;
  readonly attachmentId: string;
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

const VALID_MIME_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

function normalizeMime(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const mime = raw.split(";")[0]?.trim().toLowerCase();
  if (!mime || mime.length > 255 || !VALID_MIME_PATTERN.test(mime)) return undefined;
  return mime;
}

async function readBoundedStream(stream: AsyncIterable<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const rawChunk of stream) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (chunk.byteLength === 0) continue;
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new AttachmentLimitError(maxBytes);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function asciiFallbackFilename(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return ascii.length > 0 ? ascii : "attachment";
}

function isReadableStream(value: unknown): value is Readable {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

/**
 * 注册附件两阶段流式上传路由（`POST /api/attachments`）与会话作用域授权只读路由（`GET /api/sessions/:sessionId/attachments/:attachmentId`）。
 * 上传路由在独立 Fastify 封装作用域内放宽 `bodyLimit` 并直接透传原始字节流，不影响主应用 JSON 解析器。
 * @param app - Fastify 实例。
 * @param options - 存储、凭证、持久化、热会话查询与限额配置。
 */
export function registerAttachmentRoutes(
  app: FastifyInstance,
  options: RegisterAttachmentRoutesOptions,
): void {
  const uploadPath = options.uploadPath ?? "/api/attachments";
  const sessionsPath = options.sessionsPath ?? "/api/sessions";
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const routeBodyLimit = Math.max(maxImageBytes, maxFileBytes) + 64 * 1024;

  // 在独立封装作用域注册通配流式解析器，避免干扰主应用 application/json 路由。
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_request: FastifyRequest, payload, done) => {
      done(null, payload);
    });
    scope.setErrorHandler((error: unknown, _request, reply) => {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === "FST_ERR_CTP_BODY_TOO_LARGE"
      ) {
        // 提前拒绝未消费完的二进制上传流时显式关闭 HTTP/1.1 复用连接，防止残留请求体污染后续请求。
        reply.header("Connection", "close");
        return reply.code(413).send({
          error: { code: "attachment/too-large", message: "附件大小超过允许上限" },
        });
      }
      throw error;
    });

    scope.post<{ Querystring: UploadQuery }>(
      uploadPath,
      { bodyLimit: routeBodyLimit },
      async (request, reply) => {
        const query = request.query ?? {};
        const rawSessionId = typeof query.sessionId === "string" && query.sessionId.length > 0
          ? query.sessionId
          : null;
        if (rawSessionId !== null && !isValidSessionId(rawSessionId)) {
          reply.header("Connection", "close");
          return reply.code(400).send({
            error: { code: "attachment/invalid-session", message: "会话标识格式无效" },
          });
        }

        const headerFilename = typeof request.headers["x-attachment-filename"] === "string"
          ? request.headers["x-attachment-filename"]
          : undefined;
        const rawFilename = typeof query.filename === "string" && query.filename.length > 0
          ? query.filename
          : headerFilename;
        const decodedFilename = rawFilename ? safeDecodeURIComponent(rawFilename) : undefined;

        const contentType = normalizeMime(
          typeof request.headers["content-type"] === "string" ? request.headers["content-type"] : undefined,
        );
        const isImageCandidate = query.kind === "image" || (contentType?.startsWith("image/") ?? false);

        if (isImageCandidate && contentType === "image/svg+xml") {
          reply.header("Connection", "close");
          return reply.code(400).send({
            error: { code: "attachment/invalid-image", message: "不支持 SVG 格式作为图片附件" },
          });
        }

        const bodyStream = request.body;
        if (!isReadableStream(bodyStream)) {
          return reply.code(400).send({
            error: { code: "attachment/invalid-body", message: "缺少有效的二进制上传流" },
          });
        }

        if (isImageCandidate) {
          // 图片候选先在内存有界缓冲内完成魔数与尺寸校验，防止非法载荷永久污染内容寻址目录，并避免合法图片二次读盘。
          let bytes: Buffer;
          try {
            bytes = await readBoundedStream(bodyStream, maxImageBytes);
          } catch (error) {
            if (error instanceof AttachmentLimitError) {
              reply.header("Connection", "close");
              return reply.code(413).send({
                error: { code: error.code, message: error.message },
              });
            }
            throw error;
          }

          let meta: ReturnType<typeof probeImageMetadata>;
          try {
            const declaredImageMime = contentType?.startsWith("image/") ? contentType : undefined;
            meta = probeImageMetadata(bytes, declaredImageMime);
          } catch (error) {
            if (error instanceof AttachmentValidationError) {
              return reply.code(400).send({
                error: { code: error.code, message: error.message },
              });
            }
            throw error;
          }

          const saved = await options.store.putStream(Readable.from([bytes]), { maxBytes: maxImageBytes });
          const sanitizedName = decodedFilename
            ? sanitizeAttachmentFilename(decodedFilename, `image.${meta.mediaType.split("/")[1]}`)
            : undefined;
          const imageRef: ImageAttachmentRef = {
            attachmentId: saved.attachmentId,
            mediaType: meta.mediaType,
            bytes: saved.bytes,
            width: meta.width,
            height: meta.height,
            ...(sanitizedName ? { name: sanitizedName } : {}),
          };
          const issued = options.receipts.issue({
            sessionId: rawSessionId,
            kind: "image",
            attachment: imageRef,
          });
          return reply.code(201).send(attachmentUploadResponseSchema.parse(issued));
        }

        let saved: { readonly attachmentId: `sha256:${string}`; readonly bytes: number };
        try {
          const result = await options.store.putStream(bodyStream, { maxBytes: maxFileBytes });
          saved = { attachmentId: result.attachmentId as `sha256:${string}`, bytes: result.bytes };
        } catch (error) {
          if (error instanceof AttachmentLimitError) {
            reply.header("Connection", "close");
            return reply.code(413).send({
              error: { code: error.code, message: error.message },
            });
          }
          throw error;
        }

        const fileRef: FileAttachmentRef = {
          attachmentId: saved.attachmentId,
          name: sanitizeAttachmentFilename(decodedFilename, "attachment.bin"),
          bytes: saved.bytes,
          ...(contentType ? { mediaType: contentType } : {}),
        };
        const issued = options.receipts.issue({
          sessionId: rawSessionId,
          kind: "file",
          attachment: fileRef,
        });
        return reply.code(201).send(attachmentUploadResponseSchema.parse(issued));
      },
    );
  });

  app.get<{ Params: SessionAttachmentParams }>(
    `${sessionsPath}/:sessionId/attachments/:attachmentId`,
    async (request, reply) => {
      const { sessionId, attachmentId } = request.params;
      if (!isValidSessionId(sessionId) || !attachmentIdSchema.safeParse(attachmentId).success) {
        return reply.code(404).send({
          error: { code: "attachment/not-found", message: "附件不存在或无权访问" },
        });
      }

      const hotSession = options.getHotSession(sessionId);
      let events = hotSession?.snapshot().events;
      if (!events) {
        const persisted = await readPersistedSessionHistory(options.persistence, sessionId).catch(() => undefined);
        events = persisted?.records.map((record) => record.event);
      }
      if (!events) {
        return reply.code(404).send({
          error: { code: "attachment/not-found", message: "附件不存在或无权访问" },
        });
      }

      const referenced = collectReferencedAttachments(events).get(attachmentId);
      if (!referenced) {
        return reply.code(404).send({
          error: { code: "attachment/not-found", message: "附件不存在或无权访问" },
        });
      }

      // 在发送 200 响应头与不可变缓存头前完成对象存在性、长度与 SHA-256 完整性预检，避免损坏对象返回 200。
      try {
        if (options.store.verify) {
          await options.store.verify(attachmentId, { expectedBytes: referenced.ref.bytes });
        } else {
          await options.store.readBuffer(attachmentId, { expectedBytes: referenced.ref.bytes });
        }
      } catch (error) {
        if (error instanceof AttachmentNotFoundError) {
          return reply.code(404).send({
            error: { code: error.code, message: error.message },
          });
        }
        if (error instanceof AttachmentIntegrityError) {
          return reply.code(500).send({
            error: { code: error.code, message: error.message },
          });
        }
        throw error;
      }

      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Cache-Control", "private, max-age=31536000, immutable");
      if (referenced.kind === "image") {
        reply.type(referenced.ref.mediaType);
      } else {
        reply.type(referenced.ref.mediaType ?? "application/octet-stream");
        const asciiName = asciiFallbackFilename(referenced.ref.name);
        reply.header(
          "Content-Disposition",
          `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(referenced.ref.name)}`,
        );
      }

      const stream = options.store.readStream(attachmentId, { expectedBytes: referenced.ref.bytes });
      return await reply.send(stream);
    },
  );
}
