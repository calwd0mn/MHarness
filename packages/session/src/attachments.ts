import { z } from "zod";

/** 不透明附件标识，固定采用小写 SHA-256 十六进制摘要前缀。 */
export const attachmentIdSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/, "附件标识格式必须为 sha256:<64位小写十六进制>");

/** 首版视觉管线允许的图片媒体类型（明确排除 SVG 等脚本化格式）。 */
export const imageMediaTypeSchema = z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

/** 净化后的附件显示文件名，禁止路径分隔符、相对路径段及控制字符。 */
export const attachmentDisplayNameSchema = z.string()
  .min(1)
  .max(255)
  .refine(
    (value) => !value.includes("/") && !value.includes("\\") && value !== "." && value !== ".." && !CONTROL_CHAR_PATTERN.test(value),
    "附件显示文件名不得包含路径分隔符或控制字符",
  );

/** 图片附件持久化轻量引用，不携带任何原始二进制或磁盘路径。 */
export const imageAttachmentRefSchema = z.strictObject({
  attachmentId: attachmentIdSchema,
  mediaType: imageMediaTypeSchema,
  bytes: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  name: attachmentDisplayNameSchema.optional(),
});

/** 通用文件附件持久化轻量引用，允许 0 字节空文件。 */
export const fileAttachmentRefSchema = z.strictObject({
  attachmentId: attachmentIdSchema,
  name: attachmentDisplayNameSchema,
  bytes: z.number().int().nonnegative(),
  mediaType: z.string().min(1).max(255).optional(),
});

/** 用户消息中的纯文本内容块。 */
export const textContentBlockSchema = z.strictObject({
  type: z.literal("text"),
  text: z.string(),
});

/** 用户消息中的图片引用内容块。 */
export const imageBlockSchema = z.strictObject({
  type: z.literal("image"),
  attachment: imageAttachmentRefSchema,
});

/** 用户消息中的通用文件引用内容块。 */
export const fileBlockSchema = z.strictObject({
  type: z.literal("file"),
  attachment: fileAttachmentRefSchema,
});

/** 用户消息与待发队列允许的持久化内容块联合。 */
export const userContentBlockSchema = z.discriminatedUnion("type", [
  textContentBlockSchema,
  imageBlockSchema,
  fileBlockSchema,
]);

/** 两阶段流式上传成功后的响应契约。 */
export const attachmentUploadResponseSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    receiptId: z.string().min(1),
    kind: z.literal("image"),
    attachment: imageAttachmentRefSchema,
  }),
  z.strictObject({
    receiptId: z.string().min(1),
    kind: z.literal("file"),
    attachment: fileAttachmentRefSchema,
  }),
]);

/** 附件上传、消费与含附件队列编辑相关的公开结构化错误码。 */
export const attachmentErrorCodeSchema = z.enum([
  "attachment/receipt-invalid",
  "attachment/limit-exceeded",
  "attachment/image-unsupported",
  "attachment/invalid-image",
  "attachment/invalid-session",
  "attachment/invalid-body",
  "attachment/integrity-failed",
  "attachment/too-large",
  "attachment/not-found",
  "inbox/edit-unsupported",
]);

/** 不透明附件标识字符串类型。 */
export type AttachmentId = z.infer<typeof attachmentIdSchema>;
/** 首版受支持的图片媒体类型。 */
export type ImageMediaType = z.infer<typeof imageMediaTypeSchema>;
/** 图片附件轻量引用类型。 */
export type ImageAttachmentRef = z.infer<typeof imageAttachmentRefSchema>;
/** 通用文件附件轻量引用类型。 */
export type FileAttachmentRef = z.infer<typeof fileAttachmentRefSchema>;
/** 图片内容块类型。 */
export type ImageBlock = z.infer<typeof imageBlockSchema>;
/** 通用文件内容块类型。 */
export type FileBlock = z.infer<typeof fileBlockSchema>;
/** 用户消息与待发队列内容块类型。 */
export type UserContentBlock = z.infer<typeof userContentBlockSchema>;
/** 附件上传响应类型。 */
export type AttachmentUploadResponse = z.infer<typeof attachmentUploadResponseSchema>;
/** 附件及队列编辑公开错误码联合类型。 */
export type AttachmentErrorCode = z.infer<typeof attachmentErrorCodeSchema>;
