import { sessionPositionSchema, snapshotSessionEvent, type SessionEvent } from "./events.ts";
import { ManagedSessionHandle } from "./handle-binding.ts";
import {
  OwnershipConflictError,
  SessionPersistence,
  type SessionAccess,
  type SessionHandle,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceSnapshot,
} from "./persistence.ts";
import { SessionProjectionStore, type SessionProjectionRecord } from "./projection.ts";
import type { SessionHeader } from "./session.ts";
import { isValidSessionId } from "./session-id.ts";
import { freezeSubagentHeader, isSubagentSessionHeader } from "./subagent-header.ts";

interface MemorySessionRecord {
  readonly header: SessionHeader;
  readonly inheritedEventCount: number;
  readonly events: SessionEvent[];
  commitEpoch: number;
}

function assertValidSessionId(sessionId: string): void {
  if (!isValidSessionId(sessionId)) {
    throw new RangeError(`无效的会话标识: ${JSON.stringify(sessionId)}`);
  }
}

function normalizeHeader(header: SessionHeader): SessionHeader {
  assertValidSessionId(header.sessionId);
  sessionPositionSchema.parse(header.createdAt);
  if (isSubagentSessionHeader(header)) {
    return freezeSubagentHeader(header);
  }
  if (header.isSeeded === true) {
    assertValidSessionId(header.parentSession);
    return Object.freeze({
      sessionId: header.sessionId,
      createdAt: header.createdAt,
      isSeeded: true,
      parentSession: header.parentSession,
    });
  }
  return Object.freeze(
    header.isSeeded === false
      ? { sessionId: header.sessionId, createdAt: header.createdAt, isSeeded: false as const }
      : { sessionId: header.sessionId, createdAt: header.createdAt },
  );
}

function assertRangeArgs(offset: number, length: number | undefined, committedLength: number): number {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError(`无效的读取偏移量: ${offset}`);
  }
  if (length !== undefined && (!Number.isSafeInteger(length) || length < 0)) {
    throw new RangeError(`无效的读取长度: ${length}`);
  }
  const end = length === undefined ? committedLength : offset + length;
  if (offset > committedLength || end > committedLength) {
    throw new RangeError(`读取范围 [${offset}, ${end}) 超出已提交前缀长度 ${committedLength}`);
  }
  return end;
}

class MemorySessionHandle extends ManagedSessionHandle {
  readonly #persistence: MemorySessionPersistence;
  #materialized: boolean;

  constructor(
    persistence: MemorySessionPersistence,
    header: SessionHeader,
    access: SessionAccess,
    inheritedEventCount: number,
    materialized: boolean,
  ) {
    super(header, access, inheritedEventCount);
    this.#persistence = persistence;
    this.#materialized = materialized;
  }

  get isActiveBound(): boolean {
    return this.isBound;
  }

  get isMaterialized(): boolean {
    return this.#materialized;
  }

  markMaterialized(): void {
    this.#materialized = true;
  }

  protected async readCommitted(offset = 0, length?: number): Promise<readonly SessionEvent[]> {
    return this.#persistence._readCommitted(this, offset, length);
  }

  protected async appendCommitted(events: readonly SessionEvent[]): Promise<void> {
    this.#persistence._appendCommitted(this, events);
  }

  protected async flushCommitted(): Promise<void> {
    this.#persistence._flushCommitted(this);
  }

  protected async closeUnderlying(): Promise<void> {
    this.#persistence._releaseHandle(this);
  }
}

/** 零外部依赖的内存会话持久化实现，用于契约测试、单元测试与导入导出验证。 */
export class MemorySessionPersistence extends SessionPersistence {
  readonly #sessions = new Map<string, MemorySessionRecord>();
  readonly #writers = new Set<string>();
  readonly #handles = new Set<MemorySessionHandle>();
  #epoch = 0;

  async create(
    header: SessionHeader,
    options?: SessionPersistenceCreateOptions,
  ): Promise<SessionHandle> {
    if (options?.signal?.aborted) {
      throw options.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }

    const normalized = normalizeHeader(header);
    const inheritedEventCount = options?.inheritedEventCount ?? 0;
    if (!Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0) {
      throw new RangeError(`无效的继承事件数: ${inheritedEventCount}`);
    }
    if (normalized.isSeeded !== true && inheritedEventCount !== 0) {
      throw new RangeError("非分支会话的继承事件数必须为 0");
    }

    if (this.#writers.has(normalized.sessionId)) {
      throw new OwnershipConflictError("session", normalized.sessionId);
    }
    if (this.#sessions.has(normalized.sessionId)) {
      throw new Error(`会话已存在: ${normalized.sessionId}`);
    }

    this.#writers.add(normalized.sessionId);
    const handle = new MemorySessionHandle(
      this,
      normalized,
      "write",
      inheritedEventCount,
      false,
    );
    this.#handles.add(handle);
    return handle;
  }

  async open(sessionId: string, access: SessionAccess): Promise<SessionHandle | undefined> {
    assertValidSessionId(sessionId);
    const record = this.#sessions.get(sessionId);
    if (!record) return undefined;

    if (access === "write") {
      if (this.#writers.has(sessionId)) {
        throw new OwnershipConflictError("session", sessionId);
      }
      this.#writers.add(sessionId);
    }

    const handle = new MemorySessionHandle(
      this,
      record.header,
      access,
      record.inheritedEventCount,
      true,
    );
    this.#handles.add(handle);
    return handle;
  }

  async stat(sessionId: string): Promise<SessionPersistenceSnapshot | undefined> {
    assertValidSessionId(sessionId);
    const record = this.#sessions.get(sessionId);
    if (!record) return undefined;
    return this.#snapshotOf(record);
  }

