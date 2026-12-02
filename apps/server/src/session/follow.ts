import { followFrameSchema, type FollowFrame, type RawSessionHistory } from "@mharness/session/contracts";
import type { AgentManager } from "../agent/manager.ts";
import type { ReActAgent } from "../agent/react-agent.ts";
import type { SubagentRuntimeTracker, SubagentTrackerFrame } from "./subagent-tracker.ts";

type IncrementalFrame = Exclude<FollowFrame, { type: "snapshot" | "error" }>;

type Snapshot = Extract<FollowFrame, { type: "snapshot" }>;
const maxPendingBytes = 1_048_576;

function syncError(message: string, details: { expectedSeq: number; actualSeq: number } | Record<string, never> = {}): FollowFrame {
  return { type: "error", error: { code: "follow_sync_failed", message, details } };
}

function sse(frame: FollowFrame): string {
  return `data: ${JSON.stringify(followFrameSchema.parse(frame))}\n\n`;
}

/**
 * 以完整快照开始观察会话，并依序发送截点之后的帧。
 * @param agents - 当前在线实例的 Agent 注册表，用于首次加载时交接订阅。
 * @param read - 读取已提交历史的入口，仅在 Agent 尚未加载时调用。
 * @param sessionId - 订阅对应的会话。
 * @param signal - 停止本连接及释放观察，不取消会话中的执行。
 * @param reportError - 记录快照读取或订阅故障的服务端诊断。
 * @param subagentTracker - 可选的子会话运行态聚合器；仅非子会话（父会话）传入以在快照与增量流中聚合子状态与未决审批。
 * @returns SSE 数据，快照失败或检测到缺号时发出终止错误后关闭；绑定在线 Agent 停止（如终态提交失败被驱逐）时，在排空已缓冲帧后正常结束流以触发客户端重连。
 */
