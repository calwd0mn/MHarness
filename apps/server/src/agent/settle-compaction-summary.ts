import { LlmError } from "../model/adapter.ts";
import { CompactionCheckpointError, type CompactionAttemptContext, type CompactionAttemptIdentity } from "./compaction-lifecycle.ts";
import { commitCompactionSummary, type CommitCompactionSummaryOptions, type CommitCompactionSummaryResult } from "./commit-compaction-summary.ts";

/** 原值可为 undefined；present 用于区分领域拒绝与实际抛出该值。 */
export type CompactionOriginalError = { readonly present: false } | { readonly present: true; readonly value: unknown };

/** 已确认的摘要结算结果。 */
export type CompactionSettlementResult =
  | { readonly status: "no-range" }
  | { readonly status: "settled"; readonly outcome: "succeeded"; readonly attempt: CompactionAttemptIdentity; readonly summarySeq: number }
  | { readonly status: "settled"; readonly outcome: "failed" | "cancelled"; readonly attempt: CompactionAttemptIdentity; readonly original: CompactionOriginalError; readonly source: CommitCompactionSummaryResult };

function isCancellation(error: unknown): boolean {
  return (error instanceof LlmError && error.code === "ABORTED") || (error instanceof Error && error.name === "AbortError");
}

/**
 * 在调用方的原占用内执行一次摘要，并为已确认 start 的失败提交独立终态。
 * @param context - 持有占用的会话和取消信号。
 * @param options - 固定的业务模型快照和摘要选区参数。
 * @returns 已确认结局或确认无安全范围。
 * @throws start 前的本地拒绝以原值传播；持久化检查点失败抛出 CompactionCheckpointError（start 失败时先入队闭合 compaction/end，success 失败时不补写第二个终态）。
 */
export async function settleCompactionSummary(context: CompactionAttemptContext, options: CommitCompactionSummaryOptions): Promise<CompactionSettlementResult> {
  const source = await commitCompactionSummary(context, options);
  if (source.status === "no-range") return source;
  if (source.status === "succeeded") return { status: "settled", outcome: "succeeded", attempt: source.attempt, summarySeq: source.summarySeq };

  if (source.status === "commit-checkpoint-failed") {
    if (source.side === "start") {
      context.session.append({
        type: "compaction/end",
        data: {
          ...source.attempt,
          status: "failed",
          reason: JSON.stringify({ status: "failed", code: "start-checkpoint-failed", message: "压缩开始检查点失败" }),
        },
      });
    }
    throw new CompactionCheckpointError(source.error);
  }

  const original: CompactionOriginalError = source.status === "generation-failed" || source.status === "acceptance-failed" || source.status === "success-commit-failed"
    ? { present: true, value: source.error }
    : source.status === "model-not-completed" && source.adapterError
      ? { present: true, value: source.adapterError.value }
      : { present: false };
  const cancelled = source.status === "model-not-completed" ? source.finishReason.kind === "aborted"
    : (source.status === "generation-failed" || source.status === "success-commit-failed") && (source.cancelled === true || isCancellation(source.error));
  const outcome = cancelled ? "cancelled" : "failed";
  const reason = JSON.stringify({ status: outcome, code: cancelled ? "cancelled" : source.status, message: cancelled ? "摘要已取消" : "摘要未完成" });
  context.session.append({ type: "compaction/end", data: { ...source.attempt, status: outcome, reason } });
  try {
    await context.session.flush();
  } catch (error) {
    throw new CompactionCheckpointError(error);
  }
  return { status: "settled", outcome, attempt: source.attempt, original, source };
}
