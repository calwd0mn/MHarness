/** Inbox 队列操作的 HTTP 契约。 */
import { z } from "zod";

/** 操作编号在会话内去重；编辑文本去除首尾空白后不能为空。 */
export const inboxActionRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ operationId: z.string().min(1), action: z.literal("edit"), text: z.string().trim().min(1) }),
  z.strictObject({ operationId: z.string().min(1), action: z.literal("remove") }),
  z.strictObject({ operationId: z.string().min(1), action: z.literal("steer") }),
]);
/** 已校验的队列操作。 */
export type InboxActionRequest = z.infer<typeof inboxActionRequestSchema>;