export async function* followSession(
  agents: Pick<AgentManager, "get" | "onLoaded">,
  read: () => Promise<RawSessionHistory | undefined>,
  sessionId: string,
  signal: AbortSignal,
  reportError: (error: unknown) => void = console.error,
  subagentTracker?: Pick<SubagentRuntimeTracker, "snapshotForParent" | "subscribe">,
): AsyncGenerator<string> {
  if (signal.aborted) return;
  let frames: IncrementalFrame[] = [];
  // 独立缓冲快照完成前到达的 subagent/* 增量帧，并同样受 maxPendingBytes 背压保护，避免异步快照窗口无界增长。
  let subagentFrames: SubagentTrackerFrame[] = [];
  let subagentPendingBytes = 0;
  let subagentOverflowed = false;
  let snapshotReady = false;
  let wake: (() => void) | undefined;
  let heartbeat = false;
  let pendingBytes = 0;
  let overflowed = false;
  let agent: ReActAgent | undefined;
  let unsubscribe: (() => void) | undefined;
  let stopped = false;
  let offStopped: (() => void) | undefined;
  let cursor = -1;
  let coldSnapshotReady = false;
  const notify = () => wake?.();
  const enqueue = (frame: IncrementalFrame) => {
    if (overflowed) return;
    pendingBytes += Buffer.byteLength(JSON.stringify(frame));
    // 网络背压不能阻塞 Turn；超出连接窗口后让客户端从完整快照恢复。
    if (pendingBytes > maxPendingBytes) {
      overflowed = true;
      frames = [];
      notify();
      return;
    }
    frames.push(frame);
    notify();
  };
  const enqueueSubagent = (frame: SubagentTrackerFrame) => {
    if (!snapshotReady) {
      if (subagentOverflowed) return;
      subagentPendingBytes += Buffer.byteLength(JSON.stringify(frame));
      if (subagentPendingBytes > maxPendingBytes) {
        subagentOverflowed = true;
        subagentFrames = [];
        return;
      }
      subagentFrames.push(frame);
      return;
    }
    enqueue(frame);
  };
  const connect = (next: ReActAgent) => {
    if (next.session.header.sessionId !== sessionId || agent) return;
    agent = next;
    if (coldSnapshotReady) {
      for (const event of next.session.snapshot().events.slice(cursor + 1)) {
        if (overflowed) break;
        enqueue({ type: "event", event });
      }
    }
    unsubscribe = next.onObservation(enqueue);
    if (next.stopped) {
      stopped = true;
      notify();
    } else {
      offStopped = next.onStopped(() => {
        stopped = true;
        notify();
      });
    }
  };
  // 持久读取可能跨过首次加载，提前注册才能观察加载后的首批事件。
  const offLoaded = agents.onLoaded(connect);
  const offSubagent = subagentTracker?.subscribe(sessionId, enqueueSubagent);
  signal.addEventListener("abort", notify);
  const timer = setInterval(() => {
    heartbeat = true;
    notify();
  }, 15_000);
  timer.unref();
  try {
    let snapshot: Snapshot;
    let initial: string;
    try {
      const loaded = agents.get(sessionId);
      if (loaded) connect(loaded);
      const persisted = agent ? undefined : await read();
      if (signal.aborted) return;
      if (!agent && !persisted) {
        throw new Error("会话不可见");
      }
      const subagentSnapshot = subagentTracker ? await subagentTracker.snapshotForParent(sessionId) : undefined;
      if (signal.aborted) return;
      const subagentFields = subagentSnapshot
        ? {
            ...(subagentSnapshot.subagents.length > 0 ? { subagents: [...subagentSnapshot.subagents] } : {}),
            ...(subagentSnapshot.subagentApprovals.length > 0 ? { subagentApprovals: [...subagentSnapshot.subagentApprovals] } : {}),
          }
        : {};
      if (agent) {
        snapshot = { type: "snapshot", ...agent.snapshot(), ...subagentFields };
        // 同步截点已经包含在读取持久历史期间积累的父会话帧。
        frames = [];
        pendingBytes = 0;
        overflowed = false;
      } else if (persisted) {
        snapshot = {
          type: "snapshot",
          ...persisted,
          records: [...persisted.records],
          assistantStream: { revision: 0 },
          ...subagentFields,
        };
      } else {
        throw new Error("会话不可见");
      }
      initial = sse(snapshot);
    } catch (error: unknown) {
      reportError(error);
      if (!signal.aborted) yield sse(syncError("无法读取会话快照"));
      return;
    }
    cursor = snapshot.cursor;
    if (!agent) coldSnapshotReady = true;
    snapshotReady = true;
    // 在 snapshot 之后幂等重放异步构建快照窗口内到达的 subagent/* 帧；若预缓冲阶段已超限则转入统一背压终止。
    if (subagentOverflowed) {
      overflowed = true;
      frames = [];
      subagentFrames = [];
    } else if (subagentFrames.length > 0) {
      const buffered = subagentFrames;
      subagentFrames = [];
      subagentPendingBytes = 0;
      for (const frame of buffered) {
        if (overflowed) break;
        enqueue(frame);
      }
    }
    yield initial;
    while (!signal.aborted) {
      if (overflowed) {
        yield sse(syncError("客户端读取过慢，请重新同步"));
        return;
      }
      if (frames.length === 0) {
        if (stopped) return;
        if (heartbeat) {
          heartbeat = false;
          yield ": heartbeat\n\n";
        } else {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = undefined;
        }
        continue;
      }
      const pending = frames;
      frames = [];
      pendingBytes = 0;
      for (const frame of pending) {
        if (signal.aborted) return;
        if (overflowed) {
          yield sse(syncError("客户端读取过慢，请重新同步"));
          return;
        }
        if (frame.type === "event") {
          if (frame.event.seq <= cursor) continue;
          if (frame.event.seq !== cursor + 1) {
            yield sse(syncError("会话事件不连续", { expectedSeq: cursor + 1, actualSeq: frame.event.seq }));
            return;
          }
          cursor = frame.event.seq;
        }
        yield sse(frame);
      }
    }
  } finally {
    clearInterval(timer);
    signal.removeEventListener("abort", notify);
    offLoaded();
    offSubagent?.();
    offStopped?.();
    unsubscribe?.();
  }
}
