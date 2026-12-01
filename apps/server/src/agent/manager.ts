import {
  isSubagentSessionHeader,
  recoverInterruptedSession,
  Session,
  MemorySessionStore,
  type SessionHeader,
  type SessionHandle,
  type SessionPersistence,
  type SessionProjectionStore,
  type SubagentSessionHeader,
} from "@mharness/session/server";
import { AgentError, ReActAgent, type ReActAgentOptions, type RunTurn } from "./react-agent.ts";

type Event = ReturnType<Session["snapshot"]>["events"][number];
type ForkHeader = Extract<SessionHeader, { isSeeded: true }>;
type Persistence = Pick<SessionPersistence, "open" | "create"> & Partial<Pick<SessionPersistence, "stat">>;
type Entry = { agent: ReActAgent; handle: SessionHandle };

/** `AgentManager` 可选装配项，用于向写句柄透传非阻塞目录投影存储与向 `ReActAgent` 透传附件依赖。 */
export interface AgentManagerOptions extends ReActAgentOptions {
  /** 可选的会话目录投影存储。 */
  readonly projectionStore?: SessionProjectionStore;
  /** 目录投影写入失败时的诊断回调。 */
  readonly onProjectionError?: (error: unknown) => void;
}

/** 合并同会话并发加载并持有写入权，直到管理器显式关闭。 */
export class AgentManager {
  readonly #entries = new Map<string, Entry>();
  readonly #loading = new Map<string, Promise<ReActAgent>>();
  readonly #evicting = new Map<string, Promise<void>>();
  readonly #listeners = new Set<(agent: ReActAgent) => void>();
  readonly #sessions = new MemorySessionStore();
  readonly #lifetime = new AbortController();
  readonly #projectionStore?: SessionProjectionStore;
  readonly #onProjectionError?: (error: unknown) => void;
  readonly #agentOptions?: ReActAgentOptions;
  #closing?: Promise<void>;
  /**
   * 创建会话运行对象管理器。
   * @param persistence - 提供会话写句柄打开与创建的存储。
   * @param runTurn - 接管每个已受理 Turn 的驱动。
   * @param options - 可选的目录投影存储、错误告警回调与附件受理依赖。
   */
  constructor(
    private readonly persistence: Persistence,
    private readonly runTurn: RunTurn,
    options?: AgentManagerOptions,
  ) {
    this.#projectionStore = options?.projectionStore;
    this.#onProjectionError = options?.onProjectionError;
    if (options?.attachmentReceipts || options?.resolveInputModalities || options?.attachmentLimits) {
      this.#agentOptions = {
        ...(options.attachmentReceipts ? { attachmentReceipts: options.attachmentReceipts } : {}),
        ...(options.resolveInputModalities ? { resolveInputModalities: options.resolveInputModalities } : {}),
        ...(options.attachmentLimits ? { attachmentLimits: options.attachmentLimits } : {}),
      };
    }
  }
  /**
   * 只查询已加载实例，不触发存储读取或加载。
   * @param sessionId - 会话标识。
   * @returns 已加载实例；不存在时返回 undefined。
   */
  get(sessionId: string): ReActAgent | undefined { return this.#entries.get(sessionId)?.agent; }
  /**
   * 判断目标会话是否为只读子会话；优先读取已加载头，未加载时只读查询 `stat()` 而不触发 `load()`。
   * @param sessionId - 会话标识。
   * @returns 目标会话已提交且 `kind === "subagent"` 时返回 `true`。
   */
  async isSubagent(sessionId: string): Promise<boolean> {
    const loaded = this.get(sessionId);
    if (loaded) return isSubagentSessionHeader(loaded.session.header);
    // 管理器已关闭时底层持久化可能同步关闭，不再发起 stat 查询，交由后续命令边界处理。
    if (this.#closing) return false;
    const stat = await this.persistence.stat?.(sessionId);
    return stat !== undefined && isSubagentSessionHeader(stat.header);
  }
  /**
   * 注册后续加载通知；加载完成后、受理请求前同步通知。
   * @param listener - 接收新加载的 Agent。
   * @returns 解除订阅的函数。
   */
  onLoaded(listener: (agent: ReActAgent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  /**
   * 取得已加载实例或合并同一会话的并发加载，完成恢复和写入器绑定后发布。
   * @param sessionId - 要加载的会话标识。
   * @returns 已完成装配的唯一会话实例。
   * @throws 会话不存在、写入权不可用、恢复失败或管理器关闭时拒绝。
   */
  load(sessionId: string): Promise<ReActAgent> {
    if (this.#closing) return Promise.reject(new AgentError("agent_closed"));
    const existing = this.get(sessionId);
    if (existing) return Promise.resolve(existing);
    const pending = this.#loading.get(sessionId);
    if (pending) return pending.then((agent) => {
      if (this.#closing) throw new AgentError("agent_closed");
      return agent;
    });
    const task = this.#load(sessionId).finally(() => { this.#loading.delete(sessionId); });
    this.#loading.set(sessionId, task);
    return task;
  }
  /**
   * 观察之后成功发布的普通空会话或分支；回调可立即查询完整初始快照（分支同时可查询 Agent）。
   * @param listener - 接收新发布 Session 的观察者。
   * @returns 解除订阅的函数。
   */
  onSessionCreated(listener: (session: Session) => void): () => void {
    return this.#sessions.on("session/created", listener);
  }

  /**
   * 为已确认提交的普通空会话派发 `session/created` 通知，派发后立即释放内存引用且不创建或驻留 Agent。
   * @param header - 已提交空会话的会话头。
   */
  publishCreatedEmptySession(header: SessionHeader): void {
    const session = this.#sessions.prepare(header);
    try {
      this.#sessions.publish(session);
    } finally {
      this.#sessions.release(session);
    }
  }

  /**
   * 读取一次父会话前缀；已加载时同步截取内存，否则短暂持有只读句柄。
   * @param sessionId - 父会话标识。
   * @returns 一次完整前缀；从存储读取时，释放只读句柄后兑现。
   * @throws 父会话不存在，或只读访问及关闭失败时拒绝。
   */
  async readForkSource(sessionId: string): Promise<readonly Event[]> {
    const agent = this.get(sessionId);
    if (agent) return agent.session.snapshot().events;
    const handle = await this.persistence.open(sessionId, "read");
    if (!handle) throw new AgentError("session/not-found");
    try { return await handle.read(); } finally { await handle.close(); }
  }

  /**
   * 保留子会话激活位置并准备完整首批；同 ID 的 load 等待该次初始化。
   * @param header - 尚未使用的子会话标识和直接父会话元数据。
   * @param readSeed - 读取并选择一次父快照，返回连续的继承前缀。
   * @returns 批次得到确认、绑定写入器且发布后的 Agent。
   * @throws 重复标识、提交前关闭、取种或初始化失败时拒绝。
   */
  initializeFork(header: ForkHeader, readSeed: () => Promise<readonly Event[]>): Promise<ReActAgent> {
    if (this.#closing) return Promise.reject(new AgentError("agent_closed"));
    const { sessionId } = header;
    if (this.#loading.has(sessionId) || this.get(sessionId)) return Promise.reject(new Error("会话 ID 已占用"));
    // 先占据加载位置，防止首批提交后并发 load 再争夺同一写入权。
    const task = Promise.resolve().then(() => this.#initializeFork(header, readSeed)).finally(() => {
      this.#loading.delete(sessionId);
    });
    this.#loading.set(sessionId, task);
    return task;
  }

  async #initializeFork(header: ForkHeader, readSeed: () => Promise<readonly Event[]>): Promise<ReActAgent> {
    const signal = this.#lifetime.signal;
    signal.throwIfAborted();
    const events = await readSeed();
    signal.throwIfAborted();
    const session = this.#sessions.prepare(header, { kind: "fork", events });
    const handle = await this.persistence.create(session.header, { inheritedEventCount: session.inheritedEventCount, signal });
    let agent: ReActAgent | undefined;
    try {
      signal.throwIfAborted();
      await handle.append(session.snapshot().events);
      agent = new ReActAgent(session, this.runTurn, handle, this.#agentOptions);
      const forkAgent = agent;
      forkAgent.onFatalFault(() => { void this.evict(header.sessionId, forkAgent); });
      this.#bindWriter(handle, agent, true);
      // append 一旦确认，对应分支已存在；关闭中的 Agent 在交给观察者前封住任务准入。
      const closing = signal.aborted;
      if (closing) agent.beginStop();
      this.#entries.set(header.sessionId, { agent, handle });
      // 持久快照的观察者须先接上增量，创建监听器可能同步追加。
      this.#notifyLoaded(agent);
      this.#sessions.publish(session);
      if (closing) await agent.stop();
      return agent;
    } catch (error) {
      try { await agent?.stop(); } finally { await handle.close(); }
      throw error;
    }
  }
  /**
   * 原子创建并物化一次性持久化子会话，绑定自定义 `runTurn` 驱动并登记进在线索引以支持只读实时观测（不广播顶层普通会话目录，也不写入目录投影存储）。
   * 登记到 `#loading` 以与 `close()` 及同 ID 并发加载协调；调用方负责在子 Turn 结算后通过 `releaseSubagent()` 释放运行对象与写句柄。
   * @param header - 完整的子会话元数据头。
   * @param runTurn - 专为该子会话角色构建的 Turn 驱动。
   * @returns 已绑定写句柄并就绪的一次性子 `ReActAgent`。
   * @throws 管理器正在关闭、标识已占用、元数据无效或持久化提交失败时拒绝。
   */
  createSubagent(header: SubagentSessionHeader, runTurn: RunTurn): Promise<ReActAgent> {
    if (this.#closing || this.#lifetime.signal.aborted) return Promise.reject(new AgentError("agent_closed"));
    const { sessionId } = header;
    if (this.#loading.has(sessionId) || this.get(sessionId)) return Promise.reject(new Error("会话 ID 已占用"));
    const task = Promise.resolve().then(() => this.#createSubagent(header, runTurn)).finally(() => {
      this.#loading.delete(sessionId);
    });
    this.#loading.set(sessionId, task);
    return task;
  }

  async #createSubagent(header: SubagentSessionHeader, runTurn: RunTurn): Promise<ReActAgent> {
    const signal = this.#lifetime.signal;
    signal.throwIfAborted();
    const { sessionId } = header;
    const handle = await this.persistence.create(header, { signal });
    let agent: ReActAgent | undefined;
    try {
      signal.throwIfAborted();
      await handle.flush();
      const session = new Session(handle.header);
      agent = new ReActAgent(session, runTurn, handle, this.#agentOptions);
      const subAgent = agent;
      subAgent.onFatalFault(() => { void this.evict(sessionId, subAgent); });
      // 子会话不进入顶层会话目录，绑定写句柄时不透传 projectionStore 以避免写入冗余投影行。
      handle.bind(subAgent.session);
      if (this.#closing || signal.aborted) {
        await subAgent.stop();
        throw new AgentError("agent_closed");
      }
      this.#entries.set(sessionId, { agent: subAgent, handle });
      this.#notifyLoaded(subAgent);
      return subAgent;
    } catch (error) {
      try { await agent?.stop(); } finally { await handle.close(); }
      throw error;
    }
  }
  /**
   * 安全排空并释放一次性子会话运行对象与写句柄：先封住新任务准入并等待当前子 Turn 空闲，
   * 再通过 `#evicting` 协调从在线索引摘除并关闭写句柄，确保并发关闭安全幂等。
   * @param sessionId - 子会话标识。
   * @param agent - 由 `createSubagent` 创建的子 Agent 实例。
   */
  async releaseSubagent(sessionId: string, agent: ReActAgent): Promise<void> {
    agent.beginStop();
    await agent.waitForIdle();
    await this.evict(sessionId, agent);
  }
  /**
   * 驱逐已发生不可恢复终态故障的运行对象：立即从在线索引摘除，异步停止实例并释放写句柄。
   * 管理器正在关闭时不提前摘除，交由 `close()` 统一停止并汇总清理错误。
   * @param sessionId - 要驱逐的会话标识。
   * @param agent - 触发驱逐的目标实例；若当前在线实例已不是该对象则幂等返回。
   * @returns 目标会话的驱逐清理（停止实例并关闭写句柄）完成后兑现。
   */
  evict(sessionId: string, agent: ReActAgent): Promise<void> {
    if (this.#closing) return this.#evicting.get(sessionId) ?? Promise.resolve();
    const entry = this.#entries.get(sessionId);
    if (!entry || entry.agent !== agent) return this.#evicting.get(sessionId) ?? Promise.resolve();
    this.#entries.delete(sessionId);
    let task!: Promise<void>;
    task = Promise.resolve().then(async () => {
      try {
        try {
          await entry.agent.stop();
        } finally {
          await entry.handle.close();
        }
      } catch (error) {
        console.error("驱逐故障 Agent 失败", error);
      } finally {
        this.#sessions.release(entry.agent.session);
        if (this.#evicting.get(sessionId) === task) this.#evicting.delete(sessionId);
      }
    });
    this.#evicting.set(sessionId, task);
    return task;
  }
  async #load(sessionId: string): Promise<ReActAgent> {
    while (this.#evicting.has(sessionId)) {
      await this.#evicting.get(sessionId);
      if (this.#closing) throw new AgentError("agent_closed");
    }
    const handle = await this.persistence.open(sessionId, "write");
    if (!handle) throw new AgentError("session/not-found");
    try {
      await recoverInterruptedSession(handle);
      const events = await handle.read();
      const session = new Session(handle.header, { seed: { kind: "restore", events, inheritedEventCount: handle.inheritedEventCount } });
      const agent = new ReActAgent(session, this.runTurn, handle, this.#agentOptions);
      agent.onFatalFault(() => { void this.evict(sessionId, agent); });
      this.#bindWriter(handle, agent);
      if (this.#closing) { await agent.stop(); throw new AgentError("agent_closed"); }
      this.#entries.set(sessionId, { agent, handle });
      this.#notifyLoaded(agent);
      return agent;
    } catch (error) { await handle.close(); throw error; }
  }
  #bindWriter(handle: SessionHandle, agent: ReActAgent, initialCommit = false): void {
    handle.bind(agent.session, {
      ...(this.#projectionStore ? { projectionStore: this.#projectionStore } : {}),
      ...(this.#onProjectionError ? { onProjectionError: this.#onProjectionError } : {}),
      initialCommit,
    });
  }
  #notifyLoaded(agent: ReActAgent): void {
    for (const listener of [...this.#listeners]) { try { listener(agent); } catch (error) { console.error("Agent 加载监听失败", error); } }
  }
  /**
   * 停止所有输入并同时取消活动，等待加载和活动退出后释放写入权。
   * @returns 所有句柄关闭后兑现；资源与执行失败以 AggregateError 汇总，调用方的会话不存在或分支不可用拒绝不计入。
   */
  close(): Promise<void> {
    if (!this.#closing) {
      let start!: () => void;
      this.#closing = new Promise<void>((resolve, reject) => {
        start = () => { void this.#close().then(resolve, reject); };
      });
      start();
    }
    return this.#closing;
  }

  async #close(): Promise<void> {
    this.#lifetime.abort(new AgentError("agent_closed"));
    const stopping = Promise.allSettled([...this.#entries.values()].map(({ agent }) => agent.stop()));
    const loading = await Promise.allSettled([...this.#loading.values()]);
    const errors: unknown[] = [];
    for (const result of loading) {
      if (result.status === "rejected" && !(result.reason instanceof AgentError && ["agent_closed", "session/fork-unavailable", "session/not-found"].includes(result.reason.code))) {
        errors.push(result.reason);
      }
    }
    for (const result of await stopping) {
      if (result.status === "rejected") errors.push(result.reason);
    }
    await Promise.allSettled([...this.#evicting.values()]);
    // 关闭期间新发布的分支已由初始化路径停止，此处也需释放其写入权。
    for (const { agent, handle } of this.#entries.values()) {
      try { await handle.close(); } catch (error) { errors.push(error); }
      finally { this.#sessions.release(agent.session); }
    }
    this.#entries.clear();
    this.#listeners.clear();
    if (errors.length) throw new AggregateError(errors, "关闭 Agent 失败");
  }
}
