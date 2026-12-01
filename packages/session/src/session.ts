import { isDeepStrictEqual } from "node:util";
import type { FileAttachmentRef, ImageAttachmentRef, UserContentBlock } from "./attachments.ts";
import {
  sessionPositionSchema,
  snapshotSessionEvent,
  type SessionAppendInput,
  type SessionEvent,
} from "./events.ts";
import { indexSurfaceToolGroups, isCompleteSurfaceToolRange } from "./surface-tool-pairs.ts";
import { SessionToolCalls } from "./tool-calls.ts";
import { projectListMetadata } from "./list-metadata.ts";
import { SessionInbox, type SessionInboxView } from "./inbox.ts";
import {
  freezeSubagentHeader,
  isSubagentSessionHeader,
  type SubagentSessionHeader,
} from "./subagent-header.ts";

/** 会话事件中被引用的附件元数据条目（区分图片与通用文件）。 */
export type ReferencedAttachment =
  | Readonly<{ kind: "image"; ref: ImageAttachmentRef }>
  | Readonly<{ kind: "file"; ref: FileAttachmentRef }>;

function collectContentBlocks(blocks: readonly UserContentBlock[], target: Map<string, ReferencedAttachment>): void {
  for (const block of blocks) {
    if (block.type === "image") {
      if (!target.has(block.attachment.attachmentId)) {
        target.set(block.attachment.attachmentId, { kind: "image", ref: block.attachment });
      }
    } else if (block.type === "file") {
      if (!target.has(block.attachment.attachmentId)) {
        target.set(block.attachment.attachmentId, { kind: "file", ref: block.attachment });
      }
    }
  }
}

/**
 * 收集会话已提交事件前缀（含 Fork 继承前缀与待发队列事件）中引用的全部附件元数据。
 * @param events - 会话事件列表。
 * @returns 以 `attachmentId` 为键的附件元数据映射（同 ID 首次出现为准）。
 */
export function collectReferencedAttachments(events: readonly SessionEvent[]): Map<string, ReferencedAttachment> {
  const result = new Map<string, ReferencedAttachment>();
  for (const event of events) {
    if (event.type === "user/message" && event.data.source.kind === "user") {
      collectContentBlocks(event.data.content, result);
    } else if (event.type === "agent/inbox/spliced") {
      if (event.data.kind === "enqueue") {
        collectContentBlocks(event.data.item.content, result);
      } else if (event.data.kind === "edit") {
        collectContentBlocks(event.data.content, result);
      }
    }
  }
  return result;
}

/**
 * 收集会话已提交事件前缀（含 Fork 继承前缀与待发队列事件）中引用的全部 `attachmentId`。
 * @param events - 会话事件列表。
 * @returns 去重后的 `attachmentId` 集合。
 */
export function collectReferencedAttachmentIds(events: readonly SessionEvent[]): Set<string> {
  return new Set(collectReferencedAttachments(events).keys());
}

/** 独立于事件日志的元数据。分支记录直接父会话，子会话记录委托身份与深度，创建时间使用 Unix 毫秒。 */
export type SessionHeader =
  | (Readonly<{
    sessionId: string;
    createdAt: number;
  }> & (
    | { readonly kind?: undefined; readonly isSeeded?: false; readonly parentSession?: never }
    | { readonly kind?: undefined; readonly isSeeded: true; readonly parentSession: string }
  ))
  | SubagentSessionHeader;

/** 分支复制已选好的完整前缀，恢复接收持久化原始值并保留既有继承标记。 */
export type SessionSeed =
  | { readonly kind: "fork"; readonly events: readonly SessionEvent[] }
  | {
    readonly kind: "restore";
    readonly events: readonly unknown[];
    /** 当前会话自己继承的前缀长度，普通会话传零。 */
    readonly inheritedEventCount: number;
  };

/** 一次读取截点的事件及完整前缀游标，范围读取也保留该截点的游标。 */
export interface SessionSnapshot {
  readonly cursor: number;
  readonly events: readonly SessionEvent[];
}

