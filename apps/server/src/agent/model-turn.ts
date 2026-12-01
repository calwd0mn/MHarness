import { localConfig } from "../../../../config/local.ts";
import { randomUUID } from "node:crypto";
import type { Session } from "@mharness/session/server";
import { LlmError } from "../model/adapter.ts";
import type {
  LlmFinishReason,
  ModelTool,
} from "../model/adapter.ts";
import type { LlmRuntime, ModelConfig } from "../model/runtime.ts";
import { AssistantStreamAttempt, type AssistantStreamFrame } from "./assistant-stream.ts";
import { createRequestPreparer, type StepSnapshot } from "./request-context.ts";
import { ApprovalService } from "../approval/service.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { runToolBatch } from "../tools/batch.ts";
import { appendToolResult } from "../tools/result-event.ts";
import { createTurnCompactionOperations, type TurnCompactionOperations, type TurnCompactionSettlement } from "./turn-compaction.ts";
import { CompactionCheckpointError, CompactionTerminalCommitError } from "./compaction-lifecycle.ts";

/** Step 或 Turn 终态持久化提交失败，导致会话残留未闭合范围，需触发运行对象自动驱逐。 */
export class TerminalCommitError extends Error {
  constructor(readonly terminal: "step/end" | "turn/end", cause: unknown) {
    super(`终态事件 ${terminal} 持久化提交失败`, { cause });
    this.name = "TerminalCommitError";
  }
}

/** 供会话观察层同步发布的内部模型帧和执行错误。 */
export type ExecutionNotice = AssistantStreamFrame | { type: "agent/error"; turn: number; message: string };

/** 一次已受理 Turn 的运行上下文。publish 同步交付实时通知。 */
export type ModelTurnContext = {
  /** 已接受本轮输入的会话。 */
  session: Session;
  /** 会话内从 1 开始的轮次。 */
  turn: number;
  /** 本次请求所在的步骤，从 1 开始。 */
  step: number;
  /** 取消当前请求；不代表远端已停止。 */
  signal: AbortSignal;
  /** 同步交付实时通知；事件日志由 Session 独立发布。 */
  publish: (notice: ExecutionNotice) => void;
  /** 当前 Agent 在原 Turn 占用内执行的摘要结算。 */
  settleCompaction?: TurnCompactionSettlement;
  /** 在后续 Step 的 pre-step 前原子领取已受理引导；失败按存储故障结算。 */
  claimSteering?: () => Promise<void>;
  /** 在正常结束边界原子裁决并领取引导；仅成功领取到引导时返回 true，不继续时关闭当前 Turn 的引导准入。 */
  continueForSteering?: (canContinue: boolean) => Promise<boolean>;
  /** 在 Agent 串行边界内提交 step/end；提交失败时先关闭准入再执行失败通知回调并抛出原错误。 */
  commitStepEnd?: (commit: () => Promise<void>, onFailure: (error: unknown) => void) => Promise<void>;
  /** 在关闭引导准入的同一交接顺序内提交终态。 */
  finishTurn?: (commit: () => Promise<void>, fatal?: boolean) => Promise<void>;
};
/** 等待点可见的本步上下文，不包含模型凭据。 */
export type StepHookContext = Readonly<{
  session: Session; turn: number; step: number; signal: AbortSignal;
  /** 已固定并冻结的可记录路由、生成参数、system 和 tools。 */
  header: Readonly<StepSnapshot["header"]>;
}>;
/** 模型驱动的配置供应者；每个 Step 开始时取一次快照。 */
export type ModelTurnOptions = {
  /** 负责归一模型配置并生成统一流。 */
  runtime: LlmRuntime;
  /** 每个 Step 读取配置；无法记录的 endpointId 或生效 topP 会在开步前拒绝。 */
  config: () => ModelConfig;
  /** 每个 Step 读取系统提示词，并与模型配置一同记录。 */
  systemPrompt: () => string;
  /** 每个 Step 读取的模型可见工具定义。 */
  tools?: () => readonly ModelTool[];
  /** 开步前等待，可用本步固定的压缩操作。AbortError 表示取消，其他拒绝终止本轮；自定义 hook 不得吞掉 CompactionCheckpointError。 */
  preStep?: (context: StepHookContext, operations: TurnCompactionOperations) => Promise<void>;
  /** 超限 Attempt 已实时结算并落盘后决定是否重试。普通拒绝保留原失败，AbortError 表示取消，持久化检查点故障以 fail-closed 中止本轮（自定义 hook 不得吞掉 CompactionCheckpointError）。失败信息为独立只读副本，压缩操作绑定原 Step。 */
  recoverOverflow?: (context: StepHookContext & { readonly failure: Readonly<{ code: string; message: string }> }, operations: TurnCompactionOperations) => Promise<boolean>;
  /** 每轮最多发起的模型步数，须为正安全整数；默认使用集中配置。 */
  maxSteps?: number;
  /** 每轮只读工具超时次数上限，须为正安全整数；达到上限时停止本轮，默认使用集中配置。 */
  maxReadOnlyTimeouts?: number;
  /** 提供可信工具定义和正文；未配置时工具调用不派发。 */
  toolRegistry?: ToolRegistry;
  /** 审批服务；未提供时审批渠道不可用。 */
  approvalService?: ApprovalService;
};

