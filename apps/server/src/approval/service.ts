import { randomUUID } from "node:crypto";
import type { Session } from "@mharness/session/server";
import type { ApprovalOutcome, ApprovalReply } from "./contracts.ts";

type SessionEvent = ReturnType<Session["snapshot"]>["events"][number];
type Operation = Extract<SessionEvent, { type: "tool/operation" }>;
type Asked = Extract<SessionEvent, { type: "approval/asked" }>;
type Decided = Extract<SessionEvent, { type: "approval/decided" }>;

/** 渠道返回 null 表示不可用；拒绝时审批请求失败。信号由服务持有，在决定或失败后中止，不保证渠道已经退出。 */
export type ApprovalChannel = (asked: Asked, operation: Operation, signal: AbortSignal) => Promise<ApprovalReply> | null;

/** HTTP 答复状态与已确认决定。 */
export type ApprovalResponse =
  | { status: 200 | 409; body: { id: string; outcome: ApprovalOutcome } }
  | { status: 409; body: { code: "approval_not_active" } }
  | { status: 404; body: { code: "approval_not_found" } };

type Pending = {
  session: Session;
  asked: Asked;
  done: Promise<ApprovalOutcome>;
  resolve: (outcome: ApprovalOutcome) => void;
  reject: (error: unknown) => void;
  queue: Promise<void>;
};

/** 审批持久化提交失败；cause 保留存储层原错误，渠道失败不会包装为此类型。 */
export class ApprovalCheckpointError extends Error {
  /** @param cause - 持久化提交拒绝的原始原因。 */
  constructor(cause: unknown) {
    super("审批持久化提交失败", { cause });
    this.name = "ApprovalCheckpointError";
  }
}

async function commitApproval<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new ApprovalCheckpointError(error);
  }
}

class ApprovalNotActive extends Error {}

function operationClosed(events: readonly SessionEvent[], operation: Operation): boolean {
  return events.some((e) => (e.type === "turn/end" && e.data.turn === operation.data.turn) ||
    (e.type === "tool/result" && e.data.turn === operation.data.turn && e.data.step === operation.data.step && e.data.message.source.callId === operation.data.callId));
}

function closed(events: readonly SessionEvent[], asked: Asked): boolean {
  const operation = events.find((e): e is Operation => e.type === "tool/operation" && e.data.operationId === asked.data.operationId);
  return !operation || operationClosed(events, operation);
}

/** 持有在线审批等待，所有答复共用唯一决定并通过 Commit-Before-Publish 原子落盘。 */
export class ApprovalService {
  readonly #pending = new Map<string, Pending>();
  // 按 (sessionId, operationId) 合并并发创建，并用 attached 消除 asked 发布到登记 #pending 的微任务空窗。
  readonly #creating = new Map<string, { readonly done: Promise<ApprovalOutcome>; readonly attached: Promise<void> }>();

  /** @param channel - 交互渠道；省略时等待 HTTP，null 表示没有渠道。 */
  constructor(private readonly channel?: ApprovalChannel | null) {}