/** 在线会话绑定的底层提交器；commit 确认落盘后 Session 才安装进内存并发布事件。 */
export interface SessionCommitter {
  /** 原子持久化连续事件批次；失败时必须拒绝且不产生部分写入。 */
  readonly commit: (events: readonly SessionEvent[]) => Promise<void>;
}

/** 批量提交的可选生命周期钩子。 */
export interface SessionCommitBatchOptions {
  /** 整批本地构建与全部校验通过、即将进入底层提交前同步触发，用于区分本地校验失败与存储提交失败。 */
  readonly onPrepared?: () => void;
}

/** 当前 surface 中的事件节点；顺序由读取结果决定，而非事件序号。 */
export type SurfaceNode = Extract<SessionEvent, { surfaceOp: unknown }>;
/** 从当前 surface 提取的不可变模型消息。 */
export type SessionMessage = Extract<SurfaceNode, { type: "user/message" }>["data"]
  | Extract<SurfaceNode, { type: "assistant/message" | "tool/result" }>["data"]["message"];

function messageOf(event: SurfaceNode): SessionMessage {
  return event.type === "user/message" ? event.data : event.data.message;
}

type ReportListenerError = (error: unknown) => void;

type UnionKeys<T> = T extends unknown ? keyof T : never;
type AppendedEvent<Input extends SessionAppendInput> = Extract<SessionEvent, { type: Input["type"] }>;

// TypeScript 的结构化赋值允许变量携带额外字段，需要按实参的键补做检查。
type UnexpectedAppendFields<Input> = Input extends { readonly type: infer Type; readonly data: infer Data }
  ? Extract<"seq", keyof Input> | Exclude<
    UnionKeys<Data>,
    UnionKeys<Extract<SessionAppendInput, { type: Type }>["data"]>
  >
  : never;

class Notifications<T> {
  readonly #listeners = new Set<(payload: T) => void>();

  constructor(private readonly reportError: ReportListenerError) {}

