import { randomUUID } from "node:crypto";
import type { PromptRequest } from "@mharness/session/contracts";
import type { Session, SessionHandle } from "@mharness/session/server";
import { TerminalCommitError, type ExecutionNotice, type ModelTurnContext } from "./model-turn.ts";
import { CompactionTerminalCommitError, type CompactionAttemptContext } from "./compaction-lifecycle.ts";
import type { CommitCompactionSummaryOptions } from "./commit-compaction-summary.ts";
import { settleCompactionSummary, type CompactionSettlementResult } from "./settle-compaction-summary.ts";

type Event = ReturnType<Session["snapshot"]>["events"][number];
type Chunk =
  | { type: "text" | "reasoning"; delta: string }
  | { type: "tool-call-delta"; toolIndex: number; callId?: string; name?: string; argumentsDelta: string };
type StreamFrame =
  | (Omit<Extract<ExecutionNotice, { type: "assistant/start" }>, "type"> & { type: "start"; revision: number })
  | { type: "chunk"; attemptId: string; index: number; chunk: Chunk; revision: number }
  | (Omit<Extract<ExecutionNotice, { type: "assistant/end" }>, "type"> & { type: "end"; revision: number });
/** 已接受事件与实时通知按同一同步观察顺序交付。 */
export type AgentObservation = { type: "event"; event: Event } | { type: "assistant-stream"; frame: StreamFrame }
  | Extract<ExecutionNotice, { type: "agent/error" }>;
type ActiveAttempt = { attemptId: string; turn: number; step: number; chunks: Chunk[]; nextIndex: number };
/** 驱动一次已受理 Turn；驱动负责开启并结算执行范围。 */
export type RunTurn = (context: ModelTurnContext) => Promise<void>;

/** 可由 HTTP 层映射的命令失败代码。 */
export class AgentError extends Error {
  constructor(readonly code: "agent_busy" | "session/not-found" | "session/fork-unavailable" | "agent_closed", options?: ErrorOptions) { super(code, options); }
}

/** 会话级执行占用和实时观察；运行对象跨 Turn 存活。 */
export class ReActAgent {
  #state: "idle" | "running" | "maintenance" = "idle";
  #closing = false;
  #stopped = false;
  #pendingTerminalFault = false;
  #fatalFault = false;
  #controller?: AbortController;
  #turn: number | null = null;
  #settling = false;
  #running: Promise<void> = Promise.resolve();
  #pendingPrompt?: { readonly requestId: string; readonly promise: Promise<{ accepted: true }> };
  #busyWrites: Promise<void> = Promise.resolve();
  #pendingBusyWrites = 0;
  #revision = 0;
  #active?: ActiveAttempt;
  #toolIndices = new Map<number, number>();
  readonly #listeners = new Set<(notice: AgentObservation) => void>();
  readonly #unsubscribe: () => void;
  #publishingIdle = false;
  #directoryErrorTurn: number | undefined;
  readonly #directoryErrorListeners = new Set<(turn: number, message: string) => void>();
  readonly #stateListeners = new Set<(state: "idle" | "running" | "maintenance") => void>();
  readonly #stopListeners = new Set<() => void>();
  readonly #fatalFaultListeners = new Set<() => void>();

