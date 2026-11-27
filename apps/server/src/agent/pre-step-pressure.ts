import type { StepHookContext } from "./model-turn.ts";
import type { CompactionWarning, TurnCompactionOperations } from "./turn-compaction.ts";
import { CompactionCheckpointError } from "./compaction-lifecycle.ts";

/**
 * 在业务 Step 前按当前压力修剪并按需结算摘要，每次成功后重新计量。
 * 普通压缩失败会安全告警并返回；已确认的修改不会回滚。
 * 持久化检查点失败（CompactionCheckpointError）直接向上抛出以 fail-closed 中止当前 Turn。
 * @param context - 当前 Turn 的取消信号和会话上下文。
 * @param operations - 绑定本步固定配置、读取当前 surface 的压缩操作。
 * @param warn - 接收不含原始错误或消息内容的原因码。
 * @param compactionRetries - 首次摘要成功后允许的额外摘要次数。
 * @returns 压缩结束或无需压缩后兑现。
 * @throws 持久化检查点失败或当前 Turn 取消时拒绝。
 */
export async function runPreStepPressure(context: StepHookContext, operations: TurnCompactionOperations, warn: CompactionWarning, compactionRetries: number): Promise<void> {
  const check = () => {
    context.signal.throwIfAborted();
  };
  const measured = () => {
    const result = operations.measure();
    if (result.status === "unavailable") warn(result.reason);
    return result;
  };
  try {
    check();
    let result = measured();
    check();
    if (result.status === "unavailable" || !result.triggered) return;
    await operations.prune();
    check();
    result = measured();
    check();
    if (result.status === "unavailable" || !result.triggered) return;
    for (let attempt = 0; attempt <= compactionRetries; attempt++) {
      const summary = await operations.summarize(result.tailBudget);
      if (summary.status === "settled" && summary.outcome === "failed") {
        warn("summary-failed");
        check();
        return;
      }
      check();
      if (summary.status === "no-range") return;
      if (summary.status !== "settled" || summary.outcome !== "succeeded") { warn("summary-failed"); return; }
      result = measured();
      check();
      if (result.status === "unavailable" || !result.triggered) return;
    }
    warn("pressure-remains-high");
  } catch (error) {
    if (error instanceof CompactionCheckpointError) {
      warn("storage-failed");
      throw error;
    }
    if (context.signal.aborted) context.signal.throwIfAborted();
    warn("compaction-failed");
  }
}
