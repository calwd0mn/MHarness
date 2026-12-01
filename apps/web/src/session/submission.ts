import type { RawSessionEventFrame } from "@mharness/session/contracts";

/** 单次提交在受理确认前保留编号，以便网络结果不明时重发。 */
export interface Submission {
  requestId: string;
  text: string;
  status: "sending" | "uncertain" | "accepted" | "busy" | "rejected";
  /** 明确被服务端拒绝时展示给用户的简要原因。 */
  error?: string;
}
/** 同一未确认正文重发沿用编号，其他提交生成新编号。 */
export function makeSubmission(
  previous: Submission | undefined,
  text: string,
  createId: () => string,
): Submission {
  return {
    requestId:
      previous?.status === "uncertain" && previous.text === text
        ? previous.requestId
        : createId(),
    text,
    status: "sending",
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
