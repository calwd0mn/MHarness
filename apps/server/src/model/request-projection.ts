import type { FileAttachmentRef, ImageAttachmentRef } from "@mharness/session/contracts";
import type { Session } from "@mharness/session/server";
import type { ModelMessage, ModelModality, ModelUserPart } from "./adapter.ts";

/** 当前 surface 的不可变消息；引用属于 Session。 */
export type SurfaceMessage = ReturnType<Session["deriveMessages"]>[number];

/** 保留原内容块引用和工具关联的模型可见投影。 */
export type SurfaceProjection =
  | { role: "assistant"; content: Extract<SurfaceMessage, { role: "assistant" }>["content"] }
  | { role: "tool"; callId: string; content: Extract<SurfaceMessage, { role: "user" }>["content"] }
  | { role: "user"; content: Extract<SurfaceMessage, { role: "user" }>["content"] };

/** 请求投影可选配置。 */
export interface ProjectModelMessagesOptions {
  /** 当前模型路由是否支持图片输入；默认 `true`。为 `false` 时历史图片块降级为确定性占位文本。 */
  readonly supportsImages?: boolean;
}

/**
 * 判断模型路由的输入模态声明是否支持图片；未声明（`undefined`）时按放行处理。
 * @param inputModalities - 冻结模型快照的输入模态清单。
 * @returns 支持图片或未知时返回 `true`，明确不含 `"image"` 时返回 `false`。
 */
export function routeSupportsImages(inputModalities?: readonly ModelModality[]): boolean {
  return inputModalities === undefined || inputModalities.includes("image");
}

/**
 * 将通用文件引用块无条件投影为确定性单行 handle 文本，供所有模型路由及 `token-meter` 共用。
 * @param ref - 通用文件轻量引用。
 * @returns 包含 `attachmentId`、文件名、字节数与 `read_attachment` 指引的单行文本。
 */
export function formatFileAttachmentHandle(ref: FileAttachmentRef): string {
  const mediaPart = ref.mediaType ? ` mediaType=${ref.mediaType}` : "";
  return `[附件文件 id=${ref.attachmentId} name="${ref.name}" bytes=${ref.bytes}${mediaPart}; 如需查看内容请调用 read_attachment 工具]`;
}

/**
 * 将纯文本路由中的历史图片块降级为确定性单行占位文本，不改写原始会话日志。
 * @param ref - 图片附件轻量引用。
 * @returns 包含 `attachmentId` 与省略原因的单行占位文本。
 */
export function formatOmittedImagePlaceholder(ref: ImageAttachmentRef): string {
  const namePart = ref.name ? ` name="${ref.name}"` : "";
  return `[历史图片已省略 id=${ref.attachmentId}${namePart} mediaType=${ref.mediaType} size=${ref.width}x${ref.height} reason="当前模型不支持图片输入"]`;
}

/** 按消息角色保留模型可见块；内容仍由 Session 持有。
 * @param message - 当前 surface 消息。
 * @returns 保留原块顺序和工具关联的投影。
 */
export function projectSurfaceMessage(message: SurfaceMessage): SurfaceProjection {
  if (message.role === "assistant") return { role: "assistant", content: message.content };
  if (message.source.kind === "tool") return { role: "tool", callId: message.source.callId, content: message.content };
  return { role: "user", content: message.content };
}

/**
 * 将当前 surface 消息投影为模型输入；无条件将 `FileBlock` 转为确定性 handle 文本（永不进入 Adapter），
 * 并在 `supportsImages === false` 时将历史 `ImageBlock` 降级为占位文本。
 * @param messages - 按 surface 顺序排列的消息。
 * @param options - 可选投影配置（如是否支持图片模态）。
 * @returns 可供 Adapter 发送的新消息数组，不修改原 `SurfaceMessage`。
 */
export function projectModelMessages(
  messages: readonly SurfaceMessage[],
  options: ProjectModelMessagesOptions = {},
): ModelMessage[] {
  const supportsImages = options.supportsImages ?? true;
  return messages.map(projectSurfaceMessage).map((message): ModelMessage => {
    if (message.role === "assistant") {
      const text = message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
      const reasoningBlocks = message.content.filter((block) => block.type === "reasoning");
      const reasoning = reasoningBlocks.map((block) => block.text).join("");
      const toolCalls = message.content.filter((block) => block.type === "tool-call")
        .map((block) => ({ callId: block.id, name: block.name, arguments: block.arguments }));
      return { role: "assistant", text, ...(reasoningBlocks.length ? { reasoning } : {}), ...(toolCalls.length ? { toolCalls } : {}) };
    }
    if (message.role === "tool") return {
      role: "tool", callId: message.callId,
      text: JSON.stringify(message.content.find((block) => block.type === "tool-result")?.content),
    };

    const hasAttachments = message.content.some((block) => block.type === "image" || block.type === "file");
    if (!hasAttachments) {
      return {
        role: "user",
        text: message.content.filter((block) => block.type === "text").map((block) => block.text).join(""),
      };
    }

    const parts: ModelUserPart[] = [];
    for (const block of message.content) {
      if (block.type === "text") {
        parts.push({ type: "text", text: block.text });
      } else if (block.type === "file") {
        parts.push({ type: "text", text: formatFileAttachmentHandle(block.attachment) });
      } else if (block.type === "image") {
        if (supportsImages) {
          parts.push({ type: "image", attachment: block.attachment });
        } else {
          parts.push({ type: "text", text: formatOmittedImagePlaceholder(block.attachment) });
        }
      }
    }
    const text = parts
      .filter((part): part is Extract<ModelUserPart, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    return { role: "user", text, parts };
  });
}