  async list(): Promise<readonly SessionPersistenceSnapshot[]> {
    return Array.from(this.#sessions.values(), (record) => this.#snapshotOf(record));
  }

  async listChildren(parentSessionId: string): Promise<readonly SessionPersistenceSnapshot[]> {
    assertValidSessionId(parentSessionId);
    const children: MemorySessionRecord[] = [];
    for (const record of this.#sessions.values()) {
      if (isSubagentSessionHeader(record.header) && record.header.parentSessionId === parentSessionId) {
        children.push(record);
      }
    }
    children.sort((a, b) =>
      a.header.createdAt - b.header.createdAt
      || (a.header.sessionId < b.header.sessionId ? -1 : a.header.sessionId > b.header.sessionId ? 1 : 0));
    return children.map((record) => this.#snapshotOf(record));
  }

  async flush(): Promise<void> {
    const activeBoundHandles = [...this.#handles].filter((handle) => handle.isActiveBound);
    const failures: Array<Error & { readonly sessionId: string }> = [];
    for (const handle of activeBoundHandles) {
      try {
        await handle.flush();
      } catch (error) {
        failures.push(Object.assign(new Error(`会话 ${handle.id} 排空失败`, { cause: error }), { sessionId: handle.id }));
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `持久化排空失败 (${failures.length})`);
    }
  }

  async close(): Promise<void> {
    const handles = [...this.#handles];
    const failures: Array<Error & { readonly sessionId: string }> = [];
    for (const handle of handles) {
      try {
        await handle.close();
      } catch (error) {
        failures.push(Object.assign(new Error(`会话 ${handle.id} 关闭失败`, { cause: error }), { sessionId: handle.id }));
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `关闭持久化句柄失败 (${failures.length})`);
    }
  }

  #snapshotOf(record: MemorySessionRecord): SessionPersistenceSnapshot {
    return Object.freeze({
      header: record.header,
      inheritedEventCount: record.inheritedEventCount,
      eventCount: record.events.length,
      revision: `${record.commitEpoch}:${record.events.length}`,
    });
  }

  /** @internal */
  _readCommitted(handle: MemorySessionHandle, offset: number, length?: number): readonly SessionEvent[] {
    const events = handle.isMaterialized ? (this.#sessions.get(handle.id)?.events ?? []) : [];
    const end = assertRangeArgs(offset, length, events.length);
    return events.slice(offset, end);
  }

  /** @internal */
  _appendCommitted(handle: MemorySessionHandle, events: readonly SessionEvent[]): void {
    if (handle.access !== "write") {
      throw new Error("只读会话句柄不能写入");
    }
    if (!Array.isArray(events) || events.length === 0) {
      throw new Error("事件批次不能为空");
    }

    const existing = handle.isMaterialized ? this.#sessions.get(handle.id) : undefined;
    const baseSeq = existing ? existing.events.length : 0;

    // 先整批校验并冻结快照，任何异常都不产生部分写入
    const validated: SessionEvent[] = [];
    for (let i = 0; i < events.length; i++) {
      validated.push(snapshotSessionEvent(events[i], baseSeq + i, "replay"));
    }

    if (!existing) {
      if (handle.header.isSeeded === true) {
        const marker = validated[handle.inheritedEventCount];
        if (!marker || marker.type !== "session/end-seed") {
          throw new RangeError("分支会话首批事件缺少匹配的 session/end-seed 标记");
        }
      }
      const nextEpoch = ++this.#epoch;
      this.#sessions.set(handle.id, {
        header: handle.header,
        inheritedEventCount: handle.inheritedEventCount,
        events: validated,
        commitEpoch: nextEpoch,
      });
      handle.markMaterialized();
      return;
    }

    existing.events.push(...validated);
    existing.commitEpoch = ++this.#epoch;
  }

  /** @internal */
  _flushCommitted(handle: MemorySessionHandle): void {
    if (handle.access !== "write") {
      throw new Error("只读会话句柄不能刷新");
    }
    if (handle.isMaterialized) return;

    if (handle.header.isSeeded === true) {
      throw new Error("分支会话须通过首个非空批次提交，不能空刷新");
    }
    const nextEpoch = ++this.#epoch;
    this.#sessions.set(handle.id, {
      header: handle.header,
      inheritedEventCount: handle.inheritedEventCount,
      events: [],
      commitEpoch: nextEpoch,
    });
    handle.markMaterialized();
  }

  /** @internal */
  _releaseHandle(handle: MemorySessionHandle): void {
    this.#handles.delete(handle);
    if (handle.access === "write") {
      this.#writers.delete(handle.id);
    }
  }
}

function freezeProjectionRecord(record: SessionProjectionRecord): SessionProjectionRecord {
  assertValidSessionId(record.sessionId);
  return Object.freeze({
    sessionId: record.sessionId,
    eventCount: record.eventCount,
    inheritedEventCount: record.inheritedEventCount,
    metadata: Object.freeze({
      blank: record.metadata.blank,
      lastPromptAt: record.metadata.lastPromptAt,
    }),
  });
}

/** 零外部依赖的内存目录投影存储实现。 */
export class MemorySessionProjectionStore extends SessionProjectionStore {
  readonly #records = new Map<string, SessionProjectionRecord>();

  async get(sessionId: string): Promise<SessionProjectionRecord | undefined> {
    return this.#records.get(sessionId);
  }

  async list(): Promise<ReadonlyMap<string, SessionProjectionRecord>> {
    return new Map(this.#records);
  }

  async put(record: SessionProjectionRecord): Promise<void> {
    const frozen = freezeProjectionRecord(record);
    this.#records.set(frozen.sessionId, frozen);
  }
}
