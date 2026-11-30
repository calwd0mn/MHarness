import { randomUUID } from "node:crypto";
import type { InboxActionRequest, PromptRequest } from "@mharness/session/contracts";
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
  | { type: "agent/error"; turn: number | null; message: string };
type ActiveAttempt = { attemptId: string; turn: number; step: number; chunks: Chunk[]; nextIndex: number };
/** 驱动一次已受理 Turn；驱动负责开启并结算执行范围。 */
export type RunTurn = (context: ModelTurnContext) => Promise<void>;

/** 可由 HTTP 层映射的命令失败代码。 */
export class AgentError extends Error {
  constructor(readonly code: "agent_busy" | "session/not-found" | "session/fork-unavailable" | "agent_closed" | "inbox/item-unavailable" | "inbox/steer-unavailable", options?: ErrorOptions) { super(code, options); }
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
  #handoff: Promise<void> = Promise.resolve();
  #pendingAdmission = 0;
  #dispatching = false;
  #wake = false;
  #steerOpen = false;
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
  /** 活动任务、首批领取派发中、在途入队提交、忙碌拒绝日志或空闲状态通知尚未交接完成时，保持新任务忙碌。 */
  get busy(): boolean {
    return this.#state !== "idle" || this.#dispatching || this.#publishingIdle || this.#pendingAdmission > 0 || this.#pendingBusyWrites > 0;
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
        // 轮内压缩终态提交失败后立即封闭准入，避免错误通知观察者向未闭合前缀写入新请求。
        this.#steerOpen = false;
        this.#pendingTerminalFault = true;
        this.beginStop();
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
  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#handoff.then(work);
    this.#handoff = result.then(() => {}, () => {});
    return result;
  }

