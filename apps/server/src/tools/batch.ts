import { randomUUID } from "node:crypto";
import type { Session } from "@mharness/session/server";
import { ApprovalCheckpointError, ApprovalService } from "../approval/service.ts";
import type { ApprovalOutcome } from "../approval/contracts.ts";
import type { ModelConfig } from "../model/runtime.ts";
import { ToolDispatch } from "./dispatch.ts";
import type { DispatchOutcome } from "./dispatch.ts";
import { prepareToolOperation } from "./operation.ts";
import { ToolRegistry } from "./registry.ts";
import { HarnessError, normalizeToolError, type ToolResult } from "./result.ts";
import { appendToolResult } from "./result-event.ts";
import { localConfig } from "../../../../config/local.ts";

type Call = { readonly id: string; readonly name: string; readonly arguments: string };
type CallId = { readonly turn: number; readonly step: number; readonly callId: string; readonly messageId: string };
type BatchStopReason = "aborted" | "rejected" | "failed" | "timeout" | "read-only-timeout-budget";
type SideEffect = "read-only" | "side-effect" | "unknown";
type ParallelSlot =
  | { readonly kind: "already-settled" }
  | { readonly kind: "pre-dispatch-aborted"; readonly id: CallId }
  | { readonly kind: "pre-dispatch-not-started"; readonly id: CallId }
  | { readonly kind: "dispatched"; readonly id: CallId; readonly sideEffect: SideEffect; readonly outcome: DispatchOutcome<ToolResult<unknown>> };

/** 批次结局；结束意向仅供后续 Turn 策略使用。 */
export type ToolBatchOutcome = { kind: "completed"; concludeTurn: boolean } | { kind: BatchStopReason };

/** 由同一 Turn 的多个批次共享；新 Turn 应创建新的计数器。 */
export type ReadOnlyTimeoutBudget = {
  /** 本轮已发生的只读超时次数，批次执行期间递增。 */
  count: number;
  /** 正安全整数；只读超时次数达到此上限时立即停止本轮。 */
  max: number;
};

function failure(code: string, message: string): ToolResult {
  return { isError: true, error: { message, info: { name: code === "TOOL_TIMEOUT" ? "ToolTimeoutError" : "ToolError", code } }, content: [{ type: "text", text: message }] };
}

function isBlockingOutcome(outcome: DispatchOutcome<ToolResult<unknown>>, sideEffect: SideEffect): boolean {
  if (outcome.kind === "dispatch-error") return true;
  if (outcome.kind === "failed") return !(outcome.error instanceof HarnessError);
  if (outcome.kind === "timeout") return sideEffect !== "read-only";
  return false;
}

/**
 * 按声明顺序执行已提交 Assistant 的工具批次；每次调度、操作准备、审批决定与结果均经 Commit-Before-Publish 原子落盘。
 * 调度器按工具的纯同步并发安全判断动态划分独占屏障与有界并发池：仅并发安全且审批策略为 allow 的调用重叠派发正文，
 * 策略准备与 tool/result 落盘严格按模型声明顺序提交；取消、阻断级终止或存储提交故障时会广播组级取消并等待在途派发排空。
 * @param session - 接收调度和配对结果的在线会话。
 * @param registry - 包含可信工具定义的注册表。
 * @param approvals - 负责持久化审批决定的服务。
 * @param identity - 声明所属 Turn 与 Step。
 * @param calls - Assistant 内容中的有序完整调用。
 * @param signal - 当前 Turn 的取消信号，向审批和工具传播。
 * @param onStorageFailure - 任意事件或审批提交失败时接收存储原始错误；审批渠道非存储失败不会调用。
 * @param timeoutBudget - 跨批次累计的只读超时预算；省略时仅在本批累计并使用集中默认上限。
 * @param maxParallelToolCalls - 并发池最大同时在途调用数，必须为正安全整数；省略时采用集中默认值。
 * @param parentModelConfig - 当前步捕获的父会话原始模型配置，供内置委托工具继承。
 * @returns 批次终态及成功调用提出的结束意向；不自行推进模型。
 * @throws `maxParallelToolCalls` 非法时抛出 RangeError；存储提交失败或审批渠道异常时排空在途调用后拒绝并中止后续派发。
 */
