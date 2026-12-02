import {
  attachmentUploadResponseSchema,
  type AttachmentUploadResponse,
  type FileAttachmentRef,
  type FileBlock,
  type ImageAttachmentRef,
  type ImageBlock,
  type PromptRequest,
} from "@mharness/session/contracts";

/** 草稿区单个附件的上传与本地预览状态。 */
export interface DraftAttachment {
  readonly id: string;
  readonly file: Blob;
  readonly name: string;
  readonly size: number;
  readonly mediaType: string;
  readonly isImage: boolean;
  readonly previewUrl?: string;
  readonly status: "queued" | "uploading" | "ready" | "error";
  readonly progress: number;
  readonly receiptId?: string;
  readonly uploaded?: AttachmentUploadResponse;
  readonly error?: string;
  readonly errorCode?: string;
}

/** 消息流与待发队列中展示的附件视图；本地未落盘占位图片优先携带暂态 `previewUrl`。 */
export type PendingAttachmentView =
  | Readonly<{
      type: "image";
      attachment: ImageAttachmentRef;
      previewUrl?: string;
    }>
  | Readonly<{
      type: "file";
      attachment: FileAttachmentRef;
    }>;

/** 可被消息流与待发队列直接渲染的附件块联合（权威持久化块或本地暂态占位）。 */
export type DisplayAttachment = ImageBlock | FileBlock | PendingAttachmentView;

/** 附件上传传输层请求载荷。 */
export interface AttachmentUploadRequest {
  readonly url: string;
  readonly file: Blob;
  readonly contentType: string;
  readonly signal: AbortSignal;
  readonly onProgress: (percent: number) => void;
}

/** 可注入的底层上传实现，默认在浏览器环境使用 `XMLHttpRequest`。 */
export type AttachmentUploadTransport = (request: AttachmentUploadRequest) => Promise<AttachmentUploadResponse>;

/** 附件上传队列入队参数。 */
export interface AttachmentUploadTask {
  readonly id: string;
  readonly file: Blob;
  readonly filename: string;
  readonly contentType?: string;
  readonly sessionId?: string | null;
  readonly onStart?: () => void;
  readonly onProgress?: (percent: number) => void;
  readonly onSuccess?: (response: AttachmentUploadResponse) => void;
  readonly onError?: (error: Error) => void;
}

/** 并发受限的附件上传调度器。 */
export interface AttachmentUploader {
  /** 将单个上传任务加入队列，并发未满时立即启动，完成后返回服务端签发的凭证响应。 */
  enqueue(task: AttachmentUploadTask): Promise<AttachmentUploadResponse>;
  /** 取消指定任务（排队中则移除，上传中则触发 `AbortSignal`）。 */
  cancel(id: string): void;
  /** 取消全部排队与在途上传任务。 */
  cancelAll(): void;
}

/** 附件上传失败错误，携带可选的结构化错误码与 HTTP 状态码。 */
export class AttachmentUploadError extends Error {
  readonly code: string | undefined;
  readonly status: number | undefined;

  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.name = "AttachmentUploadError";
    this.code = code;
    this.status = status;
  }
}

function createAbortError(): Error {
  const err = new Error("上传已取消");
  err.name = "AbortError";
  return err;
}

/**
 * 统一从服务端错误体提取结构化错误码，兼容 `{ error: { code } }` 与扁平 `{ code }` 两种格式。
 * @param payload - 服务端响应 JSON 解析结果。
 */