type Content = (
  | { type: "text" | "reasoning"; text: string }
  | { type: "tool-call"; id: string; name: string; arguments: string }
)[];

/**
 * 创建有限步数的 Turn 驱动，每条结构化事件经 Commit-Before-Publish 落盘后再推进模型或工具执行。
 * 未配置工具注册表时工具调用提交 TOOL_NOT_STARTED 并以 blocked 结束；耗尽步数时不再派发。
 * 已完成批次中的成功结束意向使 Turn 以 completed 结束，不再请求模型续答。
 * 副作用或未知工具超时以及只读超时预算耗尽时以对应错误码结束；只读预算跨 Step 累计，每轮重置。
 * 已取消时不进入下一步；否则先固定模型配置并等待 preStep 后开步。
 * 每次请求在 `step/start` 与 `request/header` 提交后重新检查取消；存储提交失败优先于同时发生的取消。
 * 超限恢复回调在失败 Attempt 落盘后运行，获准后在原 Step 重建请求并重试。
 * 压缩或修剪持久化提交失败时 fail-closed 发出 agent/error 并关闭已打开的 Step 和 Turn，不再发起后续模型或工具调用。
 * 若 `step/end`、`turn/end` 或轮内 `compaction/end` 终态本身提交失败，则不伪造未落盘终态且不在未闭合子范围上误写 `turn/end`，确保发出一次 `agent/error` 后抛出 `TerminalCommitError` 或传播 `CompactionTerminalCommitError`。
 * @param options - Runtime、每步配置及可选等待和恢复回调。
 * @returns 可注入 Agent 的异步驱动；取消信号传给等待点、模型请求和工具批次。
 * @throws 步数或只读超时上限不是正安全整数时抛出 RangeError。
 */
