import { z } from "zod";

/** HTTP prompt 请求中允许的有序内容块：纯文本或已上传的暂存凭证引用。 */
export const promptContentPartSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({ type: z.literal("attachment"), receiptId: z.string().min(1) }),
]);

/** 客户端编号及待受理内容块；会话标识来自路径。允许纯附件提交，拒绝全空白文本且无附件。 */
export const promptRequestSchema = z.strictObject({
  requestId: z.string().min(1),
  content: z.array(promptContentPartSchema)
    .min(1)
    .refine(
      (parts) => parts.some((part) => part.type === "attachment" || part.text.trim().length > 0),
      "提交内容至少包含有效文本或附件凭证",
    ),
});
/** 首次受理和已受理编号重发均返回同一确认。 */
export const promptResponseSchema = z.strictObject({ accepted: z.literal(true) });
/** HTTP prompt 请求中的单个内容块。 */
export type PromptContentPart = z.infer<typeof promptContentPartSchema>;
/** HTTP prompt 请求正文。 */
export type PromptRequest = z.infer<typeof promptRequestSchema>;
/** prompt 受理确认。 */
export type PromptResponse = z.infer<typeof promptResponseSchema>;
