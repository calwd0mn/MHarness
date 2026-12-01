import { sessionSummarySchema, type SessionDirectorySnapshot, type SessionSummary, type SessionDirectoryFrame } from "@mharness/session/contracts";
import {
  isOwnInboxEnqueue,
  isSubagentSessionHeader,
  Session,
  type SessionPersistence,
  type SessionPersistenceSnapshot,
  type SessionProjectionRecord,
  type SessionProjectionStore,
} from "@mharness/session/server";
import type { ReActAgent } from "../agent/react-agent.ts";

/** 各类目录通知的业务参数；时间为 Unix 毫秒，seq 为来源会话内序号。 */
export type SessionDirectoryListeners = {
  "api-session/added": (summary: SessionSummary) => void;
  "api-session/updated": (sessionId: string, blank: false, seq: number) => void;
  "api-session/status": (sessionId: string, running: boolean) => void;
  "api-session/activity": (sessionId: string, updatedAt: number) => void;
  "api-session/error": (sessionId: string, message: string) => void;
};
/** 可订阅的目录业务事件。 */
export type SessionDirectoryEvent = keyof SessionDirectoryListeners;
/** 指定业务事件对应的监听函数。 */
export type SessionDirectoryListener<E extends SessionDirectoryEvent> = SessionDirectoryListeners[E];
/** 提供按类型订阅目录业务事件的能力。 */
export type SessionDirectorySubscription = {
  /**
   * 按发布顺序同步接收后续事件；监听器异常不会阻止其他监听器。
   * @param type - 要订阅的业务事件类型。
   * @param listener - 接收对应领域参数的监听器。
   * @returns 可重复调用的退订函数，不影响 Agent 或其他订阅。
   */
  on<E extends SessionDirectoryEvent>(type: E, listener: SessionDirectoryListener<E>): () => void;
};

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidProjection(
  snapshot: SessionPersistenceSnapshot,
  projection: SessionProjectionRecord | undefined,
): projection is SessionProjectionRecord {
  if (!projection || projection.sessionId !== snapshot.header.sessionId) return false;
  if (!isNonNegativeSafeInt(snapshot.eventCount) || !isNonNegativeSafeInt(snapshot.inheritedEventCount)) return false;
  if (snapshot.inheritedEventCount > snapshot.eventCount) return false;
  if (snapshot.header.isSeeded === true ? snapshot.eventCount <= snapshot.inheritedEventCount : snapshot.inheritedEventCount !== 0) {
    return false;
  }
  if (!isNonNegativeSafeInt(projection.eventCount) || !isNonNegativeSafeInt(projection.inheritedEventCount)) return false;
  if (projection.inheritedEventCount > projection.eventCount) return false;
  if (projection.eventCount !== snapshot.eventCount || projection.inheritedEventCount !== snapshot.inheritedEventCount) return false;
  const { metadata } = projection;
  if (!metadata || typeof metadata.blank !== "boolean") return false;
  if (metadata.lastPromptAt !== null && !isNonNegativeSafeInt(metadata.lastPromptAt)) return false;
  if (projection.eventCount === 0 && metadata.lastPromptAt !== null) return false;
  return true;
}

async function readProjections(
  projectionStore: Pick<SessionProjectionStore, "list">,
): Promise<ReadonlyMap<string, SessionProjectionRecord>> {
  try {
    return await projectionStore.list();
  } catch (error) {
    console.error("读取会话目录投影失败，降级使用冷摘要", error);
    return new Map();
  }
}

function summarizeCold(
  record: SessionPersistenceSnapshot,
  projection: SessionProjectionRecord | undefined,
): SessionSummary {
  const { header } = record;
  const valid = isValidProjection(record, projection);
  const summary = {
    sessionId: header.sessionId,
    createdAt: header.createdAt,
    updatedAt: valid ? Math.max(header.createdAt, projection.metadata.lastPromptAt ?? header.createdAt) : header.createdAt,
    running: false,
    blank: valid ? projection.metadata.blank : false,
  };
  if (header.isSeeded) {
    const parent = sessionSummarySchema.shape.parentSessionId.safeParse(header.parentSession);
    if (parent.success) return { ...summary, parentSessionId: parent.data };
  }
  return summary;
}

function summarize(session: Session): SessionSummary {
  const { header } = session;
  const { blank, lastPromptAt } = session.listMetadata;
  const updatedAt = Math.max(header.createdAt, lastPromptAt ?? header.createdAt);
  const summary = { sessionId: header.sessionId, createdAt: header.createdAt, updatedAt, running: false, blank };
  if (header.isSeeded) {
    const parent = sessionSummarySchema.shape.parentSessionId.safeParse(header.parentSession);
    if (parent.success) return { ...summary, parentSessionId: parent.data };
  }
  return summary;
}