  /**
   * 提交普通输入到会话队列；相同编号只确认首次受理，不再次唤醒执行。
   * @param request - 客户端编号和待受理文本。
   * @returns 提交成功或已存在回执时确认，不等待模型执行。
   * @throws 运行对象关闭或存储提交失败时拒绝。
   */
  prompt(request: PromptRequest): Promise<{ accepted: true }> {
    this.#pendingAdmission++;
    return this.#serialize(async (): Promise<{ accepted: true }> => {
      if (this.#closing) throw new AgentError("agent_closed");
      if (this.session.inbox.hasRequest(request.requestId)) return { accepted: true };
      await this.session.commit({ type: "agent/inbox/spliced", data: { kind: "enqueue", item: {
        id: randomUUID(), requestId: request.requestId, content: request.content,
      } } });
      if (this.#state === "idle" && !this.#dispatching) this.#startDispatch();
      else if (this.#state === "maintenance" || this.#controller?.signal.aborted || (this.#state === "running" && !this.#steerOpen)) this.#wake = true;
      return { accepted: true };
    }).finally(() => { this.#pendingAdmission--; });
  }

  /**
   * 在会话顺序内查重并提交待发条目的变更；重复操作只返回原受理确认。
   * @param itemId - 当前会话内待变更条目。
   * @param request - 已校验的操作编号及动作。
   * @returns 变更提交或原回执存在时确认。
   * @throws 条目不可用、引导不被当前 Turn 接纳、会话关闭或提交失败时拒绝。
   */
  inboxAction(itemId: string, request: InboxActionRequest): Promise<{ accepted: true }> {
    return this.#serialize(async () => {
      if (this.#closing) throw new AgentError("agent_closed");
      if (this.session.inbox.hasOperation(request.operationId)) return { accepted: true };
      const available = request.action === "steer" ? this.session.inbox.nextTurn : [...this.session.inbox.nextTurn, ...this.session.inbox.nextStep];
      if (!available.some(item => item.id === itemId)) throw new AgentError("inbox/item-unavailable");
      if (request.action === "steer" && (!this.#steerOpen || this.#state !== "running" || this.#turn === null || this.#controller?.signal.aborted)) {
        throw new AgentError("inbox/steer-unavailable");
      }
      const data = request.action === "edit"
        ? { kind: "edit" as const, itemId, operationId: request.operationId, content: [{ type: "text" as const, text: request.text }] }
        : { kind: request.action, itemId, operationId: request.operationId };
      await this.session.commit({ type: "agent/inbox/spliced", data });
      return { accepted: true };
    });
  }

  #startDispatch(): void {
    if (this.#state !== "idle" || this.#dispatching || this.#closing) return;
    this.#dispatching = true;
    this.#controller = new AbortController();
    const signal = this.#controller.signal;
    let finish!: () => void;
    this.#running = new Promise<void>(resolve => { finish = resolve; });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const fatal = this.#pendingTerminalFault;
      this.#dispatching = false;
      this.#steerOpen = false;
      if (fatal) { this.#fatalFault = true; this.beginStop(); }
      this.#controller = undefined;
      this.#turn = null;
      this.#setState("idle");
      this.#pendingTerminalFault = false;
      finish();
      if (fatal) this.#reportFatalFault();
      else if (this.#wake && (this.session.inbox.nextTurn.length || this.session.inbox.nextStep.length)) { this.#wake = false; this.#startDispatch(); }
      else this.#wake = false;
    };
    void this.#serialize(async () => {
      if (signal.aborted) { release(); return; }
      const item = this.session.inbox.nextTurn[0];
      const steering = this.session.inbox.nextStep;
      if (!item && !steering.length) { release(); return; }
      const turn = this.session.snapshot().events.reduce((max, event) => event.type === "turn/start" ? Math.max(max, event.data.turn) : max, 0) + 1;
      try {
        await this.session.commitBatch(() => {
          // 真正构建提交批次时复核取消，避免取消先到仍出队并写入 turn/start。
          if (signal.aborted) throw new DOMException("已取消", "AbortError");
          const currentItem = this.session.inbox.nextTurn[0];
          const currentSteering = this.session.inbox.nextStep;
          if (!currentItem && !currentSteering.length) throw new DOMException("队列已空", "AbortError");
          return [
            { type: "turn/start", data: { turn } },
            ...(currentSteering.length ? [
              { type: "agent/inbox/spliced" as const, data: { kind: "claim" as const, queue: "next-step" as const, itemIds: currentSteering.map(entry => entry.id) } },
              ...currentSteering.map(entry => ({ type: "user/message" as const, surfaceOp: "append" as const,
                data: { turn, requestId: entry.requestId, id: entry.id, role: "user" as const,
                  source: { kind: "user" as const }, content: entry.content } })),
            ] : []),
            ...(currentItem ? [
              { type: "agent/inbox/spliced" as const, data: { kind: "claim" as const, queue: "next-turn" as const, itemIds: [currentItem.id] } },
              { type: "user/message" as const, surfaceOp: "append" as const, data: { turn, requestId: currentItem.requestId, id: currentItem.id,
                role: "user" as const, source: { kind: "user" as const }, content: currentItem.content } },
            ] : []),
          ];
        });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          release();
          return;
        }
        if (error instanceof Error && error.name === "WriteConnectionRetiredError") {
          // 写连接退役时先封闭准入再发布错误，避免错误观察者在卸载前继续写入。
          this.#pendingTerminalFault = true;
          this.beginStop();
        }
        this.#emit({ type: "agent/error", turn: null, message: "消息已排队，但启动执行失败" });
        release();
        return;
      }
      this.#turn = turn;
      this.#steerOpen = true;
      // 首批领取提交确认后再宣布进入 running，避免领取取消或失败时目录出现假运行抖动。
      this.#setState("running");
      return turn;
    }).then(async turn => {
      if (turn === undefined) return;
      const claimNextStep = async (): Promise<boolean> => {
        if (signal.aborted) return false;
        if (!this.session.inbox.nextStep.length) return false;
        try {
          await this.session.commitBatch(() => {
            if (signal.aborted) throw new DOMException("已取消", "AbortError");
            const current = this.session.inbox.nextStep;
            if (!current.length) throw new DOMException("引导已不可用", "AbortError");
            return [
              { type: "agent/inbox/spliced", data: { kind: "claim", queue: "next-step", itemIds: current.map(item => item.id) } },
              ...current.map(item => ({ type: "user/message" as const, surfaceOp: "append" as const,
                data: { turn, requestId: item.requestId, id: item.id, role: "user" as const,
                  source: { kind: "user" as const }, content: item.content } })),
            ];
          });
          return true;
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") return false;
          throw error;
        }
      };
      try {
        await this.runTurn({ session: this.session, turn, step: 1, signal,
          publish: notice => this.#publish(notice),
          settleCompaction: (context, options) => this.settleCompaction(context, options),
          claimSteering: () => this.#serialize(async () => {
            await claimNextStep();
          }),
          continueForSteering: canContinue => this.#serialize(async () => {
            if (!canContinue || signal.aborted) {
              this.#steerOpen = false;
              return false;
            }
            try {
              const claimed = await claimNextStep();
              if (!claimed) this.#steerOpen = false;
              return claimed;
            } catch (error) {
              this.#steerOpen = false;
              throw error;
            }
          }),
          commitStepEnd: (commit, onFailure) => this.#serialize(async () => {
            try {
              await commit();
            } catch (error) {
              // step/end 提交失败后必须先关闭准入再发布错误通知，阻止观察者向故障运行对象落盘新请求。
              this.#steerOpen = false;
              this.#pendingTerminalFault = true;
              this.beginStop();
              onFailure(error);
              throw error;
            }
          }),
          finishTurn: (commit, fatal) => this.#serialize(async () => {
            this.#steerOpen = false;
            if (fatal) { this.#pendingTerminalFault = true; this.beginStop(); }
            try { await commit(); }
            catch (error) { this.#pendingTerminalFault = true; this.beginStop(); throw error; }
          }),
        });
      } catch (error) {
        if (error instanceof TerminalCommitError || error instanceof CompactionTerminalCommitError) this.#pendingTerminalFault = true;
        console.error("Turn 驱动失败", error);
        if (!signal.aborted && !(error instanceof Error && error.name === "AbortError")) this.#reportDirectoryError(turn);
      }
      const end = this.session.snapshot().events.findLast(event => event.type === "turn/end" && event.data.turn === turn);
      if (!signal.aborted && end?.type === "turn/end" && (end.data.reason.kind === "completed" || end.data.reason.kind === "max-tokens")) this.#wake = true;
    }).finally(release);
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
      else if (this.#wake && (this.session.inbox.nextTurn.length || this.session.inbox.nextStep.length)) { this.#wake = false; this.#startDispatch(); }
      else this.#wake = false;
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
    // 分步等待：循环等到在途入队、运行中 Turn（含连续交接）与先前忙碌日志全部退出后原子提交。
    const work = (async () => {
      try {
        do {
          const handoff = this.#handoff;
          const running = this.#running;
          await handoff;
          await Promise.all([running, previousBusyWrites]);
          if (handoff === this.#handoff && running === this.#running && this.#state === "idle" && !this.#dispatching) break;
        } while (true);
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
  /** 等待当前活动（含在途入队与队列操作、运行中任务与忙碌命令日志）彻底退出，不取消活动。 */
  async waitForIdle(): Promise<void> {
    do {
      const handoff = this.#handoff;
      const running = this.#running;
      const busyWrites = this.#busyWrites;
      await handoff;
      await running;
      await busyWrites;
      if (
        handoff === this.#handoff
        && running === this.#running
        && busyWrites === this.#busyWrites
        && this.#state === "idle"
        && !this.#dispatching
        && this.#pendingAdmission === 0
        && this.#pendingBusyWrites === 0
      ) return;
    } while (true);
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
