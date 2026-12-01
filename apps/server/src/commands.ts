import { randomUUID } from "node:crypto";
import { selectForkCut } from "@mharness/session/server";
import { sessionParamsSchema, type CompactRequest, type CompactResponse, type InboxActionRequest, type PromptRequest, type PromptResponse } from "@mharness/session/contracts";
import { AgentManager } from "./agent/manager.ts";
import { AgentError } from "./agent/react-agent.ts";
import { CompactionCheckpointError } from "./agent/compaction-lifecycle.ts";
import type { CompactionSettlementResult } from "./agent/settle-compaction-summary.ts";
import type { CommitCompactionSummaryOptions } from "./agent/commit-compaction-summary.ts";

type CompactCommandResult = CompactResponse | { code: "compaction_id_conflict" } | { commandId: string; result: { kind: "error"; text: string } };

/** 按命令选择激活策略；prompt 和手动压缩按需加载，取消只查询已加载实例。 */
export class SessionCommandController {
  /**
   * 绑定会话命令的 Agent 管理器及可选摘要配置。
   * @param agents - 会话执行对象及其写入资源的所有者。
   * @param prepareCompaction - 可选的生产摘要配置供应者，在取得维护占用后调用。
   */
  constructor(
    private readonly agents: AgentManager,
    prepareCompaction?: () => CommitCompactionSummaryOptions,
  ) {
    if (prepareCompaction) this.compact = request => this.#compact(request, prepareCompaction);
  }
  /**
   * 从同一次父会话观察快照派生子会话，并以持久化的初始前缀发布子 Agent。
   * @param request - 父会话标识须符合会话标识契约；事件位置缺省时选择最近已结束的 Turn。
   * @returns 子会话初始批次得到确认并完成发布后的会话标识。
   * @throws 父会话标识无效或不存在、找不到闭合 Turn、锚点无效、关闭或初始化失败时拒绝。
   */
  async fork({ sessionId: parentSession, atSeq }: { sessionId: string; atSeq?: number }): Promise<{ sessionId: string }> {
    sessionParamsSchema.parse({ sessionId: parentSession });
    if (atSeq !== undefined && (!Number.isSafeInteger(atSeq) || atSeq < 0)) {
      throw new RangeError("分支锚点必须是非负安全整数");
    }
    if (await this.agents.isSubagent(parentSession)) throw new AgentError("subagent_read_only");
    const sessionId = randomUUID();
    await this.agents.initializeFork({ sessionId, createdAt: Date.now(), parentSession, isSeeded: true }, async () => {
      const events = await this.agents.readForkSource(parentSession);
      const cut = selectForkCut(events, atSeq);
      if (cut === undefined) throw new AgentError("session/fork-unavailable");
      return events.slice(0, cut);
    });
    return { sessionId };
  }
  /** 首次提交按需加载 Agent；原子落盘受理或重发命中均返回确认，不等待执行结束。 */
  async prompt(request: PromptRequest & { sessionId: string }): Promise<PromptResponse> {
    if (await this.agents.isSubagent(request.sessionId)) throw new AgentError("subagent_read_only");
    const agent = await this.agents.load(request.sessionId);
    return agent.prompt(request);
  }
  /** 提交已校验的队列操作；冷会话只加载以取得写入权，不触发派发。 */
  async inboxAction(sessionId: string, itemId: string, request: InboxActionRequest): Promise<PromptResponse> {
    if (await this.agents.isSubagent(sessionId)) throw new AgentError("subagent_read_only");
    const agent = await this.agents.load(sessionId);
    return agent.inboxAction(itemId, request);
  }
  /**
   * 执行已通过入口校验的手动压缩，并确认可报告的命令终态。
   * @param request - 会话、本次固定压缩身份及可选的原始命令参数。
   * @returns 确认落盘的业务结果、同会话的压缩身份冲突或已落盘的 busy 拒绝。
   * @throws 会话不可用、持久化结局未确认或处理器异常时拒绝。结算异常时保留原错误。
   */
  readonly compact?: (request: CompactRequest & { sessionId: string }) => Promise<CompactCommandResult>;

  async #compact(
    { sessionId, compactionId, args }: CompactRequest & { sessionId: string },
    prepare: () => CommitCompactionSummaryOptions,
  ): Promise<CompactCommandResult> {
    if (await this.agents.isSubagent(sessionId)) throw new AgentError("subagent_read_only");
    const agent = await this.agents.load(sessionId);
    const { session } = agent;
    if (session.snapshot().events.some(event =>
      (event.type === "compaction/start" || event.type === "compaction/summary" || event.type === "compaction/end") &&
      event.data.compactionId === compactionId)) return { code: "compaction_id_conflict" };

    const commandId = randomUUID();
    const run = { commandId, name: "compact", source: { kind: "user" }, ...(args === undefined ? {} : { args }) } as const;
    if (agent.busy) {
      const text = "会话正忙";
      try { await agent.recordBusyCommand(run, text); }
      catch (cause) { throw new AgentError("agent_busy", { cause }); }
      return { commandId, result: { kind: "error", text } };
    }
    return agent.runMaintenance(async signal => {
      const writeDone = async (result: { kind: "success"; text?: string; sourceEventSeq?: number } | { kind: "error"; text: string }) => {
        await session.commit({ type: "command/done", data: { commandId, ...result } });
      };
      await session.commit({ type: "command/run", data: run });
      let result: CompactionSettlementResult;
      try {
        result = await agent.settleCompaction({
          session, signal, turn: null, identity: { compactionId, sourceCommandId: commandId },
        }, prepare());
      } catch (original) {
        if (!(original instanceof CompactionCheckpointError)) {
          try { await writeDone({ kind: "error", text: signal.aborted ? "压缩已取消" : "压缩失败" }); }
          catch { /* 命令处理器原错仍是调用方可观察的失败。 */ }
        }
        throw original;
      }
      if (result.status === "no-range") {
        await writeDone({ kind: "success", text: "No compactable history yet." });
        return { compactionId, commandId, status: "no_safe_range" };
      }
      if (result.outcome === "succeeded") {
        await writeDone({ kind: "success", sourceEventSeq: result.summarySeq });
      } else {
        try { await writeDone({ kind: "error", text: result.outcome === "cancelled" ? "压缩已取消" : "压缩失败" }); }
        catch (error) { throw result.original.present ? result.original.value : error; }
      }
      return { compactionId, commandId, status: result.outcome };
    });
  }
  /** 请求取消当前活动；子会话直接拒绝，普通未加载会话返回 session/not-found 且不触发加载。 */
  async cancel(sessionId: string): Promise<{ accept: true }> {
    if (await this.agents.isSubagent(sessionId)) throw new AgentError("subagent_read_only");
    const agent = this.agents.get(sessionId);
    if (!agent) throw new AgentError("session/not-found");
    agent.cancel(); return { accept: true };
  }
}