export function createModelTurnDriver(
  options: ModelTurnOptions,
): (context: ModelTurnContext) => Promise<void> {
  const maxSteps = options.maxSteps ?? localConfig.model.maxSteps;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1)
    throw new RangeError("maxSteps must be a positive safe integer");
  const maxReadOnlyTimeouts = options.maxReadOnlyTimeouts ?? localConfig.tools.maxReadOnlyTimeouts;
  if (!Number.isSafeInteger(maxReadOnlyTimeouts) || maxReadOnlyTimeouts < 1)
    throw new RangeError("maxReadOnlyTimeouts must be a positive safe integer");
  let lastRawConfig: ModelConfig | undefined;
  const prepareRequest = createRequestPreparer({
    ...options,
    config: () => {
      const cfg = options.config();
      lastRawConfig = cfg;
      return cfg;
    },
    tools: options.tools ?? (options.toolRegistry ? () => options.toolRegistry!.definitions() : undefined),
  });
  const approvals = options.approvalService ?? new ApprovalService(null);
  return async ({
    session,
    turn,
    step: initialStep,
    signal,
    publish,
    settleCompaction,
    claimSteering,
    continueForSteering,
    commitStepEnd,
    finishTurn,
  }) => {
    let step = initialStep;
    const timeoutBudget = { count: 0, max: maxReadOnlyTimeouts };
    let turnErrorPublished = false;
    let terminalFaultError: TerminalCommitError | CompactionTerminalCommitError | undefined;
    let turnReason:
      | { kind: "completed" | "max-tokens" | "blocked" }
      | { kind: "aborted"; reason: string }
      | { kind: "error"; error: { code: string; message: string } } = {
      kind: "completed",
    };
    try {
      for (let count = 0; count < maxSteps; count++, step++) {
        if (signal.aborted) { turnReason = { kind: "aborted", reason: "user" }; break; }
        let continued = false;
        let attempt: AssistantStreamAttempt | undefined;
        let stepOpen = false;
        let storageCode = "UNKNOWN";
        let storageFailed = false;
        let errorPublished = false;
        const storageFailure = (error: unknown) => {
          storageFailed = true;
          if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && (error.code === "ERR_SQLITE_ERROR" || /^SQLITE_[A-Z0-9_]{1,40}$/.test(error.code))) storageCode = error.code;
        };
        const commitEvent = async <T>(operation: () => Promise<T>): Promise<T> => {
          try {
            return await operation();
          } catch (error) {
            storageFailure(error);
            throw error;
          }
        };
        try {
          if (count > 0 && claimSteering) await commitEvent(claimSteering);
          if (signal.aborted) { turnReason = { kind: "aborted", reason: "user" }; break; }
          const fixed = prepareRequest.snapshot();
          const stepModelConfig = lastRawConfig;
          if (signal.aborted) { turnReason = { kind: "aborted", reason: "user" }; break; }
          const hookContext: StepHookContext = Object.freeze({
            session, turn, step, signal, header: fixed.header,
          });
          const operations = createTurnCompactionOperations(hookContext, fixed, options.runtime, settleCompaction);
          try {
            await options.preStep?.(hookContext, operations);
          } catch (error) {
            if (error instanceof CompactionCheckpointError) {
              storageFailure(error.cause);
              throw error;
            }
            if (error instanceof Error && error.name === "AbortError") {
              turnReason = { kind: "aborted", reason: "user" };
              break;
            }
            throw error;
          }
          if (signal.aborted) { turnReason = { kind: "aborted", reason: "user" }; break; }
          await commitEvent(() => session.commit({ type: "step/start", data: { turn, step } }));
          stepOpen = true;
          let overflowRetries = 0;
          while (true) {
            const { prepared, input } = await prepareRequest(session, false, fixed, storageFailure);
            if (signal.aborted) {
              await commitEvent(() => session.commit({
                type: "assistant/attempt",
                data: {
                  turn,
                  step,
                  outcome: "cancelled",
                  reason: "aborted",
                  stream: [],
                  includeInModelContext: false,
                },
              }));
              turnReason = { kind: "aborted", reason: "user" };
              return;
            }
            const stream = prepared.generate(input, signal);
            if (signal.aborted) {
              try {
                await stream[Symbol.asyncIterator]().return?.();
              } catch {
                // 释放失败不能把已经确认的取消改写成模型失败。
              }
              await commitEvent(() => session.commit({
                type: "assistant/attempt",
                data: { turn, step, outcome: "cancelled", reason: "aborted", stream: [], includeInModelContext: false },
              }));
              turnReason = { kind: "aborted", reason: "user" };
              return;
            }
            attempt = new AssistantStreamAttempt(randomUUID(), turn, step, publish);
            attempt.start();
            const { accumulator, assembler } = attempt;
            let finish: LlmFinishReason = new LlmError("STREAM_CLOSED").toFinishReason();
            for await (const incoming of stream) {
              try { attempt.push(incoming); }
              catch { finish = new LlmError("PROTOCOL").toFinishReason(); break; }
              if (incoming.type === "finish") { finish = incoming.reason; break; }
            }
            const content = assembler.content;
            const calls = content.filter((part): part is Extract<Content[number], { type: "tool-call" }> => part.type === "tool-call");
            const text = content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
            const usage = assembler.usage;

            if ((finish.kind === "stop" && calls.length) || (finish.kind === "tool-calls" && !assembler.completeTools)) {
              finish = new LlmError("PROTOCOL").toFinishReason();
            }
            if (finish.kind === "stop" && !content.some((part) => part.type !== "tool-call" && part.text.length > 0)) {
              finish = new LlmError("EMPTY_RESPONSE").toFinishReason();
            }
            let event: {
              type: "assistant/message" | "assistant/attempt";
              seq: number;
            };
            if (finish.kind === "stop" || finish.kind === "tool-calls") {
              turnReason = { kind: finish.kind === "tool-calls" ? "blocked" : "completed" };
              event = await attempt.commit(() => commitEvent(() => session.commit({
                type: "assistant/message",
                surfaceOp: "append",
                data: {
                  turn,
                  step,
                  message: {
                    id: randomUUID(),
                    role: "assistant",
                    source: prepared.route,
                    content,
                  },
                  finishReason: { kind: finish.kind === "tool-calls" ? "tool_calls" : "stop" },
                  stream: accumulator.stream,
                  ...(usage ? { usage } : {}),
                  includeInModelContext: true,
                },
              })));
            } else {
              const outcome =
                finish.kind === "aborted"
                  ? "cancelled"
                  : finish.kind === "max-tokens"
                    ? "truncated"
                    : "failed";
              const reason =
                finish.kind === "max-tokens"
                  ? "output_limit"
                  : finish.kind === "error"
                    ? finish.failure
                    : "aborted";
              event = await attempt.commit(() => commitEvent(() => session.commit({
                type: "assistant/attempt",
                data: {
                  turn,
                  step,
                  outcome,
                  reason,
                  stream: accumulator.stream,
                  ...(outcome !== "failed" && text ? { text } : {}),
                  includeInModelContext: false,
                },
              })));
              turnReason =
                finish.kind === "aborted"
                  ? { kind: "aborted", reason: "user" }
                  : finish.kind === "max-tokens"
                    ? { kind: "max-tokens" }
                    : finish.kind === "error"
                      ? { kind: "error", error: finish.failure }
                      : { kind: "completed" };
            }
            if (overflowRetries < localConfig.compaction.maxOverflowRetries &&
              finish.kind === "error" && finish.failure.code === "CONTEXT_WINDOW_EXCEEDED" && options.recoverOverflow) {
              attempt.abandon();
              attempt = undefined;
              if (signal.aborted) { turnReason = { kind: "aborted", reason: "user" }; break; }
              let approved = false;
              try {
                approved = await options.recoverOverflow(Object.freeze({ ...hookContext, failure: Object.freeze({ ...finish.failure }) }), operations);
              } catch (error) {
                if (error instanceof CompactionCheckpointError) {
                  storageFailure(error.cause);
                  throw error;
                }
                if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
                  turnReason = { kind: "aborted", reason: "user" };
                  break;
                }
              }
              if (signal.aborted) { turnReason = { kind: "aborted", reason: "user" }; break; }
              if (approved) { overflowRetries++; continue; }
            }
            if (event.type === "assistant/message" && calls.length) {
              const toolCalls = content.filter((part): part is Extract<Content[number], { type: "tool-call" }> => part.type === "tool-call");
              const canDispatch = finish.kind === "tool-calls" && options.toolRegistry && count + 1 < maxSteps && !signal.aborted;
              if (canDispatch) {
                const batch = await runToolBatch(
                  session,
                  options.toolRegistry!,
                  approvals,
                  { turn, step },
                  toolCalls,
                  signal,
                  storageFailure,
                  timeoutBudget,
                  undefined,
                  stepModelConfig,
                );
                if (batch.kind === "completed") {
                  if (batch.concludeTurn) turnReason = { kind: "completed" };
                  else continued = true;
                }
                else if (batch.kind === "aborted") turnReason = { kind: "aborted", reason: "user" };
                else if (batch.kind === "rejected") turnReason = { kind: "blocked" };
                else if (batch.kind === "timeout") turnReason = { kind: "error", error: { code: "TOOL_TIMEOUT", message: "工具超时，最终结果未确认" } };
                else if (batch.kind === "read-only-timeout-budget") turnReason = { kind: "error", error: { code: "READ_ONLY_TIMEOUT_BUDGET_EXHAUSTED", message: "只读工具超时预算已耗尽" } };
                else turnReason = { kind: "error", error: { code: "UNKNOWN", message: "本轮执行失败" } };
              } else {
                const message = signal.aborted ? "用户取消，工具未执行。" : "工具尚未派发";
                const code = signal.aborted ? "ABORTED_BEFORE_DISPATCH" : "TOOL_NOT_STARTED";
                try {
                  for (const call of toolCalls) {
                    await appendToolResult(session, { turn, step, callId: call.id, messageId: randomUUID() }, { isError: true, error: { message, info: { name: "ToolError", code } }, content: [{ type: "text", text: message }] });
                  }
                } catch (error) {
                  storageFailure(error);
                  throw error;
                }
                if (signal.aborted) turnReason = { kind: "aborted", reason: "user" };
                else if (options.toolRegistry && count + 1 >= maxSteps && finish.kind === "tool-calls") turnReason = { kind: "error", error: { code: "MAX_STEPS", message: "模型步数预算已耗尽" } };
              }
            }
            break;
          }
        } catch (error) {
          if (error instanceof CompactionTerminalCommitError) {
            terminalFaultError = error;
          }
          if (!storageFailed && signal.aborted) {
            turnReason = { kind: "aborted", reason: "user" };
          } else {
            turnReason = {
              kind: "error",
              error: { code: storageCode, message: "本轮执行失败" },
            };
            errorPublished = true;
            turnErrorPublished = true;
            publish({ type: "agent/error", turn, message: "本轮执行失败" });
          }
        } finally {
          attempt?.abandon();
          if (stepOpen && !terminalFaultError) {
            const commitEnd = async () => { await session.commit({ type: "step/end", data: { turn, step } }); };
            const handleFailure = (error: unknown) => {
              continued = false;
              terminalFaultError ??= new TerminalCommitError("step/end", error);
              if (!errorPublished) {
                storageFailure(error);
                turnReason = {
                  kind: "error",
                  error: { code: storageCode, message: "本轮执行失败" },
                };
                errorPublished = true;
                turnErrorPublished = true;
                publish({ type: "agent/error", turn, message: "本轮执行失败" });
              }
            };
            try {
              if (commitStepEnd) await commitStepEnd(commitEnd, handleFailure);
              else await commitEnd();
            } catch (error) {
              if (!commitStepEnd) handleFailure(error);
            }
          }
        }
        if (!continued && turnReason.kind === "completed" && !terminalFaultError && !signal.aborted) {
          try {
            continued = await continueForSteering?.(count + 1 < maxSteps) ?? false;
          } catch (error) {
            storageFailure(error);
            turnReason = {
              kind: "error",
              error: { code: storageCode, message: "本轮执行失败" },
            };
            if (!turnErrorPublished) {
              turnErrorPublished = true;
              publish({ type: "agent/error", turn, message: "本轮执行失败" });
            }
            continued = false;
          }
        }
        if (!continued) break;
        if (signal.aborted) {
          turnReason = { kind: "aborted", reason: "user" };
          break;
        }
      }
    } finally {
      if (terminalFaultError) {
        // step/end 或轮内 compaction/end 已提交失败时不得再提交 turn/end，避免瞬时恢复后产生缺少子终态的永久损坏日志。
        if (!turnErrorPublished) {
          turnErrorPublished = true;
          publish({ type: "agent/error", turn, message: "本轮执行失败" });
        }
        await finishTurn?.(async () => {}, true);
        throw terminalFaultError;
      }
      try {
        const commitEnd = async () => {
          // 在终态提交前最终裁决：正常结束路径上若取消先到，写入 aborted 防止旧队列被自动派发。
          const finalReason = turnReason.kind === "completed" && signal.aborted
            ? { kind: "aborted" as const, reason: "user" }
            : turnReason;
          await session.commit({ type: "turn/end", data: { turn, reason: finalReason } });
        };
        if (finishTurn) await finishTurn(commitEnd);
        else await commitEnd();
      } catch (error) {
        if (!turnErrorPublished) {
          turnErrorPublished = true;
          publish({ type: "agent/error", turn, message: "本轮执行失败" });
        }
        throw new TerminalCommitError("turn/end", error);
      }
    }
  };
}