  constructor(readonly session: Session, private readonly runTurn: RunTurn, _handle?: SessionHandle) {
    this.#unsubscribe = session.on("session/event", (event) => {
      this.#emit({ type: "event", event });
      if (event.type === "turn/end" && event.data.reason.kind === "error") this.#reportDirectoryError(event.data.turn);
    });
  }
  /** 当前进程内占用；不代表持久化 Turn 的终态。 */
  get state(): "idle" | "running" | "maintenance" { return this.#state; }
  /** 该运行对象是否已完成停止并释放观察。 */
  get stopped(): boolean { return this.#stopped; }
  /**
   * 观察不可恢复的终态提交失败；回调在活动退出并封闭准入后触发，供管理器驱逐卸载实例。
   * @param listener - 终态提交失败后调用的监听器。
   * @returns 解除订阅的函数。
   */
  onFatalFault(listener: () => void): () => void {
    this.#fatalFaultListeners.add(listener);
    return () => { this.#fatalFaultListeners.delete(listener); };
  }
  #reportFatalFault(): void {
    for (const listener of [...this.#fatalFaultListeners]) {
      try { listener(); } catch (error) { console.error("Agent 致命故障监听失败", error); }
    }
  }
  /**
   * 同步观察后续占用状态；idle 通知完成前新活动仍会被判为忙碌。解除订阅不会影响活动。
   * @param listener - 状态变化时同步调用的监听器。
   * @returns 解除订阅的函数。
   */
  onStateChange(listener: (state: "idle" | "running" | "maintenance") => void): () => void {
    this.#stateListeners.add(listener);
    return () => { this.#stateListeners.delete(listener); };
  }
  /**
   * 观察当前 Turn 的公开失败，每轮最多通知一次，不改变聊天观察流。
   * @param listener - 接收失败 Turn 编号及公开文案的同步监听器。
   * @returns 解除订阅的函数。
   */
  onDirectoryError(listener: (turn: number, message: string) => void): () => void {
    this.#directoryErrorListeners.add(listener);
    return () => { this.#directoryErrorListeners.delete(listener); };
  }
  #reportDirectoryError(turn: number, message = "本轮执行失败"): void {
    if (this.#turn !== turn || this.#directoryErrorTurn === turn) return;
    this.#directoryErrorTurn = turn;
    for (const listener of [...this.#directoryErrorListeners]) { try { listener(turn, message); } catch (error) { console.error("Agent 错误监听失败", error); } }
  }
  /**
   * 观察 Agent 停止完成；回调在活动退出后的状态通知之后执行。
   * @param listener - 停止完成时调用的监听器。
   * @returns 解除订阅的函数。
   */
  onStopped(listener: () => void): () => void {
    this.#stopListeners.add(listener);
    return () => { this.#stopListeners.delete(listener); };
  }
  #setState(state: "idle" | "running" | "maintenance"): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#publishingIdle = state === "idle";
    try {
      for (const listener of [...this.#stateListeners]) { try { listener(state); } catch (error) { console.error("Agent 状态监听失败", error); } }
    } finally { this.#publishingIdle = false; }
  }
  /** 活动任务、在途 prompt 提交、忙碌拒绝日志或空闲状态通知尚未交接完成时，保持新任务忙碌。 */
  get busy(): boolean {
    return this.#state !== "idle" || this.#publishingIdle || this.#pendingPrompt !== undefined || this.#pendingBusyWrites > 0;
  }
  /**
   * 在当前维护或 Turn 占用内执行摘要结算。调用方须在原占用内等待返回。
   * @param context - 当前占用的真实信号和轮次。
   * @param options - 摘要模型快照和选区参数。
   * @returns 已确认结局或无安全范围。
   * @throws 上下文不属于当前占用、同时结算、start 前拒绝或持久化检查点失败时抛出。
   */
  async settleCompaction(context: CompactionAttemptContext, options: CommitCompactionSummaryOptions): Promise<CompactionSettlementResult> {
    if (this.#closing || this.#state === "idle" || this.#settling || context.session !== this.session ||
      context.signal !== this.#controller?.signal || context.turn !== this.#turn) throw new Error("摘要上下文不属于当前占用");
    this.#settling = true;
    try {
      return await settleCompactionSummary(context, options);
    } catch (error) {
      if (error instanceof CompactionTerminalCommitError) {
        this.#pendingTerminalFault = true;
      }
      throw error;
    } finally { this.#settling = false; }
  }
  /**
   * 同步捕获已接受前缀与实时草稿，调用方可先订阅再取得截点。
   * @returns 独立数组组成的完整观察快照。
   */
  snapshot() {
    const snapshot = this.session.snapshot();
    return { sessionId: this.session.header.sessionId, inheritedEventCount: this.session.inheritedEventCount,
      cursor: snapshot.cursor, records: snapshot.events.map((event) => ({ type: "event" as const, event })),
      assistantStream: { revision: this.#revision, ...(this.#active ? { activeAttempt: { ...this.#active, chunks: structuredClone(this.#active.chunks) } } : {}) } };
  }
  /**
   * 订阅之后的事件与实时通知；解除订阅不会停止 Turn。
   * @param listener - 按观察顺序同步调用的监听器。
   * @returns 解除订阅的函数。
   */
  onObservation(listener: (notice: AgentObservation) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  #emit(notice: AgentObservation): void {
    for (const listener of [...this.#listeners]) { try { listener(notice); } catch (error) { console.error("Agent 观察监听失败", error); } }
  }
  #publish(notice: ExecutionNotice): void {
    if (notice.type === "agent/error") { this.#emit(notice); this.#reportDirectoryError(notice.turn, notice.message); return; }
    if (notice.type === "assistant/start") {
      const revision = ++this.#revision;
      this.#toolIndices.clear();
      this.#active = { attemptId: notice.attemptId, turn: notice.turn, step: notice.step, chunks: [], nextIndex: 0 };
      this.#emit({ type: "assistant-stream", frame: { ...notice, type: "start", revision } });
    } else if (notice.type === "assistant/chunk") {
      const source = notice.chunk;
      if (source.type === "block-start" && source.blockType === "tool-call") {
        this.#toolIndices.set(source.index, this.#toolIndices.size);
        return;
      }
      let chunk: Chunk;
      if (source.type === "text-delta" || source.type === "reasoning-delta") {
        chunk = { type: source.type === "text-delta" ? "text" : "reasoning", delta: source.text };
      } else if (source.type === "tool-call-delta") {
        const toolIndex = this.#toolIndices.get(source.index);
        if (toolIndex === undefined) return;
        chunk = { type: "tool-call-delta", toolIndex, ...(source.id === undefined ? {} : { callId: source.id }),
          ...(source.name === undefined ? {} : { name: source.name }), argumentsDelta: source.argumentsDelta };
      } else return;
      const active = this.#active;
      if (!active) return;
      const index = active.nextIndex++;
      active.chunks.push(structuredClone(chunk));
      const revision = ++this.#revision;
      this.#emit({ type: "assistant-stream", frame: { type: "chunk", attemptId: notice.attemptId, index, chunk, revision } });
    } else {
      const index = this.#active?.nextIndex ?? 0;
      this.#active = undefined;
      const revision = ++this.#revision;
      this.#emit({ type: "assistant-stream", frame: { ...notice, type: "end", index, revision } });
    }
  }
  /**
   * 查重并异步原子受理一次 prompt：先通过单次 `commitBatch` 落盘 `[turn/start, user/message]`，
   * 落盘确认后再启动后台 Turn 并返回确认；并发到达的同 `requestId` 合并到同一次在途提交。
   * @param request - 客户端编号和待受理文本。
   * @returns 首次落盘受理或此前已受理均返回确认；不等待模型执行完成。
   * @throws 新编号遇占用或关闭时拒绝 AgentError；底层提交失败时原样拒绝且不占用该编号。
   */
  prompt(request: PromptRequest): Promise<{ accepted: true }> {
    const events = this.session.snapshot().events;
    if (events.some((event) => event.seq >= this.session.inheritedEventCount && event.type === "user/message"
      && event.data.source.kind === "user" && "requestId" in event.data && event.data.requestId === request.requestId)) {
      return Promise.resolve({ accepted: true });
    }
    if (this.#pendingPrompt?.requestId === request.requestId) {
      return this.#pendingPrompt.promise;
    }
    try {
      this.#assertAdmission();
    } catch (error) {
      return Promise.reject(error);
    }
    const turn = events.reduce((max, event) => event.type === "turn/start" ? Math.max(max, event.data.turn) : max, 0) + 1;
    let entry!: { readonly requestId: string; readonly promise: Promise<{ accepted: true }> };
    const promise = Promise.resolve().then(async (): Promise<{ accepted: true }> => {
      try {
        await this.session.commitBatch(() => [
          { type: "turn/start", data: { turn } },
          {
            type: "user/message",
            surfaceOp: "append",
            data: {
              turn,
              requestId: request.requestId,
              id: randomUUID(),
              role: "user",
              source: { kind: "user" },
              content: request.content,
            },
          },
        ]);
      } catch (error) {
        if (this.#pendingPrompt === entry) this.#pendingPrompt = undefined;
        throw error;
      }
      this.#turn = turn;
      this.#controller = new AbortController();
      let finishRunning!: () => void;
      this.#running = new Promise<void>((resolve) => { finishRunning = resolve; });
      this.#setState("running");
      // 先切入 running 再清除 pendingPrompt，避免 busy 出现短暂空窗。
      if (this.#pendingPrompt === entry) this.#pendingPrompt = undefined;
      if (this.#closing) this.#controller.abort();
      const signal = this.#controller.signal;
      this.#pendingTerminalFault = false;
      void Promise.resolve().then(() => this.runTurn({
        session: this.session, turn, step: 1, signal,
        publish: (notice) => this.#publish(notice),
        settleCompaction: (context, options) => this.settleCompaction(context, options),
      }))
        .catch((error: unknown) => {
          if (error instanceof TerminalCommitError || error instanceof CompactionTerminalCommitError) {
            this.#pendingTerminalFault = true;
          }
          console.error("Turn 驱动失败", error);
          if (!signal.aborted && !(error instanceof Error && error.name === "AbortError")) this.#reportDirectoryError(turn);
        })
        .finally(() => {
          if (this.#pendingTerminalFault) {
            // 在切回 idle 前同步封闭准入，彻底消除微任务空窗并抑制后续任务写入故障前缀。
            this.#fatalFault = true;
            this.beginStop();
          }
          this.#controller = undefined;
          this.#turn = null;
          this.#setState("idle");
        })
        .then(() => {
          const shouldEvict = this.#pendingTerminalFault;
          this.#pendingTerminalFault = false;
          finishRunning();
          // 须在 finishRunning() 兑现 #running 后通知驱逐，避免 stop() -> waitForIdle() 死锁。
          if (shouldEvict) this.#reportFatalFault();
        });
      return { accepted: true };
    });
    entry = { requestId: request.requestId, promise };
    this.#pendingPrompt = entry;
    return promise;
  }
  /**
   * 在会话空闲时独占执行维护任务，取消信号作用于该任务。
   * @param work - 接收取消信号并负责自身收尾的维护任务。
   * @returns 任务退出并释放占用后返回任务结果；任务失败时以原错误拒绝。
   * @throws 会话关闭或忙碌时拒绝。
   */
  runMaintenance<TResult>(work: (signal: AbortSignal) => Promise<TResult>): Promise<TResult> {
    try { this.#assertAdmission(); } catch (error) { return Promise.reject(error); }
    this.#controller = new AbortController();
    let finishRunning!: () => void;
    this.#running = new Promise<void>(resolve => { finishRunning = resolve; });
    this.#setState("maintenance");
    const signal = this.#controller.signal;
    this.#pendingTerminalFault = false;
    const task = Promise.resolve().then(() => work(signal))
      .catch((error: unknown) => {
        if (error instanceof CompactionTerminalCommitError) {
          this.#pendingTerminalFault = true;
        }
        throw error;
      })
      .finally(() => {
        if (this.#pendingTerminalFault) {
          this.#fatalFault = true;
          this.beginStop();
        }
        this.#controller = undefined;
        this.#setState("idle");
      });
    const settle = () => {
      const shouldEvict = this.#pendingTerminalFault;
      this.#pendingTerminalFault = false;
      finishRunning();
      if (shouldEvict) this.#reportFatalFault();
    };
    void task.then(settle, settle);
    return task;
  }
  /**
   * 等待当前活动（含在途 prompt 落盘及其启动的 Turn）交出写入权，再原子提交同一条命令的 busy 记录。
   * @param run - 已识别且在到达时判为忙碌的命令事件数据。
   * @param text - 可保存和返回的忙碌原因。
   * @throws 会话关闭或提交失败时拒绝；调用方不能据此承诺记录已持久化。
   */
  async recordBusyCommand(run: Extract<Event, { type: "command/run" }>["data"], text: string): Promise<void> {
    if (this.#closing) throw new AgentError("agent_closed");
    this.#pendingBusyWrites++;
    const previousBusyWrites = this.#busyWrites;
    // 分步等待：先等在途 prompt 落盘并切入 #running，再等该活动与先前忙碌日志退出后原子提交。
    const work = (async () => {
      try {
        await this.#pendingPrompt?.promise.catch(() => {});
        await Promise.all([this.#running, previousBusyWrites]);
        if (this.#fatalFault) throw new AgentError("agent_closed");
        await this.session.commitBatch(() => [
          { type: "command/run", data: run },
          { type: "command/done", data: { commandId: run.commandId, kind: "error", text } },
        ]);
      } finally {
        this.#pendingBusyWrites--;
      }
    })();
    this.#busyWrites = work.then(() => {}, () => {});
    await work;
  }
  #assertAdmission(): void {
    if (this.#closing) throw new AgentError("agent_closed");
    if (this.busy) throw new AgentError("agent_busy");
  }
  /** 请求取消当前活动；完成仍需等待运行退出。空闲时不产生影响。 */
  cancel(): void { this.#controller?.abort(); }
  /** 等待当前活动（含在途 prompt 提交、运行中任务与忙碌命令日志）退出，不取消活动。 */
  async waitForIdle(): Promise<void> {
    await this.#pendingPrompt?.promise.catch(() => {});
    await this.#running;
    await this.#busyWrites;
  }
  /** 同步停止接收新输入并请求取消当前活动；活动退出和观察解绑仍须等待 stop。 */
  beginStop(): void {
    this.#closing = true;
    this.cancel();
  }
  /** 停止接收新输入，取消并等待当前活动，再解绑观察。 */
  async stop(): Promise<void> {
    this.beginStop();
    try {
      await this.waitForIdle();
    } finally {
      this.#stopped = true;
      this.#unsubscribe();
      for (const listener of [...this.#stopListeners]) { try { listener(); } catch (error) { console.error("Agent 停止监听失败", error); } }
      this.#stopListeners.clear();
      this.#stateListeners.clear();
      this.#directoryErrorListeners.clear();
      this.#fatalFaultListeners.clear();
    }
  }
}
