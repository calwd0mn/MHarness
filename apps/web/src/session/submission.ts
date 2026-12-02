import type { PromptRequest, RawSessionEventFrame } from "@mharness/session/contracts";
import { serializePromptContent, type PendingAttachmentView } from "./attachments.ts";

/** 单次提交在受理确认前保留编号与完整载荷，以便网络结果不明时原样重发。 */
export interface Submission {
  requestId: string;
  text: string;
  status: "sending" | "uncertain" | "accepted" | "busy" | "rejected";
  /** 明确被服务端拒绝时展示给用户的简要原因。 */
  error?: string;
  /** 本次提交对应的完整请求内容块（含附件 `receiptId`），用于 `uncertain` 重试。 */
  content?: PromptRequest["content"];
  /** 本次提交的本地占位附件视图（含暂态 `previewUrl`），用于未落盘前渲染缩略图。 */
  attachments?: readonly PendingAttachmentView[];
  /** 完整请求载荷的确定性序列化键，用于区分不同纯附件消息避免 `requestId` 碰撞。 */
  payloadKey?: string;
}

/** 构造单次提交时的可选附件与完整载荷参数。 */
export interface MakeSubmissionOptions {
  readonly content?: PromptRequest["content"];
  readonly attachments?: readonly PendingAttachmentView[];
}

function resolvePayloadKey(text: string, content?: PromptRequest["content"], payloadKey?: string): string {
  if (payloadKey !== undefined) return payloadKey;
  if (content !== undefined) return serializePromptContent(content);
  return serializePromptContent([{ type: "text", text }]);
}

/**
 * 构造新的本地提交记录；当上一次提交处于 `uncertain` 且完整载荷（`payloadKey`）完全一致时沿用原 `requestId`，否则生成新编号。
 * @param previous - 上一次提交记录。
 * @param text - 本次提交正文文本（纯附件时为空字符串）。
 * @param createId - 新 `requestId` 生成器。
 * @param options - 可选的完整 `content` 载荷与本地占位附件视图。
 */
export function makeSubmission(
  previous: Submission | undefined,
  text: string,
  createId: () => string,
  options?: MakeSubmissionOptions,
): Submission {
  const nextPayloadKey = resolvePayloadKey(text, options?.content);
  const previousPayloadKey = previous
    ? resolvePayloadKey(previous.text, previous.content, previous.payloadKey)
    : undefined;
  return {
    requestId:
      previous?.status === "uncertain" && previousPayloadKey === nextPayloadKey
        ? previous.requestId
        : createId(),
    text,
    status: "sending",
    ...(options?.content ? { content: options.content } : {}),
    ...(options?.attachments && options.attachments.length > 0 ? { attachments: options.attachments } : {}),
    payloadKey: nextPayloadKey,
  };
}
/**
 * 根据当前窗口的原始事件确认单次提交是否已落盘受理。
 * 仅本会话继承边界之后的真实用户追加（`user/message`）或自有入队（`agent/inbox/spliced` 的 `enqueue`）可作为确认凭据。
 * @param submission - 待对账的本地提交记录。
 * @param records - 当前窗口的原始事件帧。
 * @param inheritedEventCount - 分支继承前缀的事件数量边界。
 */
export function confirmFromRecords(
  submission: Submission,
  records: readonly RawSessionEventFrame[],
  inheritedEventCount: number,
): Submission {
  const found = records.some(({ event }) => {
    if (event.seq < inheritedEventCount) return false;
    if (
      event.type === "user/message" &&
      event.surfaceOp === "append" &&
      event.data.source.kind === "user" &&
      "requestId" in event.data &&
      event.data.requestId === submission.requestId
    ) {
      return true;
    }
    return (
      event.type === "agent/inbox/spliced" &&
      event.data.kind === "enqueue" &&
      event.data.item.requestId === submission.requestId
    );
  });
  return found ? { ...submission, status: "accepted", error: undefined } : submission;
}
