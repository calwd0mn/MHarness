import type { StepHookContext } from "./model-turn.ts";
import type { CompactionWarning, TurnCompactionOperations } from "./turn-compaction.ts";
import { CompactionCheckpointError } from "./compaction-lifecycle.ts";

/**
 * 对已确认的业务上下文超限执行一次修剪和摘要，并依据持久化替换决定是否重试。
 * @param context - 当前 Step 的固定上下文；调用前须确认失败 Attempt 的普通检查点。
 * @param operations - 与当前 Step 绑定的计量和压缩操作。
 * @param warn - 接收不包含模型原文的稳定告警原因。
 * @returns 仅在已确认替换、代数前进且本轮未取消时返回 true。
 * @throws 持久化检查点失败（CompactionCheckpointError）或其他修剪、计量错误向调用方传播。
 */
export async function recoverContextOverflow(context: StepHookContext, operations: TurnCompactionOperations, warn: CompactionWarning): Promise<boolean> {
  const generation = context.session.replaceGeneration;
  if (context.signal.aborted) return false;
  const pruning = await operations.prune();
  if (context.signal.aborted) return false;
  let confirmed = pruning.status === "pruned";
  operations.measure();
  if (context.signal.aborted) return false;
  let summary;
  try { summary = await operations.summarize(0); }
  catch (error) {
    if (error instanceof CompactionCheckpointError) throw error;
    if (!context.signal.aborted) warn("summary-preparation-failed");
    return !context.signal.aborted && confirmed && context.session.replaceGeneration > generation;
  }
  if (summary.status === "settled") {
    if (summary.outcome === "succeeded") confirmed = true;
    else if (summary.outcome === "failed") {
      const source = summary.source;
      if (source.status === "rejected" && source.reason === "not-smaller") warn("summary-not-smaller");
      else if (source.status === "model-not-completed" && source.finishReason.kind === "error" && source.finishReason.failure.code === "CONTEXT_WINDOW_EXCEEDED") warn("summary-context-overflow");
      else warn("summary-failed");
    }
  }
  return !context.signal.aborted && confirmed && context.session.replaceGeneration > generation;
}