  on(listener: (payload: T) => void): () => void {
    const registration = (payload: T) => listener(payload);
    this.#listeners.add(registration);
    return () => { this.#listeners.delete(registration); };
  }

  emit(payload: T): void {
    for (const listener of [...this.#listeners]) {
      try {
        const result: unknown = listener(payload);
        if (result instanceof Promise) void result.catch((error: unknown) => this.#report(error));
      } catch (error) {
        this.#report(error);
      }
    }
  }

  #report(error: unknown): void {
    try {
      this.reportError(error);
    } catch (reportingError) {
      console.error("会话监听错误报告失败", reportingError);
    }
  }
}

function reportListenerError(error: unknown): void {
  console.error("会话监听器失败", error);
}

/** 在内存中接受和读取会话事件。已绑定提交器时采用 Commit-Before-Publish 异步串行提交。 */
export class Session {
  readonly #events: SessionEvent[] = [];
  #toolCalls = new SessionToolCalls();
  readonly #notifications: { "session/event": Notifications<SessionEvent> };
  #committer?: SessionCommitter;
  #commitTail: Promise<void> = Promise.resolve();
  #appending = false;
  #surface: SurfaceNode[] = [];
  #messages: SessionMessage[] | undefined = [];
  #replaceGeneration = 0;
  #listBlank = true;
  #lastPromptAt: number | null = null;
  #inbox = new SessionInbox();
  #inboxView?: SessionInboxView;

  /** 此 Session 持有的独立元数据快照。 */
  readonly header: SessionHeader;

  /** 本会话继承的事件数量，也是分支第一条自有记录的位置。 */
  readonly inheritedEventCount: number;

  /**
   * 创建空 Session，或在发布前验证并安装一个日志前缀。
   * @param header - 独立于日志的会话身份和创建时间。
   * @param options - 可提供分支或恢复前缀，以及监听失败报告入口。缺省报告入口输出诊断。
   * @throws 元数据、重放事件、孤立修剪标记或分支继承边界无效时抛出。
   */
  constructor(header: SessionHeader, options: { seed?: SessionSeed; reportError?: ReportListenerError } = {}) {
    const { sessionId, createdAt } = header;
    sessionPositionSchema.parse(createdAt);
    if (typeof sessionId !== "string" || !sessionId ||
      (header.isSeeded === true && (typeof header.parentSession !== "string" || !header.parentSession))) {
      throw new TypeError("会话标识和分支的父会话标识必须存在");
    }
    const { seed, reportError = reportListenerError } = options;
    this.header = isSubagentSessionHeader(header)
      ? freezeSubagentHeader(header)
      : Object.freeze(header.isSeeded === true
        ? { sessionId, createdAt, isSeeded: true, parentSession: header.parentSession }
        : { sessionId, createdAt, ...(header.isSeeded === false ? { isSeeded: false as const } : {}) });
    this.#notifications = { "session/event": new Notifications<SessionEvent>(reportError) };
    this.inheritedEventCount = seed?.kind === "fork" ? seed.events.length : seed?.inheritedEventCount ?? 0;
    sessionPositionSchema.parse(this.inheritedEventCount);
    if (seed?.kind === "fork" && header.isSeeded !== true) {
      throw new TypeError("分支前缀需要分支元数据");
    }

    for (const raw of seed?.events ?? []) {
      this.#accept(snapshotSessionEvent(raw, this.seq, "replay"));
    }
    this.#assertPruneComplete();
    if (seed?.kind === "fork") {
      this.#accept(snapshotSessionEvent({
        type: "session/end-seed", time: createdAt, data: { inherited: true },
      }, this.seq, "append"));
    }
    const marker = this.#events.findLast((event) => event.type === "session/end-seed");
    const expectedMarker = header.isSeeded === true ? this.inheritedEventCount : undefined;
    if (marker?.seq !== expectedMarker || (expectedMarker === undefined && this.inheritedEventCount !== 0)) {
      throw new RangeError("会话继承标记与继承计数不符");
    }
  }

  /** 已接受的事件数，也是下一次追加分配的位置。 */
  get seq(): number {
    return this.#events.length;
  }

  /** 自有事件产生的只读队列与回执视图；已持有的视图随成功提交更新，队列访问返回独立数组。 */
  get inbox(): SessionInboxView {
    if (this.#inboxView) return this.#inboxView;
    const session = this;
    return this.#inboxView = Object.freeze({
      get nextTurn() { return session.#inbox.nextTurn; },
      get nextStep() { return session.#inbox.nextStep; },
      hasRequest: (id: string) => session.#inbox.hasRequest(id),
      hasOperation: (id: string) => session.#inbox.hasOperation(id),
    });
  }

  /** @returns 已安装事件的目录投影，活动时间由自有普通入队和真实用户消息推进。 */
  get listMetadata(): Readonly<{ blank: boolean; lastPromptAt: number | null }> {
    return { blank: this.#listBlank, lastPromptAt: this.#lastPromptAt };
  }

  /**
   * 在未绑定持久化提交器的纯内存会话中，同步接受一条记录并向当前监听器发布。
   * 已绑定提交器的在线会话禁止调用本方法，请改用 `commit()` 或 `commitBatch()`。
   * @param candidate - 载荷的字段须符合事件类别。调用方不得传入序号，省略时间时使用当前 Unix 毫秒。
   * @returns 已接受的不可变事件，与日志和通知共享同一快照。单一事件类别可直接读取该类别的载荷，联合输入返回对应类别的联合。
   * @throws 已绑定持久化提交器、事件载荷或日志关联无效、压缩终态 ID 已存在、尝试普通追加修剪标记或自行写入分支标记，或在当前追加中重入时抛出。
   */
  append<const Input extends SessionAppendInput>(
    candidate: Input & ([UnexpectedAppendFields<NoInfer<Input>>] extends [never] ? unknown : never),
  ): AppendedEvent<Input> {
    if (this.#committer) throw new Error("已绑定写句柄的会话禁止同步追加，请使用 commit() 或 commitBatch()");
    if (this.#appending) throw new Error("会话事件追加不允许重入");
    this.#appending = true;
    try {
      const event = snapshotSessionEvent(candidate, this.seq, "append");
      if (event.type === "session/end-seed") throw new Error("继承标记只在准备分支时分配");
      if (event.type === "compaction/prune") throw new Error("修剪标记必须在批量追加中与对应工具替换成对提交");
      if (event.type === "compaction/end" && this.#events.some((entry) => entry.type === "compaction/end" && entry.data.compactionId === event.data.compactionId)) {
        throw new Error("压缩终态标识已存在");
      }
      this.#accept(event);
      this.#notifications["session/event"].emit(event);
      // 快照沿用输入的事件类别，经过共享 Schema 校验后可以按该类别收窄。
      return event as AppendedEvent<Input>;
    } finally {
      this.#appending = false;
    }
  }

  /**
   * 在未绑定持久化提交器的纯内存会话中，同步校验并接受整个批次。
   * 支持单轨成对提交 `compaction/prune` 与对应 `tool/result` 替换；已绑定提交器的在线会话禁止调用本方法。
   * @param build - 用首序号同步构建连续候选，可引用同批中较早的记录。
   * @returns 已接受的不可变批次。
   * @throws 已绑定持久化提交器、空批次、记录或关联无效、孤立或不匹配的修剪标记、或追加重入时抛出。
   */
  appendBatch(build: (firstSeq: number) => readonly SessionAppendInput[]): readonly SessionEvent[] {
    if (this.#committer) throw new Error("已绑定写句柄的会话禁止同步追加，请使用 commit() 或 commitBatch()");
    if (this.#appending) throw new Error("会话写入已被占用");
    this.#appending = true;
    try {
      const { draft, events } = this.#prepareBatch(build);
      this.#installBatch(draft, events);
      for (const event of events) this.#notifications["session/event"].emit(event);
      return events;
    } finally {
      this.#appending = false;
    }
  }

  /**
   * 按会话级串行顺序提交一条记录：已绑定提交器时先等待底层原子落盘确认，再安装进内存并同步发布 `session/event`。
   * 底层提交失败时原样拒绝，不修改内存状态且不发布通知；未绑定提交器时直接本地校验并兑现。
   * @param candidate - 载荷的字段须符合事件类别。调用方不得传入序号，省略时间时使用当前 Unix 毫秒。
   * @returns 已提交并安装的不可变事件。
   * @throws 事件载荷或日志关联无效、压缩终态 ID 已存在、尝试单条提交修剪标记或分支标记，或底层提交失败时拒绝。
   */
  commit<const Input extends SessionAppendInput>(
    candidate: Input & ([UnexpectedAppendFields<NoInfer<Input>>] extends [never] ? unknown : never),
  ): Promise<AppendedEvent<Input>> {
    return this.#serializeCommit(async () => {
      this.#appending = true;
      let prepared: { readonly draft: Session; readonly events: readonly SessionEvent[] };
      try {
        if (candidate.type === "compaction/prune") {
          throw new Error("修剪标记必须在批量提交中与对应工具替换成对提交");
        }
        prepared = this.#prepareBatch(() => [candidate]);
      } finally {
        this.#appending = false;
      }
      const committer = this.#committer;
      if (committer) {
        await committer.commit(prepared.events);
      }
      this.#appending = true;
      try {
        this.#installBatch(prepared.draft, prepared.events);
        this.#notifications["session/event"].emit(prepared.events[0]!);
        // 快照沿用输入的事件类别，经过共享 Schema 校验后可以按该类别收窄。
        return prepared.events[0] as AppendedEvent<Input>;
      } finally {
        this.#appending = false;
      }
    });
  }

  /**
   * 按会话级串行顺序原子提交一个事件批次：在轮到本次提交时基于最新 `seq` 构建并校验整批，
   * 已绑定提交器时先等待底层原子落盘确认，再安装进内存并按序号同步发布 `session/event`。
   * @param build - 用当前首序号同步构建连续候选，可引用同批中较早的记录。
   * @param options - 可选生命周期钩子；`onPrepared` 在本地构建与全部校验通过、即将进入底层提交前同步触发。
   * @returns 已提交并安装的不可变批次。
   * @throws 空批次、记录或关联无效、孤立或不匹配的修剪标记，或底层提交失败时拒绝且不修改内存状态。
   */
  commitBatch(
    build: (firstSeq: number) => readonly SessionAppendInput[],
    options?: SessionCommitBatchOptions,
  ): Promise<readonly SessionEvent[]> {
    return this.#serializeCommit(async () => {
      this.#appending = true;
      let prepared: { readonly draft: Session; readonly events: readonly SessionEvent[] };
      try {
        prepared = this.#prepareBatch(build);
        options?.onPrepared?.();
      } finally {
        this.#appending = false;
      }
      const committer = this.#committer;
      if (committer) {
        await committer.commit(prepared.events);
      }
      this.#appending = true;
      try {
        this.#installBatch(prepared.draft, prepared.events);
        for (const event of prepared.events) this.#notifications["session/event"].emit(event);
        return prepared.events;
      } finally {
        this.#appending = false;
      }
    });
  }

  /**
   * 等待当前已排入会话串行提交队列的全部提交完成（无论成功或失败），不触发新的写入。
   * 供绑定句柄在执行存储屏障前排空已排队但尚未进入底层提交的微任务。
   * @returns 调用时刻前已入队的提交全部结束后兑现。
   */
  waitForPendingCommits(): Promise<void> {
    return this.#commitTail;
  }

  #serializeCommit<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#commitTail.then(operation);
    // 吞掉前驱拒绝，避免单次失败永久卡死后续串行提交队列。
    this.#commitTail = result.then(() => {}, () => {});
    return result;
  }

  #prepareBatch(build: (firstSeq: number) => readonly SessionAppendInput[]) {
    const draft = new Session({ sessionId: this.header.sessionId, createdAt: this.header.createdAt });
    for (const event of this.#events) draft.#events.push(event);
    draft.#toolCalls = this.#toolCalls.clone();
    draft.#surface = this.#surface.slice();
    draft.#messages = this.#messages?.slice();
    draft.#replaceGeneration = this.#replaceGeneration;
    draft.#listBlank = this.#listBlank;
    draft.#lastPromptAt = this.#lastPromptAt;
    draft.#inbox = this.#inbox.clone();
    const candidates = build(this.seq);
    if (!Array.isArray(candidates as unknown) || candidates.length === 0) throw new Error("写入批次不能为空");
    let endIds: Set<string> | undefined;
    for (const candidate of candidates) {
      const event = snapshotSessionEvent(candidate, draft.seq, "append");
      if (event.type === "session/end-seed") throw new Error("继承标记只在准备分支时分配");
      if (event.type === "compaction/end") {
        endIds ??= new Set(this.#events.flatMap((entry) => entry.type === "compaction/end" ? [entry.data.compactionId] : []));
        if (endIds.has(event.data.compactionId)) throw new Error("压缩终态标识已存在");
        endIds.add(event.data.compactionId);
      }
      draft.#accept(event);
    }
    draft.#assertPruneComplete();
    return { draft, events: Object.freeze(draft.#events.slice(this.seq)) };
  }

  #installBatch(draft: Session, events: readonly SessionEvent[]): void {
    for (const event of events) this.#events.push(event);
    this.#toolCalls = draft.#toolCalls;
    this.#surface = draft.#surface;
    this.#messages = draft.#messages;
    this.#replaceGeneration = draft.#replaceGeneration;
    this.#listBlank = draft.#listBlank;
    this.#lastPromptAt = draft.#lastPromptAt;
    this.#inbox = draft.#inbox;
  }

  #accept(event: SessionEvent): void {
    const previous = this.#events.at(-1);
    if (previous?.type === "compaction/prune" && (event.type !== "tool/result" || event.surfaceOp === "append"
      || event.surfaceOp.start !== previous.data.shadowedSeq || event.surfaceOp.end !== previous.data.shadowedSeq
      || !event.sourceEventSeqs.includes(previous.data.shadowedSeq))) throw new Error("修剪标记必须紧邻对应工具替换");
    if (event.type === "compaction/prune" && !this.#surface.some((node) => node.type === "tool/result" && node.seq === event.data.shadowedSeq)) {
      throw new Error("修剪目标不是当前工具结果");
    }
    if (event.type === "command/run") {
      if (this.#events.some((entry) => entry.type === "command/run" && entry.data.commandId === event.data.commandId)) {
        throw new Error("命令标识已存在");
      }
    } else if (event.type === "command/done") {
      const run = this.#events.find((entry) => entry.type === "command/run" && entry.data.commandId === event.data.commandId);
      if (!run || this.#events.some((entry) => entry.type === "command/done" && entry.data.commandId === event.data.commandId)) {
        throw new Error("命令运行记录缺失或已结算");
      }
      if (event.data.kind === "success" && event.data.sourceEventSeq !== undefined) {
        const source = this.#events[event.data.sourceEventSeq];
        if (!source || source.type !== "compaction/summary" || source.data.sourceCommandId !== event.data.commandId || source.seq <= run.seq || source.seq >= event.seq) {
          throw new Error("命令结果来源无效");
        }
      }
    }
    if (event.seq >= this.inheritedEventCount) this.#inbox.accept(event);
    const recordToolCall = this.#toolCalls.prepare(event);
    if ("surfaceOp" in event) this.#acceptSurface(event);
    recordToolCall?.();
    this.#events.push(event);
    const projection = projectListMetadata({ blank: this.#listBlank, lastPromptAt: this.#lastPromptAt }, event, this.inheritedEventCount);
    this.#listBlank = projection.blank;
    this.#lastPromptAt = projection.lastPromptAt;
  }

  #assertPruneComplete(): void {
    if (this.#events.at(-1)?.type === "compaction/prune") throw new Error("修剪标记缺少对应工具替换");
  }

  #acceptSurface(event: SurfaceNode): void {
    const sources = "sourceEventSeqs" in event ? event.sourceEventSeqs : undefined;
    if (sources && (new Set(sources).size !== sources.length || sources.some((seq) => seq >= event.seq))) {
      throw new Error("surface 来源无效");
    }
    if (event.surfaceOp === "append") {
      this.#surface.push(event);
      this.#messages?.push(messageOf(event));
      return;
    }
    const { start, end } = event.surfaceOp;
    const from = this.#surface.findIndex((entry) => entry.seq === start);
    const to = this.#surface.findIndex((entry) => entry.seq === end);
    if (from < 0 || to < from || !sources || this.#surface.slice(from, to + 1).some((entry) => !sources.includes(entry.seq))) {
      throw new Error("surface 替换范围或来源无效");
    }
    const selected = this.#surface.slice(from, to + 1);
    if (event.type === "tool/result") {
      const original = selected[0];
      if (selected.length !== 1 || original?.type !== "tool/result") throw new Error("工具结果替换范围无效");
      const normalize = (value: typeof event.data) => ({ ...value, message: { ...value.message,
        content: [{ ...value.message.content[0], content: [] }] } });
      if (!isDeepStrictEqual(normalize(event.data), normalize(original.data))) {
        throw new Error("工具结果替换只能改变模型内容");
      }
    } else if (!isCompleteSurfaceToolRange(indexSurfaceToolGroups(this.#surface), from, to + 1)) {
      throw new Error("surface 替换拆散工具配对");
    }
    this.#surface.splice(from, to - from + 1, event);
    this.#messages = undefined;
    this.#replaceGeneration++;
  }

  /** 已接受的 surface 替换次数，重放时按日志恢复。 */
  get replaceGeneration(): number { return this.#replaceGeneration; }

  /**
   * 获取当前 surface 的独立数组快照，节点沿用不可变日志事件引用。
   * @returns 按 surface 顺序排列的节点，不随之后的追加或替换改变。
   */
  deriveSurfaceNodes(): readonly SurfaceNode[] {
    return this.#surface.slice();
  }

  /**
   * 按当前 surface 顺序返回模型消息的独立数组。
   * @returns 数组由调用方拥有；其中消息节点与不可变日志共享。
   */
  deriveMessages(): SessionMessage[] {
    this.#messages ??= this.#surface.map(messageOf);
    return this.#messages.slice();
  }

  /**
   * 从当前已接受前缀取得独立的范围快照。
   * @param start - 包含的起始位置，默认从零开始。
   * @param end - 排除的结束位置，默认读取到当前末尾。
   * @returns 所选事件及完整前缀的末尾游标，空日志游标为 -1。
   * @throws 位置不是安全整数，或范围不在当前前缀内时抛出 RangeError。
   */
  snapshot(start = 0, end = this.seq): SessionSnapshot {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || end > this.seq) {
      throw new RangeError("会话事件范围未被当前日志覆盖");
    }
    return { cursor: this.seq - 1, events: this.#events.slice(start, end) };
  }

  /**
   * 订阅此 Session 之后接受的事件，按本次派发开始时的注册顺序同步调用。
   * 监听失败单独报告，其余监听器继续接收。异步返回不会延迟追加完成。
   * @param type - 通知类别。
   * @param listener - 同步接收已接受事件的监听器。
   * @returns 解除本次订阅的函数。
   */
  on(type: "session/event", listener: (event: SessionEvent) => void): () => void {
    return this.#notifications[type].on(listener);
  }

  /**
   * 绑定此 Session 的持久化提交器；绑定后同步 `append()` / `appendBatch()` 将被拒绝，
   * 必须通过 `commit()` / `commitBatch()` 先确认落盘再安装进内存。
   * @param committer - 负责将事件批次原子落盘的底层提交器。
   * @returns 解除本次绑定的函数。
   * @throws 已有绑定时抛出。
   */
  bindCommitter(committer: SessionCommitter): () => void {
    if (this.#committer) throw new Error("会话已绑定持久化提交器");
    this.#committer = committer;
    return () => {
      if (this.#committer === committer) this.#committer = undefined;
    };
  }
}

/** 管理已发布的内存 Session。准备阶段由调用方持有实例并完成初始装配。 */
export class SessionStore {
  readonly #prepared = new WeakSet<Session>();
  readonly #sessions = new Map<string, Session>();
  readonly #notifications: { "session/created": Notifications<Session> };

  /**
   * 创建空的内存索引。
   * @param reportError - Session 与发布监听器共用的错误报告入口，默认输出诊断。
   */
  constructor(private readonly reportError = reportListenerError) {
    this.#notifications = { "session/created": new Notifications<Session>(reportError) };
  }

  /**
   * 准备只对当前调用方可见的 Session。
   * @param header - Session 的元数据。
   * @param seed - 待安装的分支或恢复前缀，省略时准备空会话。
   * @returns 可完成装配后交回本 Store 发布的实例。
   * @throws 元数据、事件或继承边界无效时抛出。
   */
  prepare(header: SessionHeader, seed?: SessionSeed): Session {
    const session = new Session(header, { seed, reportError: this.reportError });
    this.#prepared.add(session);
    return session;
  }

  /**
   * 注册准备好的 Session，再向监听器发布；监听器可立即读取初始快照。
   * @param session - 此 Store 准备的实例。
   * @throws 实例不属于此次准备流程，或同 ID 已发布时抛出。
   */
  publish(session: Session): void {
    const { sessionId } = session.header;
    if (this.#sessions.has(sessionId)) throw new Error("会话 ID 已发布");
    if (!this.#prepared.delete(session)) throw new Error("会话未经此 Store 准备");
    this.#sessions.set(sessionId, session);
    this.#notifications["session/created"].emit(session);
  }

  /**
   * 释放已退出生命周期的发布实例，原有订阅继续接收之后的发布。
   * @param session - 实际退出的实例；同 ID 的其他实例不受影响。
   */
  release(session: Session): void {
    const { sessionId } = session.header;
    if (this.#sessions.get(sessionId) === session) this.#sessions.delete(sessionId);
  }

  /**
   * 查询已发布的会话。
   * @param sessionId - 会话标识。
   * @returns 对应的内存实例，未发布时返回 undefined。
   */
  get(sessionId: string): Session | undefined {
    return this.#sessions.get(sessionId);
  }

  /**
   * 订阅后续发布的会话；派发期间已存在的监听器依注册顺序收到通知。
   * @param type - 通知类别。
   * @param listener - 接收可立即查询的已发布会话。
   * @returns 解除本次订阅的函数。
   */
  on(type: "session/created", listener: (session: Session) => void): () => void {
    return this.#notifications[type].on(listener);
  }
}