  #key(sessionId: string, id: string): string {
    return JSON.stringify([sessionId, id]);
  }

  /**
   * 请求操作审批；重复或并发同操作请求共用唯一 `approval/asked` 与持久化决定，决定落盘后才返回。
   * @param session - 在线会话。
   * @param operation - 此会话已提交的操作，绑定其版本和参数。
   * @param reason - 展示给审批方的原因。
   * @param signal - 首次请求持有的 Turn 信号，取消时尝试提交 cancelled；重传沿用首次信号。
   * @returns 已持久化的决定；只有 allowed-once 可继续进入工具派发。
   * @throws 提交失败以 ApprovalCheckpointError 拒绝且不污染内存；渠道失败保留原错误。
   */
  request(session: Session, operation: Operation, reason: string, signal: AbortSignal): Promise<ApprovalOutcome> {
    const events = session.snapshot().events;
    if (!events.includes(operation)) return Promise.reject(new Error("操作不属于会话"));
    if (operationClosed(events, operation)) return Promise.reject(new Error("审批已关闭"));

    const opKey = this.#key(session.header.sessionId, operation.data.operationId);
    const creating = this.#creating.get(opKey);
    if (creating) return creating.done;

    const existing = events.find((e): e is Asked => e.type === "approval/asked" && e.data.operationId === operation.data.operationId);
    if (existing) {
      const key = this.#key(session.header.sessionId, existing.data.id);
      const previous = this.#pending.get(key);
      if (previous) return previous.done;
      const decision = events.find((e): e is Decided => e.type === "approval/decided" && e.data.id === existing.data.id);
      if (decision) return Promise.resolve(decision.data.outcome);
      return this.#attachPending(session, existing, operation, signal);
    }

    let resolveAttached!: () => void;
    const attached = new Promise<void>((resolve) => { resolveAttached = resolve; });
    let entry!: { readonly done: Promise<ApprovalOutcome>; readonly attached: Promise<void> };
    const task = (async (): Promise<ApprovalOutcome> => {
      let asked: Asked;
      try {
        asked = await commitApproval(() => session.commit({
          type: "approval/asked",
          data: {
            id: randomUUID(),
            operationId: operation.data.operationId,
            toolName: operation.data.toolName,
            reason,
            callId: operation.data.callId,
          },
        }));
      } catch (error) {
        if (this.#creating.get(opKey) === entry) this.#creating.delete(opKey);
        resolveAttached();
        throw error;
      }
      // 先同步登记 #pending 再释放 attached 与清除 #creating，避免并发 respond/request 出现衔接空窗。
      const done = this.#attachPending(session, asked, operation, signal);
      if (this.#creating.get(opKey) === entry) this.#creating.delete(opKey);
      resolveAttached();
      return done;
    })();
    entry = { done: task, attached };
    this.#creating.set(opKey, entry);
    return task;
  }

  #attachPending(session: Session, asked: Asked, operation: Operation, signal: AbortSignal): Promise<ApprovalOutcome> {
    const key = this.#key(session.header.sessionId, asked.data.id);
    let resolve!: (outcome: ApprovalOutcome) => void;
    let reject!: (error: unknown) => void;
    const done = new Promise<ApprovalOutcome>((yes, no) => { resolve = yes; reject = no; });
    const pending: Pending = { session, asked, done, resolve, reject, queue: Promise.resolve() };
    this.#pending.set(key, pending);

    const channelController = new AbortController();
    const abort = () => { void this.#settle(pending, "cancelled").catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    void done.finally(() => {
      channelController.abort();
      signal.removeEventListener("abort", abort);
      if (this.#pending.get(key) === pending) this.#pending.delete(key);
    }).catch(() => {});

    if (signal.aborted) {
      // approval/asked 落盘期间已取消时短路跳过审批渠道，直接尝试提交 cancelled。
      void this.#settle(pending, "cancelled").catch(() => {});
      return done;
    }

    if (this.channel === null) {
      void this.#settle(pending, "unavailable").catch(() => {});
    } else if (this.channel) {
      try {
        const reply = this.channel(asked, operation, channelController.signal);
        if (reply === null) {
          void this.#settle(pending, "unavailable").catch(() => {});
        } else {
          void reply
            .then((outcome) => { if (this.#pending.get(key) === pending) return this.#settle(pending, outcome); })
            .catch((error: unknown) => reject(error));
        }
      } catch (error) {
        reject(error);
      }
    }
    return done;
  }

  #settle(pending: Pending, outcome: ApprovalOutcome): Promise<ApprovalOutcome> {
    const task = pending.queue.then(async () => {
      const events = pending.session.snapshot().events;
      let decided = events.find((e): e is Decided => e.type === "approval/decided" && e.data.id === pending.asked.data.id);
      if (!decided && closed(events, pending.asked)) throw new ApprovalNotActive();
      if (!decided) {
        decided = await commitApproval(() => pending.session.commit({
          type: "approval/decided",
          data: { id: pending.asked.data.id, outcome },
        }));
      }
      pending.resolve(decided.data.outcome);
      return decided.data.outcome;
    });
    pending.queue = task.then(() => {}, () => {});
    void task.catch((error: unknown) => pending.reject(error));
    return task;
  }

  /**
   * 提交在线答复或查询历史决定，不加载旧审批。
   * @param sessionId - 会话标识。
   * @param id - 审批标识。
   * @param outcome - 客户端决定。
   * @param events - 已提交事件快照（Commit-Before-Publish 下内存快照即为已提交前缀）。
   * @param _session - 兼容保留的可选在线会话引用。
   * @returns 持久决定、冲突、已关闭或不存在的响应。
   * @throws 决定持久化提交失败时以 ApprovalCheckpointError 拒绝。
   */
  async respond(sessionId: string, id: string, outcome: ApprovalReply, events: readonly SessionEvent[], _session?: Session): Promise<ApprovalResponse> {
    const asked = events.find((e): e is Asked => e.type === "approval/asked" && e.data.id === id);
    if (!asked) return { status: 404, body: { code: "approval_not_found" } };
    let pending = this.#pending.get(this.#key(sessionId, id));
    const decided = events.find((e): e is Decided => e.type === "approval/decided" && e.data.id === id);
    if (!decided && closed(events, asked)) return { status: 409, body: { code: "approval_not_active" } };
    if (!decided && !pending) {
      const creating = this.#creating.get(this.#key(sessionId, asked.data.operationId));
      if (creating) {
        await creating.attached;
        pending = this.#pending.get(this.#key(sessionId, id));
      }
    }
    let result: ApprovalOutcome;
    if (decided) {
      result = decided.data.outcome;
    } else if (pending) {
      try {
        result = await this.#settle(pending, outcome);
      } catch (error) {
        if (error instanceof ApprovalNotActive) return { status: 409, body: { code: "approval_not_active" } };
        throw error;
      }
    } else {
      return { status: 409, body: { code: "approval_not_active" } };
    }
    return { status: result === outcome ? 200 : 409, body: { id, outcome: result } };
  }
}
