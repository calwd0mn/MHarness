import type {
  FollowFrame,
  SubagentPendingApproval,
  SubagentStatus,
  SubagentSummary,
} from "@mharness/session/contracts";
import {
  isSubagentSessionHeader,
  type SessionEvent,
  type SessionPersistence,
} from "@mharness/session/server";
import type { AgentManager } from "../agent/manager.ts";
import type { ReActAgent } from "../agent/react-agent.ts";

/** 父会话 follow 流可接收的低频子会话增量帧。 */
export type SubagentTrackerFrame = Extract<FollowFrame, { type: "subagent/updated" | "subagent/approval" }>;

/** 父会话 follow 快照携带的子会话摘要与活跃未决审批集合。 */
export interface SubagentParentSnapshot {
  readonly subagents: readonly SubagentSummary[];
  readonly subagentApprovals: readonly SubagentPendingApproval[];
}

interface CachedToolOperation {
  readonly toolVersion: string;
  readonly validatedArgs: SubagentPendingApproval["validatedArgs"];
}

interface ActiveSubagentEntry {
  readonly parentSessionId: string;
  summary: SubagentSummary;
  readonly operations: Map<string, CachedToolOperation>;
  readonly approvals: Map<string, SubagentPendingApproval>;
  settled: boolean;
  readonly dispose: () => void;
}

function mapTurnEndStatus(kind: "completed" | "blocked" | "max-tokens" | "interrupted" | "aborted" | "error"): SubagentStatus {
  if (kind === "completed") return "completed";
  if (kind === "aborted") return "aborted";
  if (kind === "interrupted") return "interrupted";
  return "failed";
}

function compareSummaries(a: SubagentSummary, b: SubagentSummary): number {
  return (a.createdAt - b.createdAt) || a.subagentSessionId.localeCompare(b.subagentSessionId);
}

/**
 * 进程内子 Agent 运行态与跨会话未决审批聚合器。
 * 仅监听持久化子会话的低频 `session/event` 事件流（绝不挂接高频 `assistant-stream`），
 * 为父会话 `follow` 提供快照冷热合并与低频结构化增量广播。
 */
export class SubagentRuntimeTracker {
  readonly #persistence: Pick<SessionPersistence, "listChildren" | "open">;
  readonly #active = new Map<string, ActiveSubagentEntry>();
  readonly #listeners = new Map<string, Set<(frame: SubagentTrackerFrame) => void>>();
  readonly #offLoaded: () => void;
  #closed = false;