export function extractErrorCode(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  if ("error" in payload) {
    const nested = (payload as { error?: unknown }).error;
    if (typeof nested === "object" && nested !== null && "code" in nested) {
      const code = (nested as { code?: unknown }).code;
      if (typeof code === "string" && code.length > 0) return code;
    }
  }
  if ("code" in payload) {
    const code = (payload as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return undefined;
}

/**
 * 统一从服务端错误体提取错误描述文案，兼容 `{ error: { message } }` 与扁平 `{ message }` 两种格式。
 * @param payload - 服务端响应 JSON 解析结果。
 */
export function extractErrorMessage(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  if ("error" in payload) {
    const nested = (payload as { error?: unknown }).error;
    if (typeof nested === "object" && nested !== null && "message" in nested) {
      const message = (nested as { message?: unknown }).message;
      if (typeof message === "string" && message.trim().length > 0) return message.trim();
    }
  }
  if ("message" in payload) {
    const message = (payload as { message?: unknown }).message;
    if (typeof message === "string" && message.trim().length > 0) return message.trim();
  }
  return undefined;
}

const ATTACHMENT_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  "attachment/too-large": "附件大小超过允许上限",
  "attachment/invalid-image": "图片格式不受支持或文件头校验失败（支持 PNG/JPEG/WebP/GIF，不支持 SVG）",
  "attachment/image-unsupported": "当前模型路由不支持图片输入，请移除图片或切换支持视觉的模型",
  "attachment/receipt-invalid": "附件上传凭证已失效或过期，请重新上传后再发送",
  "attachment/limit-exceeded": "单条消息附件数量或图片总大小超过上限",
  "attachment/invalid-session": "会话标识无效，请刷新页面后重试",
  "attachment/invalid-body": "附件上传内容无效，请重试",
  "attachment/integrity-failed": "附件完整性校验失败，请重新上传",
  "attachment/not-found": "附件不存在或无权访问",
  "inbox/edit-unsupported": "纯附件队列项不支持文本编辑，如需调整请移除后重新发送",
};

/**
 * 将附件及队列编辑结构化错误码映射为面向用户的可读中文提示。
 * @param code - 结构化错误码。
 * @param fallbackMessage - 未命中已知错误码时的回退文案。
 */
export function formatAttachmentError(code: string | undefined, fallbackMessage?: string): string {
  if (code && Object.hasOwn(ATTACHMENT_ERROR_MESSAGES, code)) {
    return ATTACHMENT_ERROR_MESSAGES[code]!;
  }
  if (fallbackMessage?.trim()) return fallbackMessage.trim();
  return "附件处理失败，请重试";
}

/**
 * 构造两阶段附件上传端点 URL，通过 `URLSearchParams` 正确编码文件名与可选会话标识。
 * @param api - API 根路径，默认 `/api`。
 * @param params - 文件名与可选 `sessionId`（欢迎态传 `null` 或省略）。
 */
export function buildAttachmentUploadUrl(
  api = "/api",
  params: { readonly filename?: string; readonly sessionId?: string | null } = {},
): string {
  const search = new URLSearchParams();
  if (params.filename) search.set("filename", params.filename);
  if (params.sessionId) search.set("sessionId", params.sessionId);
  const query = search.toString();
  return query ? `${api}/attachments?${query}` : `${api}/attachments`;
}

/**
 * 构造会话作用域附件只读授权下载/预览 URL。
 * @param sessionId - 所属会话标识。
 * @param attachmentId - 不透明附件标识（`sha256:<hex>`）。
 * @param api - API 根路径，默认 `/api`。
 */
export function attachmentDownloadUrl(sessionId: string, attachmentId: string, api = "/api"): string {
  return `${api}/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

/** 默认单张图片上传字节上限：10 MiB，与服务端默认限额保持一致。 */
export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** 默认单个通用文件上传字节上限：50 MiB，与服务端默认限额保持一致。 */
export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;

/** 待预检的草稿文件最小元数据形状。 */
export interface DraftFileDescriptor {
  readonly name: string;
  readonly size: number;
  readonly type: string;
}

/**
 * 在发起网络上传前预检单个文件的格式与大小限制（单图 10 MiB、单文件 50 MiB、拒绝 SVG）。
 * @param file - 待上传文件或其最小元数据对象。
 * @param limits - 可选覆盖的单图/单文件字节上限。
 * @returns 不合规时返回面向用户的可读中文原因；合规时返回 `undefined`。
 */
export function validateDraftFile(
  file: DraftFileDescriptor,
  limits: { readonly maxImageBytes?: number; readonly maxFileBytes?: number } = {},
): string | undefined {
  const mime = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  const isImage = mime.startsWith("image/");
  const displayName = file.name.trim() || (isImage ? "图片" : "文件");
  if (mime === "image/svg+xml" || (!mime && displayName.toLowerCase().endsWith(".svg"))) {
    return `${displayName}：不支持 SVG 格式作为图片附件`;
  }
  const maxImageBytes = limits.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxFileBytes = limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (isImage && file.size > maxImageBytes) {
    return `${displayName} 超过单张图片上限（${formatAttachmentBytes(maxImageBytes)}）`;
  }
  if (!isImage && file.size > maxFileBytes) {
    return `${displayName} 超过单个文件上限（${formatAttachmentBytes(maxFileBytes)}）`;
  }
  return undefined;
}

/**
 * 将字节长度格式化为紧凑可读大小文本（B / KB / MB）。
 * @param bytes - 非负字节数。
 */
export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 从会话或队列内容块数组中提取保留原顺序的持久化附件块（`ImageBlock` / `FileBlock`）。
 * @param blocks - 任意原始事件内容块列表。
 */
export function extractAttachmentBlocks(
  blocks: readonly ({ readonly type: string } & Record<string, unknown>)[],
): readonly (ImageBlock | FileBlock)[] {
  const result: (ImageBlock | FileBlock)[] = [];
  for (const block of blocks) {
    if (block.type === "image" && "attachment" in block) {
      result.push(block as unknown as ImageBlock);
    } else if (block.type === "file" && "attachment" in block) {
      result.push(block as unknown as FileBlock);
    }
  }
  return result;
}

/**
 * 将草稿文本与已就绪附件列表组装为合法的 `PromptRequest["content"]` 有序块数组。
 * 纯空白文本在存在附件时会被省略，以支持纯附件提交。
 * @param text - 草稿正文文本。
 * @param attachments - 已取得 `receiptId` 的附件项列表。
 */
export function buildPromptContent(
  text: string,
  attachments: readonly { readonly receiptId?: string }[],
): PromptRequest["content"] {
  const parts: PromptRequest["content"] = [];
  if (text.trim().length > 0) {
    parts.push({ type: "text", text });
  }
  for (const item of attachments) {
    if (item.receiptId) {
      parts.push({ type: "attachment", receiptId: item.receiptId });
    }
  }
  return parts;
}

/**
 * 将 `PromptRequest["content"]` 确定性序列化为键值，用于 `uncertain` 重试时判断载荷是否一致并防止纯附件碰撞。
 * @param content - 待序列化的提交内容块数组。
 */
export function serializePromptContent(content: PromptRequest["content"]): string {
  return JSON.stringify(content);
}

/**
 * 将草稿附件列表转换为未落盘本地占位展示视图，图片保留本地暂态 `previewUrl` 以避免提前请求授权接口触发 404。
 * @param attachments - 已上传就绪的草稿附件列表。
 */
export function toPendingAttachmentViews(attachments: readonly DraftAttachment[]): readonly PendingAttachmentView[] {
  const views: PendingAttachmentView[] = [];
  for (const item of attachments) {
    if (!item.uploaded) continue;
    if (item.uploaded.kind === "image") {
      views.push({
        type: "image",
        attachment: item.uploaded.attachment,
        ...(item.previewUrl ? { previewUrl: item.previewUrl } : {}),
      });
    } else {
      views.push({
        type: "file",
        attachment: item.uploaded.attachment,
      });
    }
  }
  return views;
}

/**
 * 检查草稿附件列表是否存在阻断提交的状态（上传中或上传失败），返回面向用户的中文原因；全部就绪或为空时返回 `undefined`。
 * @param attachments - 当前会话草稿附件列表。
 */
export function getAttachmentBlockingReason(attachments: readonly DraftAttachment[]): string | undefined {
  if (attachments.some((item) => item.status === "error")) {
    return "存在上传失败的附件，请重试或移除后再发送";
  }
  if (attachments.some((item) => item.status === "queued" || item.status === "uploading")) {
    return "附件上传中，请等待上传完成后再发送";
  }
  return undefined;
}

type FallbackTitleSource =
  | ImageBlock
  | FileBlock
  | PendingAttachmentView
  | Readonly<{ readonly isImage: boolean; readonly name: string; readonly uploaded?: AttachmentUploadResponse }>;

/**
 * 为纯附件（无有效文本）的首条消息或待发项派生可读兜底标题：`[图片]` 或 `[文件] <文件名>`。
 * @param attachments - 附件块或草稿附件列表。
 */
export function deriveAttachmentFallbackTitle(attachments: readonly FallbackTitleSource[]): string | null {
  const first = attachments[0];
  if (!first) return null;
  if ("type" in first) {
    if (first.type === "image") return "[图片]";
    return first.attachment.name ? `[文件] ${first.attachment.name}` : "[文件]";
  }
  if (first.uploaded?.kind === "image" || (!first.uploaded && first.isImage)) {
    return "[图片]";
  }
  const fileName = first.uploaded?.kind === "file" ? first.uploaded.attachment.name : first.name;
  return fileName ? `[文件] ${fileName}` : "[文件]";
}

/**
 * 默认浏览器附件上传传输实现：基于 `XMLHttpRequest` 支持上传进度回调与 `AbortSignal` 取消，并校验响应契约。
 */
export function xhrAttachmentTransport(request: AttachmentUploadRequest): Promise<AttachmentUploadResponse> {
  return new Promise((resolve, reject) => {
    if (request.signal.aborted) {
      reject(createAbortError());
      return;
    }

    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      request.signal.removeEventListener("abort", handleAbort);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const succeed = (response: AttachmentUploadResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(response);
    };

    const handleAbort = () => {
      xhr.abort();
      fail(createAbortError());
    };

    request.signal.addEventListener("abort", handleAbort, { once: true });

    xhr.open("POST", request.url, true);
    xhr.setRequestHeader("Content-Type", request.contentType);

    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          request.onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
        }
      };
    }

    xhr.onload = () => {
      let parsed: unknown;
      try {
        parsed = xhr.responseText ? JSON.parse(xhr.responseText) : undefined;
      } catch {
        parsed = undefined;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        const result = attachmentUploadResponseSchema.safeParse(parsed);
        if (!result.success) {
          fail(new AttachmentUploadError("服务端返回了无效的附件上传响应", undefined, xhr.status));
          return;
        }
        request.onProgress(100);
        succeed(result.data);
        return;
      }

      const code = extractErrorCode(parsed);
      const message = formatAttachmentError(code, extractErrorMessage(parsed));
      fail(new AttachmentUploadError(message, code, xhr.status));
    };

    xhr.onerror = () => {
      fail(new AttachmentUploadError("网络异常，附件上传失败"));
    };

    xhr.onabort = () => {
      fail(createAbortError());
    };

    xhr.send(request.file);
  });
}

interface QueuedUploadEntry {
  readonly task: AttachmentUploadTask;
  readonly resolve: (value: AttachmentUploadResponse) => void;
  readonly reject: (reason: Error) => void;
}

/**
 * 创建并发受限的附件上传调度器（默认并发 3），支持排队自动续传、单条取消与失败后重试。
 * @param options - 并发上限、API 根路径与可替换传输实现。
 */
export function createAttachmentUploader(options: {
  readonly concurrency?: number;
  readonly api?: string;
  readonly transport?: AttachmentUploadTransport;
} = {}): AttachmentUploader {
  const concurrency = Math.max(1, options.concurrency ?? 3);
  const api = options.api ?? "/api";
  const transport = options.transport ?? xhrAttachmentTransport;

  const queue: QueuedUploadEntry[] = [];
  const active = new Map<string, AbortController>();

  const pump = () => {
    while (active.size < concurrency && queue.length > 0) {
      const entry = queue.shift()!;
      const { task } = entry;
      const controller = new AbortController();
      active.set(task.id, controller);
      task.onStart?.();

      const url = buildAttachmentUploadUrl(api, {
        filename: task.filename,
        sessionId: task.sessionId,
      });
      const contentType = task.contentType || task.file.type || "application/octet-stream";

      let transportPromise: Promise<AttachmentUploadResponse>;
      try {
        transportPromise = Promise.resolve(
          transport({
            url,
            file: task.file,
            contentType,
            signal: controller.signal,
            onProgress: (percent) => {
              if (!controller.signal.aborted) {
                task.onProgress?.(percent);
              }
            },
          }),
        );
      } catch (syncError) {
        transportPromise = Promise.reject(syncError);
      }

      void transportPromise
        .then(
          (response) => {
            if (active.get(task.id) === controller) {
              active.delete(task.id);
            }
            if (controller.signal.aborted) {
              const abortErr = createAbortError();
              entry.reject(abortErr);
            } else {
              task.onSuccess?.(response);
              entry.resolve(response);
            }
          },
          (rawError: unknown) => {
            if (active.get(task.id) === controller) {
              active.delete(task.id);
            }
            const err = rawError instanceof Error ? rawError : new Error(String(rawError));
            if (!controller.signal.aborted && err.name !== "AbortError") {
              task.onError?.(err);
            }
            entry.reject(err);
          },
        )
        .finally(() => {
          pump();
        });
    }
  };

  const cancel = (id: string) => {
    const queuedIndex = queue.findIndex((entry) => entry.task.id === id);
    if (queuedIndex >= 0) {
      const [removed] = queue.splice(queuedIndex, 1);
      removed?.reject(createAbortError());
      return;
    }
    const controller = active.get(id);
    if (controller) {
      active.delete(id);
      controller.abort();
      pump();
    }
  };

  const cancelAll = () => {
    while (queue.length > 0) {
      const removed = queue.shift();
      removed?.reject(createAbortError());
    }
    const controllers = [...active.values()];
    active.clear();
    for (const controller of controllers) {
      controller.abort();
    }
  };

  const enqueue = (task: AttachmentUploadTask): Promise<AttachmentUploadResponse> => {
    // 若同一 id 已有旧任务在排队或进行中，先取消旧任务避免竞态回写。
    cancel(task.id);
    return new Promise<AttachmentUploadResponse>((resolve, reject) => {
      queue.push({ task, resolve, reject });
      pump();
    });
  };

  return { enqueue, cancel, cancelAll };
}