export async function runToolBatch(
  session: Session,
  registry: ToolRegistry,
  approvals: ApprovalService,
  identity: { turn: number; step: number },
  calls: readonly Call[],
  signal: AbortSignal,
  onStorageFailure?: (error: unknown) => void,
  timeoutBudget: ReadOnlyTimeoutBudget = { count: 0, max: localConfig.tools.maxReadOnlyTimeouts },
  maxParallelToolCalls: number = localConfig.tools.maxParallelToolCalls,
  parentModelConfig?: ModelConfig,
): Promise<ToolBatchOutcome> {
  if (!Number.isSafeInteger(maxParallelToolCalls) || maxParallelToolCalls <= 0) {
    throw new RangeError("maxParallelToolCalls 必须为正安全整数");
  }

  const commitStorage = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      onStorageFailure?.(error);
      throw error;
    }
  };
  const commitResult = (id: CallId, result: ToolResult<unknown>) =>
    commitStorage(() => appendToolResult(session, id, result));

  let stop: BatchStopReason | undefined;
  let concludeTurn = false;

  const recordStop = (reason: BatchStopReason): void => {
    if (reason === "aborted" && signal.aborted) {
      stop = "aborted";
      return;
    }
    stop ??= reason;
  };

  const settleOutcome = async (id: CallId, sideEffect: SideEffect, outcome: DispatchOutcome<ToolResult<unknown>>): Promise<void> => {
    if (outcome.kind === "completed") {
      await commitResult(id, outcome.value);
      if (!outcome.value.isError && outcome.value.concludeTurn) concludeTurn = true;
    } else if (outcome.kind === "aborted") {
      if (signal.aborted) {
        await commitResult(id, failure(outcome.code, outcome.code === "ABORTED" ? "用户取消，工具结果未确认。" : "用户取消，工具尚未派发。"));
        stop = "aborted";
      } else {
        // 内部组级阻断连带取消不得抢占或覆写后续槽位真正的阻断原因（failed / timeout / read-only-timeout-budget）。
        await commitResult(id, failure(outcome.code, outcome.code === "ABORTED" ? "同批次其他工具中止，工具结果未确认。" : "同批次其他工具中止，工具尚未派发。"));
      }
    } else if (outcome.kind === "timeout") {
      await commitResult(id, failure(outcome.code, "等待工具响应超时，最终结果未确认。"));
      if (sideEffect !== "read-only") recordStop("timeout");
      else if (++timeoutBudget.count >= timeoutBudget.max) recordStop("read-only-timeout-budget");
    } else {
      await commitResult(id, normalizeToolError(outcome.error));
      if (outcome.kind === "dispatch-error" || !(outcome.error instanceof HarnessError)) recordStop("failed");
    }
    if (signal.aborted) stop = "aborted";
  };

  const runExclusiveCall = async (call: Call, remainingAfterCurrent: readonly Call[]): Promise<void> => {
    const id: CallId = { ...identity, callId: call.id, messageId: randomUUID() };
    await commitStorage(() => session.commit({ type: "tool/call", data: { ...identity, callId: call.id, name: call.name, arguments: call.arguments } }));
    const prepared = await commitStorage(() => prepareToolOperation(session, registry, { ...identity, callId: call.id }));
    if (prepared.kind === "settled") return;
    if (signal.aborted) {
      await commitResult(id, failure("ABORTED_BEFORE_DISPATCH", "用户取消，工具尚未派发。"));
      stop = "aborted";
      return;
    }
    if (prepared.decision === "ask") {
      let outcome: ApprovalOutcome;
      try {
        outcome = await approvals.request(session, prepared.operation, "工具需要审批。", signal);
      } catch (error) {
        if (error instanceof ApprovalCheckpointError) {
          onStorageFailure?.(error.cause);
          throw error;
        }
        // 非存储渠道异常时尽力补齐未派发结果，并保护清理阶段的存储错误上报。
        try {
          await appendToolResult(session, id, failure("TOOL_NOT_STARTED", "审批未完成，工具尚未派发。"));
          for (const remaining of remainingAfterCurrent) {
            await appendToolResult(session, { ...identity, callId: remaining.id, messageId: randomUUID() }, failure("TOOL_NOT_STARTED", "工具尚未派发。"));
          }
        } catch (storageError) {
          onStorageFailure?.(storageError);
        }
        throw error;
      }
      if (outcome !== "allowed-once") {
        const cancelled = outcome === "cancelled" || signal.aborted;
        await commitResult(id, failure(cancelled ? "ABORTED_BEFORE_DISPATCH" : outcome === "rejected" ? "APPROVAL_REJECTED" : "APPROVAL_UNAVAILABLE", cancelled ? "用户取消，工具尚未派发。" : outcome === "rejected" ? "用户拒绝了工具调用。" : "审批渠道不可用。"));
        if (cancelled) stop = "aborted";
        else if (outcome === "rejected") recordStop("rejected");
        return;
      }
    }
    const gate = new ToolDispatch<ToolResult<unknown>>();
    const cancel = () => gate.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    let outcome: DispatchOutcome<ToolResult<unknown>>;
    try {
      outcome = await gate.dispatch(
        (toolSignal) => prepared.call.executeNormalized(toolSignal, prepared.operation.data.operationId, {
          session,
          callId: call.id,
          ...(parentModelConfig ? { parentModelConfig } : {}),
        }),
        prepared.call.governance,
      );
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    await settleOutcome(id, prepared.call.governance.sideEffect, outcome);
  };

  const runParallelGroup = async (groupCalls: readonly Call[]): Promise<number> => {
    const slots: Array<ParallelSlot | undefined> = [];
    const inFlight = new Map<number, Promise<number>>();
    const activeDispatches = new Set<ToolDispatch<ToolResult<unknown>>>();
    let nextToStart = 0;
    let committed = 0;
    let barrierHit = false;
    let draining = false;
    // 提前追踪并发池内已观察到的只读超时数以触发排空；真实预算仍由 commitReady 按声明序累加。
    let observedReadOnlyTimeouts = timeoutBudget.count;

    const cancelInFlight = (): void => {
      for (const gate of activeDispatches) gate.cancel();
    };
    const enterDrain = (): void => {
      draining = true;
      cancelInFlight();
    };
    const onParentAbort = (): void => {
      stop = "aborted";
      enterDrain();
    };
    signal.addEventListener("abort", onParentAbort, { once: true });

    const commitReady = async (): Promise<void> => {
      while (committed < nextToStart && slots[committed] !== undefined) {
        const slot = slots[committed]!;
        committed++;
        if (slot.kind === "already-settled") continue;
        if (slot.kind === "pre-dispatch-aborted") {
          await commitResult(slot.id, failure("ABORTED_BEFORE_DISPATCH", "用户取消，工具尚未派发。"));
          recordStop("aborted");
          enterDrain();
          continue;
        }
        if (slot.kind === "pre-dispatch-not-started") {
          if (signal.aborted) {
            await commitResult(slot.id, failure("ABORTED_BEFORE_DISPATCH", "用户取消，工具尚未派发。"));
            stop = "aborted";
          } else {
            await commitResult(slot.id, failure("TOOL_NOT_STARTED", "工具尚未派发。"));
          }
          continue;
        }
        await settleOutcome(slot.id, slot.sideEffect, slot.outcome);
        if (stop) enterDrain();
      }
    };

    const fillPool = async (): Promise<void> => {
      while (!stop && !signal.aborted && !draining && !barrierHit && nextToStart < groupCalls.length && inFlight.size < maxParallelToolCalls) {
        const call = groupCalls[nextToStart]!;
        // 启动前动态重检：前序调用可能改变外部状态，一旦变为非并发安全立即停池形成独占屏障。
        if (nextToStart > 0 && !registry.isConcurrencySafe(call.name, call.arguments)) {
          barrierHit = true;
          break;
        }
        const idx = nextToStart;
        const id: CallId = { ...identity, callId: call.id, messageId: randomUUID() };
        await commitStorage(() => session.commit({ type: "tool/call", data: { ...identity, callId: call.id, name: call.name, arguments: call.arguments } }));
        const prepared = await commitStorage(() => prepareToolOperation(session, registry, { ...identity, callId: call.id }));
        nextToStart++;
        if (prepared.kind === "settled") {
          slots[idx] = { kind: "already-settled" };
          continue;
        }
        if (signal.aborted) {
          // 延后至 commitReady 提交，避免抢先于前序在途调用落盘破坏声明顺序。
          slots[idx] = { kind: "pre-dispatch-aborted", id };
          stop = "aborted";
          enterDrain();
          break;
        }
        if (stop || draining) {
          // 等待准备期间前序调用已触发阻断级排空，禁止再派发正文并延后按声明序落盘 TOOL_NOT_STARTED。
          slots[idx] = { kind: "pre-dispatch-not-started", id };
          enterDrain();
          break;
        }
        if (prepared.decision !== "allow") {
          throw new Error(`并发池收到非 allow 审批策略的工具调用: ${call.name}`);
        }
        const gate = new ToolDispatch<ToolResult<unknown>>();
        activeDispatches.add(gate);
        if (stop || signal.aborted || draining) gate.cancel();
        const sideEffect = prepared.call.governance.sideEffect;
        const task = gate.dispatch(
          (toolSignal) => prepared.call.executeNormalized(toolSignal, prepared.operation.data.operationId, {
            session,
            callId: call.id,
            ...(parentModelConfig ? { parentModelConfig } : {}),
          }),
          prepared.call.governance,
        ).then((outcome) => {
          activeDispatches.delete(gate);
          slots[idx] = { kind: "dispatched", id, sideEffect, outcome };
          // 乱序完成且已确定触发阻断级故障或耗尽只读超时预算时立即停池排空并广播组级取消，避免无超时协作工具死等或继续填池。
          const exhaustedReadOnlyBudget = outcome.kind === "timeout" && sideEffect === "read-only" && ++observedReadOnlyTimeouts >= timeoutBudget.max;
          if (isBlockingOutcome(outcome, sideEffect) || exhaustedReadOnlyBudget) enterDrain();
          return idx;
        });
        inFlight.set(idx, task);
      }
    };

    try {
      await fillPool();
      await commitReady();
      while (inFlight.size > 0) {
        const doneIdx = await Promise.race(inFlight.values());
        inFlight.delete(doneIdx);
        await commitReady();
        if (!stop && !signal.aborted && !draining && !barrierHit) {
          await fillPool();
          await commitReady();
        }
      }
    } catch (error) {
      // 存储提交故障或内部异常时先广播组级取消并排空在途派发，防止无超时协作工具泄漏。
      cancelInFlight();
      await Promise.allSettled(inFlight.values());
      throw error;
    } finally {
      signal.removeEventListener("abort", onParentAbort);
    }
    return nextToStart;
  };

  let index = 0;
  while (index < calls.length) {
    if (stop || signal.aborted) {
      if (signal.aborted) stop = "aborted";
      else stop ??= "aborted";
      for (const remaining of calls.slice(index)) {
        const id: CallId = { ...identity, callId: remaining.id, messageId: randomUUID() };
        await commitResult(id, failure(stop === "aborted" ? "ABORTED_BEFORE_DISPATCH" : "TOOL_NOT_STARTED", stop === "aborted" ? "用户取消，工具尚未派发。" : "工具尚未派发。"));
      }
      break;
    }
    const first = calls[index]!;
    if (registry.isConcurrencySafe(first.name, first.arguments)) {
      const consumed = await runParallelGroup(calls.slice(index));
      index += consumed;
    } else {
      await runExclusiveCall(first, calls.slice(index + 1));
      index += 1;
    }
  }
  return stop ? { kind: stop } : { kind: "completed", concludeTurn };
}