  /**
   * 创建并挂载子 Agent 运行态聚合器。
   * @param agents - 在线 Agent 管理器，用于监听子会话加载事件。
   * @param persistence - 持久化存储，用于父会话冷重连时按 `listChildren` 与只读句柄重建历史摘要。
   */
  constructor(
    agents: Pick<AgentManager, "onLoaded">,
    persistence: Pick<SessionPersistence, "listChildren" | "open">,
  ) {
    this.#persistence = persistence;
    this.#offLoaded = agents.onLoaded((agent) => {
      this.#observe(agent);
    });
  }

  /**
   * 订阅指定父会话下所有子 Agent 的低频状态变更与审批增删帧。
   * @param parentSessionId - 父会话标识。
   * @param listener - 增量帧接收回调。
   * @returns 幂等的退订函数。
   */
  subscribe(parentSessionId: string, listener: (frame: SubagentTrackerFrame) => void): () => void {
    if (this.#closed) return () => {};
    let group = this.#listeners.get(parentSessionId);
    if (!group) {
      group = new Set();
      this.#listeners.set(parentSessionId, group);
    }
    group.add(listener);
    return () => {
      const current = this.#listeners.get(parentSessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.#listeners.delete(parentSessionId);
    };
  }

  /**
   * 生成指定父会话当前截点的子 Agent 摘要清单与活跃未决审批列表。
   * 先异步冷读持久化子会话并按规则推导终态或中断态，最后同步叠加内存活跃态与活跃未决审批，避免冷热竞态覆盖。
   * @param parentSessionId - 父会话标识。
   * @returns 按 `(createdAt ASC, subagentSessionId ASC)` 排序的子摘要与当前全部活跃未决审批。
   */
  async snapshotForParent(parentSessionId: string): Promise<SubagentParentSnapshot> {
    const children = await this.#persistence.listChildren(parentSessionId);
    const merged = new Map<string, SubagentSummary>();

    for (const child of children) {
      if (!isSubagentSessionHeader(child.header)) continue;
      const subagentSessionId = child.header.sessionId;
      const activeEntry = this.#active.get(subagentSessionId);
      if (activeEntry) {
        // 先落一份当前活跃摘要，防止后续异步冷读其他子会话期间该条目被驱逐而静默丢失；末尾仍由最新 #active 覆盖。
        merged.set(subagentSessionId, { ...activeEntry.summary });
        continue;
      }
      const handle = await this.#persistence.open(subagentSessionId, "read");
      if (!handle) continue;
      let events: readonly SessionEvent[];
      try {
        events = await handle.read();
      } finally {
        await handle.close();
      }
      let stepsUsed = 0;
      let updatedAt = child.header.createdAt;
      let turnEndKind: "completed" | "blocked" | "max-tokens" | "interrupted" | "aborted" | "error" | undefined;
      for (const event of events) {
        if (event.time > updatedAt) updatedAt = event.time;
        if (event.type === "step/start") stepsUsed++;
        if (event.type === "turn/end") turnEndKind = event.data.reason.kind;
      }
      merged.set(subagentSessionId, {
        subagentSessionId,
        parentCallId: child.header.parentCallId,
        profile: child.header.agentProfile,
        title: child.header.title,
        status: turnEndKind ? mapTurnEndStatus(turnEndKind) : "interrupted",
        stepsUsed,
        createdAt: child.header.createdAt,
        updatedAt,
      });
    }

    const approvals: SubagentPendingApproval[] = [];
    for (const entry of this.#active.values()) {
      if (entry.parentSessionId !== parentSessionId) continue;
      merged.set(entry.summary.subagentSessionId, { ...entry.summary });
      for (const approval of entry.approvals.values()) {
        approvals.push({ ...approval });
      }
    }

    const subagents = [...merged.values()].sort(compareSummaries);
    return { subagents, subagentApprovals: approvals };
  }

  /**
   * 释放所有子会话监听、内部缓存与父订阅者，用于应用关闭阶段清理。
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#offLoaded();
    for (const entry of this.#active.values()) {
      entry.dispose();
      entry.operations.clear();
      entry.approvals.clear();
    }
    this.#active.clear();
    this.#listeners.clear();
  }

  #emit(parentSessionId: string, frame: SubagentTrackerFrame): void {
    const group = this.#listeners.get(parentSessionId);
    if (!group || group.size === 0) return;
    for (const listener of [...group]) {
      try {
        listener(frame);
      } catch (error) {
        console.error("子会话跟踪监听器执行失败", error);
      }
    }
  }

  #observe(agent: ReActAgent): void {
    if (this.#closed) return;
    const header = agent.session.header;
    if (!isSubagentSessionHeader(header)) return;
    const subagentSessionId = header.sessionId;
    if (this.#active.has(subagentSessionId)) return;

    let offEvents: (() => void) | undefined;
    let offStopped: (() => void) | undefined;
    const entry: ActiveSubagentEntry = {
      parentSessionId: header.parentSessionId,
      summary: {
        subagentSessionId,
        parentCallId: header.parentCallId,
        profile: header.agentProfile,
        title: header.title,
        status: "running",
        stepsUsed: 0,
        createdAt: header.createdAt,
        updatedAt: header.createdAt,
      },
      operations: new Map(),
      approvals: new Map(),
      settled: false,
      dispose: () => {
        offEvents?.();
        offStopped?.();
        offEvents = undefined;
        offStopped = undefined;
      },
    };

    for (const event of agent.session.snapshot().events) {
      this.#applyEvent(entry, event, false);
    }

    if (agent.stopped) {
      if (!entry.settled) {
        entry.summary = {
          ...entry.summary,
          status: "interrupted",
          updatedAt: Math.max(entry.summary.updatedAt, Date.now()),
        };
      }
      this.#emit(entry.parentSessionId, { type: "subagent/updated", subagent: { ...entry.summary } });
      return;
    }

    this.#active.set(subagentSessionId, entry);
    // 仅订阅持久化结构化 session/event，严禁挂接高频 assistant-stream，保护父连接背压窗口。
    offEvents = agent.session.on("session/event", (event) => {
      this.#applyEvent(entry, event, true);
    });
    offStopped = agent.onStopped(() => {
      this.#handleStopped(subagentSessionId);
    });

    this.#emit(entry.parentSessionId, { type: "subagent/updated", subagent: { ...entry.summary } });
    for (const approval of entry.approvals.values()) {
      this.#emit(entry.parentSessionId, { type: "subagent/approval", action: "added", approval: { ...approval } });
    }
  }

  #applyEvent(entry: ActiveSubagentEntry, event: SessionEvent, emit: boolean): void {
    switch (event.type) {
      case "tool/operation": {
        entry.operations.set(event.data.operationId, {
          toolVersion: event.data.toolVersion,
          validatedArgs: event.data.validatedArgs as SubagentPendingApproval["validatedArgs"],
        });
        return;
      }
      case "step/start": {
        entry.summary = {
          ...entry.summary,
          stepsUsed: entry.summary.stepsUsed + 1,
          updatedAt: Math.max(entry.summary.updatedAt, event.time),
        };
        if (emit) {
          this.#emit(entry.parentSessionId, { type: "subagent/updated", subagent: { ...entry.summary } });
        }
        return;
      }
      case "approval/asked": {
        const op = entry.operations.get(event.data.operationId);
        const approval: SubagentPendingApproval = {
          subagentSessionId: entry.summary.subagentSessionId,
          parentCallId: entry.summary.parentCallId,
          profile: entry.summary.profile,
          title: entry.summary.title,
          id: event.data.id,
          operationId: event.data.operationId,
          toolName: event.data.toolName,
          ...(op?.toolVersion ? { toolVersion: op.toolVersion } : {}),
          ...(op !== undefined ? { validatedArgs: op.validatedArgs } : {}),
          reason: event.data.reason,
        };
        entry.approvals.set(approval.id, approval);
        entry.summary = {
          ...entry.summary,
          status: "waiting-approval",
          updatedAt: Math.max(entry.summary.updatedAt, event.time),
        };
        if (emit) {
          this.#emit(entry.parentSessionId, {
            type: "subagent/approval",
            action: "added",
            approval: { ...approval },
          });
          this.#emit(entry.parentSessionId, {
            type: "subagent/updated",
            subagent: { ...entry.summary },
          });
        }
        return;
      }
      case "approval/decided": {
        const existed = entry.approvals.delete(event.data.id);
        let statusChanged = false;
        if (!entry.settled && entry.approvals.size === 0 && entry.summary.status === "waiting-approval") {
          entry.summary = {
            ...entry.summary,
            status: "running",
            updatedAt: Math.max(entry.summary.updatedAt, event.time),
          };
          statusChanged = true;
        }
        if (emit) {
          if (existed) {
            this.#emit(entry.parentSessionId, {
              type: "subagent/approval",
              action: "resolved",
              subagentSessionId: entry.summary.subagentSessionId,
              id: event.data.id,
            });
          }
          if (statusChanged) {
            this.#emit(entry.parentSessionId, {
              type: "subagent/updated",
              subagent: { ...entry.summary },
            });
          }
        }
        return;
      }
      case "turn/end": {
        entry.settled = true;
        const residualIds = [...entry.approvals.keys()];
        entry.approvals.clear();
        entry.summary = {
          ...entry.summary,
          status: mapTurnEndStatus(event.data.reason.kind),
          updatedAt: Math.max(entry.summary.updatedAt, event.time),
        };
        if (emit) {
          for (const id of residualIds) {
            this.#emit(entry.parentSessionId, {
              type: "subagent/approval",
              action: "resolved",
              subagentSessionId: entry.summary.subagentSessionId,
              id,
            });
          }
          this.#emit(entry.parentSessionId, {
            type: "subagent/updated",
            subagent: { ...entry.summary },
          });
        }
        return;
      }
      default:
        return;
    }
  }

  #handleStopped(subagentSessionId: string): void {
    const entry = this.#active.get(subagentSessionId);
    if (!entry) return;
    this.#active.delete(subagentSessionId);
    entry.dispose();
    entry.operations.clear();

    const residualIds = [...entry.approvals.keys()];
    entry.approvals.clear();
    for (const id of residualIds) {
      this.#emit(entry.parentSessionId, {
        type: "subagent/approval",
        action: "resolved",
        subagentSessionId,
        id,
      });
    }

    if (!entry.settled) {
      entry.summary = {
        ...entry.summary,
        status: "interrupted",
        updatedAt: Math.max(entry.summary.updatedAt, Date.now()),
      };
      this.#emit(entry.parentSessionId, {
        type: "subagent/updated",
        subagent: { ...entry.summary },
      });
    }
  }
}