/** 维护实例内的目录投影，启动数据不占用变更版本。 */
export class SessionDirectory implements SessionDirectorySubscription {
  readonly #sessions = new Map<string, SessionSummary>();
  readonly #listeners = new Set<(notice: SessionDirectoryFrame) => void>();
  readonly #queue: { notice: SessionDirectoryFrame; listeners: readonly ((notice: SessionDirectoryFrame) => void)[] }[] = [];
  readonly #live = new Map<string, { header: Session["header"]; inheritedEventCount: number; summary: SessionSummary; revision: number; fieldRevision: number; fieldSeq: number }>();
  #emitting = false;
  #revision = 0;
  #confirmations = 0;
  /** @param initial - 已提交会话的完整日志快照。 */
  constructor(initial: readonly Session[] = []) {
    for (const session of initial) {
      if (isSubagentSessionHeader(session.header)) continue;
      this.#sessions.set(session.header.sessionId, summarize(session));
    }
  }
  /**
   * 从已提交清单和独立目录投影存储建立初始投影，不读取事件正文。
   * @param persistence - 提供已提交视图的存储。
   * @param projectionStore - 提供目录检查点投影的存储。
   * @returns 版本为零的目录；清单读取失败时拒绝，投影读取失败时安全降级。
   */
  static async restore(
    persistence: Pick<SessionPersistence, "list">,
    projectionStore: Pick<SessionProjectionStore, "list">,
  ): Promise<SessionDirectory> {
    const directory = new SessionDirectory();
    const records = await persistence.list();
    const projections = await readProjections(projectionStore);
    for (const item of records) {
      if (isSubagentSessionHeader(item.header)) continue;
      directory.#sessions.set(item.header.sessionId, summarizeCold(item, projections.get(item.header.sessionId)));
    }
    return directory;
  }
  /**
   * @returns 同步截点的版本与按活动时间降序、ID 升序排列的独立摘要。
   * 旧分支的父 ID 无法按会话标识契约传输时，仅省略该可选字段。
   */
  snapshot(): SessionDirectorySnapshot {
    return { revision: this.#revision, sessions: [...this.#sessions.values()].map((item) => ({ ...item })).sort((a, b) => b.updatedAt - a.updatedAt || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0)) };
  }
  /**
   * 同步观察此后产生的实时目录通知；取消订阅不影响 Agent。
   * @param listener - 接收通知的监听器。
   * @returns 解除订阅的函数。
   */
  onObservation(listener: (notice: SessionDirectoryFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  /** @inheritdoc */
  on<E extends SessionDirectoryEvent>(type: E, listener: SessionDirectoryListener<E>): () => void {
    return this.onObservation(frame => {
      if (frame.type !== type) return;
      switch (frame.type) {
        case "api-session/added": (listener as SessionDirectoryListeners["api-session/added"])(frame.summary); break;
        case "api-session/updated": (listener as SessionDirectoryListeners["api-session/updated"])(frame.sessionId, frame.blank, frame.seq); break;
        case "api-session/status": (listener as SessionDirectoryListeners["api-session/status"])(frame.sessionId, frame.running); break;
        case "api-session/activity": (listener as SessionDirectoryListeners["api-session/activity"])(frame.sessionId, frame.updatedAt); break;
        case "api-session/error": (listener as SessionDirectoryListeners["api-session/error"])(frame.sessionId, frame.message); break;
      }
    });
  }
  #emit(notice: SessionDirectoryFrame): void {
    this.#queue.push({ notice, listeners: [...this.#listeners] });
    if (this.#emitting) return;
    this.#emitting = true;
    try {
      while (this.#queue.length) {
        const item = this.#queue.shift()!;
        for (const listener of item.listeners) { try { listener(structuredClone(item.notice)); } catch (error) { console.error("目录监听失败", error); } }
      }
    } finally { this.#emitting = false; }
  }
  /**
   * 从当前会话建立比较基线并观察后续变化，Agent 停止后自动解除观察。
   * @param agent - 已完成加载且尚未受理新任务的 Agent。
   */
  observeAgent(agent: ReActAgent): void {
    if (isSubagentSessionHeader(agent.session.header)) return;
    const id = agent.session.header.sessionId;
    let baseline = { ...summarize(agent.session), running: agent.state === "running" };
    this.#live.set(id, { header: agent.session.header, inheritedEventCount: agent.session.inheritedEventCount, summary: baseline, revision: this.#revision, fieldRevision: 0, fieldSeq: -1 });
    if (this.#sessions.has(id)) this.#sessions.set(id, baseline);
    const update = (summary: SessionSummary, fieldSeq?: number) => {
      baseline = summary;
      const prior = this.#live.get(id)!;
      this.#live.set(id, { ...prior, summary, revision: this.#revision + 1,
        fieldRevision: fieldSeq === undefined ? prior.fieldRevision : this.#revision + 1,
        fieldSeq: fieldSeq === undefined ? prior.fieldSeq : fieldSeq });
      if (this.#sessions.has(id)) this.#sessions.set(id, summary);
    };
    const stateOff = agent.onStateChange(state => {
      const running = state === "running";
      if (baseline.running === running) return;
      update({ ...baseline, running });
      this.#emit({ type: "api-session/status", sessionId: id, running, revision: ++this.#revision });
    });
    const observationOff = agent.onObservation(notice => {
      if (notice.type === "event") {
        const event = notice.event;
        const enqueue = isOwnInboxEnqueue(event, agent.session.inheritedEventCount);
        if ((event.type === "turn/start" || enqueue) && baseline.blank) {
          update({ ...baseline, blank: false }, event.seq);
          this.#emit({ type: "api-session/updated", sessionId: id, blank: false, seq: event.seq, revision: ++this.#revision });
        }
        if ((enqueue || (event.type === "user/message" && event.data.source.kind === "user")) && event.time > baseline.updatedAt) {
          update({ ...baseline, updatedAt: event.time }, event.seq);
          this.#emit({ type: "api-session/activity", sessionId: id, updatedAt: event.time, revision: ++this.#revision });
        }
      }
    });
    const errorOff = agent.onDirectoryError((_turn, message) => this.#emit({ type: "api-session/error", sessionId: id, message }));
    agent.onStopped(() => { stateOff(); observationOff(); errorOff(); });
  }
  /**
   * 查询已提交清单与目录投影，并同步合并已加载会话。
   * @param persistence - 提供已提交清单的存储。
   * @param projectionStore - 提供目录检查点投影的存储。
   * @param getOnline - 只读访问已加载会话及其运行状态，不触发加载。
   * @returns 同一合并截点的摘要与目录版本；清单读取失败时拒绝，投影读取失败时安全降级。
   */
  async query(
    persistence: Pick<SessionPersistence, "list">,
    projectionStore: Pick<SessionProjectionStore, "list">,
    getOnline: (id: string) => { session: Session; state: string } | undefined,
  ): Promise<SessionDirectorySnapshot> {
    let records: readonly SessionPersistenceSnapshot[];
    let projections: ReadonlyMap<string, SessionProjectionRecord>;
    let before: number;
    let readRevision: number;
    let retriedOfflineChange = false;
    const startRevision = this.#revision;
    for (;;) {
      before = this.#confirmations;
      readRevision = this.#revision;
      records = await persistence.list();
      projections = await readProjections(projectionStore);
      if (before !== this.#confirmations) continue;
      const offlineChanged = records.some(record => {
        if (isSubagentSessionHeader(record.header)) return false;
        const live = this.#live.get(record.header.sessionId);
        return live !== undefined && live.revision > readRevision && !getOnline(record.header.sessionId);
      });
      if (offlineChanged && !retriedOfflineChange) { retriedOfflineChange = true; continue; }
      break;
    }
    const summaries = new Map<string, SessionSummary>();
    for (const record of records) {
      if (isSubagentSessionHeader(record.header)) continue;
      const online = getOnline(record.header.sessionId);
      const a = record.header;
      const b = online?.session.header;
      const compatible = b && a.createdAt === b.createdAt && !!a.isSeeded === !!b.isSeeded &&
        (!a.isSeeded || (b.isSeeded && a.parentSession === b.parentSession && record.inheritedEventCount === online.session.inheritedEventCount));
      if (online && !compatible) console.error("在线会话与已提交身份冲突", a.sessionId);
      const live = this.#live.get(a.sessionId);
      const liveHeader = live?.header;
      const liveCompatible = liveHeader && a.createdAt === liveHeader.createdAt && !!a.isSeeded === !!liveHeader.isSeeded &&
        (!a.isSeeded || (liveHeader.isSeeded && a.parentSession === liveHeader.parentSession && record.inheritedEventCount === live.inheritedEventCount));
      const projection = projections.get(a.sessionId);
      const cold = summarizeCold(record, projection);
      const checkpointCoversLive = live !== undefined && isValidProjection(record, projection) && record.eventCount > live.fieldSeq;
      const observedDuringRead = !online && live && liveCompatible && live.fieldRevision > startRevision && !checkpointCoversLive;
      summaries.set(a.sessionId, online && compatible ? { ...summarize(online.session), running: online.state === "running" } :
        observedDuringRead ? { ...cold, blank: cold.blank && live.summary.blank, updatedAt: Math.max(cold.updatedAt, live.summary.updatedAt) } : cold);
    }
    return { revision: this.#revision, sessions: [...summaries.values()].sort((a, b) => b.updatedAt - a.updatedAt || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0)) };
  }
  /**
   * 注册已提交会话的完整初始快照；同 ID 已存在时保持原摘要。
   * @param session - 已提交并发布的会话。
   * @returns 新增目录项时为 true，已有同 ID 条目时为 false。
   */
  register(session: Session): boolean {
    if (isSubagentSessionHeader(session.header)) return false;
    const summary = summarize(session);
    if (this.#sessions.has(summary.sessionId)) return false;
    this.#sessions.set(summary.sessionId, summary);
    this.#confirmations++;
    this.#emit({ type: "api-session/added", revision: ++this.#revision, summary: { ...summary } });
    return true;
  }
}
