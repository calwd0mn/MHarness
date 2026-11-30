import { CompactionCheckpointError, type CompactionWriteContext } from "./compaction-lifecycle.ts";
import type { PreparedModel } from "../model/runtime.ts";
import type { ModelTool } from "../model/adapter.ts";
import type { ToolResultPruningConfig } from "./tool-result-pruning.ts";
import type { SessionAppendInput, SessionEvent } from "@mharness/session/server";
import { selectToolResultPruning } from "./tool-result-pruning.ts";
import { estimateSurfaceMessageTokens } from "../model/token-meter.ts";

/** 工具结果修剪的单轨提交结果。 */
export type ToolResultPruningResult =
  | { readonly status: "unchanged" }
  | { readonly status: "pruned"; readonly events: readonly SessionEvent[] };

/**
 * 在调用方持有运行占用时通过 `commitBatch` 原子提交当前工具结果的修剪。
 * @param context - 当前会话上下文。
 * @param prepared - 本次请求使用的固定模型，用于估算原结果。
 * @param tools - 本次请求的工具定义。
 * @param config - 修剪预算和标记；省略时使用默认配置，调用方负责判断触发条件。
 * @param signal - 构建与提交前检查的取消信号；进入底层提交后不改变持久化结论。
 * @returns 无候选时为 unchanged，否则返回已确认落盘的成对修剪事件。
 * @throws 取消、配置无效或本地构建校验失败原样抛出；底层存储提交失败包装为 CompactionCheckpointError 且不污染内存。
 */
export async function commitToolResultPruning(
  context: CompactionWriteContext,
  prepared: PreparedModel,
  tools: readonly ModelTool[],
  config?: ToolResultPruningConfig,
  signal?: AbortSignal,
): Promise<ToolResultPruningResult> {
  signal?.throwIfAborted();
  const candidates = selectToolResultPruning(context.session.deriveSurfaceNodes(), config);
  if (!candidates.length) return { status: "unchanged" };
  let preparedBatch = false;
  try {
    const events = await context.session.commitBatch(() => {
      signal?.throwIfAborted();
      const batch: SessionAppendInput[] = [];
      for (const candidate of candidates) {
        const seq = candidate.original.seq;
        batch.push({ type: "compaction/prune", data: { shadowedSeq: seq, beforeTokens: estimateSurfaceMessageTokens(prepared, candidate.original.data.message, tools) } });
        batch.push({ type: "tool/result", surfaceOp: { op: "replace", start: seq, end: seq }, sourceEventSeqs: [seq], data: candidate.data });
      }
      return batch;
    }, {
      onPrepared: () => { preparedBatch = true; },
    });
    return { status: "pruned", events };
  } catch (error) {
    if (preparedBatch) throw new CompactionCheckpointError(error);
    throw error;
  }
}
