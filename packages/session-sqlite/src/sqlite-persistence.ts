import {
  freezeSubagentHeader,
  isSubagentSessionHeader,
  isValidSessionId,
  ManagedSessionHandle,
  OwnershipConflictError,
  SessionPersistence,
  sessionPositionSchema,
  snapshotSessionEvent,
  type SessionAccess,
  type SessionEvent,
  type SessionHandle,
  type SessionHeader,
  type SessionPersistenceCreateOptions,
  type SessionPersistenceSnapshot,
} from "@mharness/session/server";
import type { SqliteSessionDatabase } from "./database.ts";

interface SessionRow {
  readonly header_json: string;
  readonly inherited_count: number;
  readonly event_count: number;
  readonly commit_epoch: number;
}

interface EventRow {
  readonly seq: number;
  readonly event_json: string;
}

function assertValidSessionId(sessionId: string): void {
  if (!isValidSessionId(sessionId)) {
    throw new RangeError(`无效的会话标识: ${JSON.stringify(sessionId)}`);
  }
}

function normalizeHeader(header: SessionHeader, validateParentId = true): SessionHeader {
  assertValidSessionId(header.sessionId);
  sessionPositionSchema.parse(header.createdAt);
  if (isSubagentSessionHeader(header)) {
    return freezeSubagentHeader(header);
  }
  if (header.isSeeded === true) {
    if (validateParentId) {
      assertValidSessionId(header.parentSession);
    } else if (typeof header.parentSession !== "string" || header.parentSession.length === 0) {
      throw new RangeError(`无效的父会话标识: ${JSON.stringify(header.parentSession)}`);
    }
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

function parseStoredHeader(headerJson: string, expectedSessionId?: string): SessionHeader {
  const parsed: unknown = JSON.parse(headerJson);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("损坏的会话头 JSON");
  }
  const normalized = normalizeHeader(parsed as SessionHeader, false);
  if (expectedSessionId !== undefined && normalized.sessionId !== expectedSessionId) {
    throw new Error(`会话头标识不匹配: 期望 ${expectedSessionId}，实际 ${normalized.sessionId}`);
  }
  return normalized;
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

function yieldImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function snapshotFromRow(row: SessionRow, expectedSessionId?: string): SessionPersistenceSnapshot {
  const header = parseStoredHeader(row.header_json, expectedSessionId);
  return Object.freeze({
    header,
    inheritedEventCount: row.inherited_count,
    eventCount: row.event_count,
    revision: `${row.commit_epoch}:${row.event_count}`,
  });
}

class SqliteSessionHandle extends ManagedSessionHandle {
  readonly #persistence: SqliteSessionPersistence;
  #materialized: boolean;

  constructor(
    persistence: SqliteSessionPersistence,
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

  protected override readCommitted(offset = 0, length?: number): Promise<readonly SessionEvent[]> {
    return this.#persistence._readCommitted(this, offset, length);
  }

  protected override async appendCommitted(events: readonly SessionEvent[]): Promise<void> {
    this.#persistence._appendCommitted(this, events);
  }

  protected override async flushCommitted(): Promise<void> {
    this.#persistence._flushCommitted(this);
  }

  protected override async closeUnderlying(): Promise<void> {
    this.#persistence._releaseHandle(this);
  }
}

/**
 * 基于 SQLite WAL 的权威会话持久化实现（管理 `mh_sessions` 与 `mh_events`）。
 * 依托数据库级单实例锁与进程内 `#writers` 实现会话单写入所有权，并通过独立只读连接分批冷读。
 */
export class SqliteSessionPersistence extends SessionPersistence {
  readonly #database: SqliteSessionDatabase;
  readonly #writers = new Set<string>();
  readonly #handles = new Set<SqliteSessionHandle>();

  constructor(database: SqliteSessionDatabase) {
    super();
    this.#database = database;
  }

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

    // 必须在查询 reader 或修改 #writers 之前校验写连接可用性
    this.#database.assertWritable();

    if (this.#writers.has(normalized.sessionId)) {
      throw new OwnershipConflictError("session", normalized.sessionId);
    }

    const existing = this.#database.reader
      .prepare("SELECT 1 FROM mh_sessions WHERE session_id = ?")
      .get(normalized.sessionId);
    if (existing) {
      throw new Error(`会话已存在: ${normalized.sessionId}`);
    }

    this.#writers.add(normalized.sessionId);
    const handle = new SqliteSessionHandle(this, normalized, "write", inheritedEventCount, false);
    this.#handles.add(handle);
    return handle;
  }

  async open(sessionId: string, access: SessionAccess): Promise<SessionHandle | undefined> {
    assertValidSessionId(sessionId);

    if (access === "write") {
      // 必须在查询 reader 或修改 #writers 之前校验写连接可用性
      this.#database.assertWritable();
    }

    const row = this.#database.reader
      .prepare("SELECT header_json, inherited_count, event_count, commit_epoch FROM mh_sessions WHERE session_id = ?")
      .get(sessionId) as SessionRow | undefined;
    if (!row) {
      return undefined;
    }

    const header = parseStoredHeader(row.header_json, sessionId);

    if (access === "write") {
      if (this.#writers.has(sessionId)) {
        throw new OwnershipConflictError("session", sessionId);
      }
      this.#writers.add(sessionId);
    }

    const handle = new SqliteSessionHandle(this, header, access, row.inherited_count, true);
    this.#handles.add(handle);
    return handle;
  }

  async stat(sessionId: string): Promise<SessionPersistenceSnapshot | undefined> {
    assertValidSessionId(sessionId);
    const row = this.#database.reader
      .prepare("SELECT header_json, inherited_count, event_count, commit_epoch FROM mh_sessions WHERE session_id = ?")
      .get(sessionId) as SessionRow | undefined;
    if (!row) {
      return undefined;
    }
    return snapshotFromRow(row, sessionId);
  }

  async list(): Promise<readonly SessionPersistenceSnapshot[]> {
    const rows = this.#database.reader
      .prepare("SELECT session_id, header_json, inherited_count, event_count, commit_epoch FROM mh_sessions ORDER BY session_id ASC")
      .all() as unknown as Array<SessionRow & { readonly session_id: string }>;
    return rows.map((row) => snapshotFromRow(row, row.session_id));
  }

  /**
   * 按 `parent_session_id` 联合索引查询指定父会话的直接已提交子会话快照。
   * @param parentSessionId - 直接父会话标识。
   * @returns 按 `(createdAt ASC, sessionId ASC)` 排序的子会话快照列表。
   */
  async listChildren(parentSessionId: string): Promise<readonly SessionPersistenceSnapshot[]> {
    assertValidSessionId(parentSessionId);
    const rows = this.#database.reader
      .prepare(
        "SELECT session_id, header_json, inherited_count, event_count, commit_epoch FROM mh_sessions WHERE parent_session_id = ? ORDER BY created_at ASC, session_id ASC",
      )
      .all(parentSessionId) as unknown as Array<SessionRow & { readonly session_id: string }>;
    const results: SessionPersistenceSnapshot[] = [];
    for (const row of rows) {
      const snapshot = snapshotFromRow(row, row.session_id);
      if (isSubagentSessionHeader(snapshot.header) && snapshot.header.parentSessionId === parentSessionId) {
        results.push(snapshot);
      }
    }
    return results;
  }

  async flush(): Promise<void> {
    const activeBoundHandles = [...this.#handles].filter((handle) => handle.isActiveBound);
    const failures: Array<Error & { readonly sessionId: string }> = [];
    for (const handle of activeBoundHandles) {
      try {
        await handle.flush();
      } catch (error) {
        failures.push(
          Object.assign(new Error(`会话 ${handle.id} 排空失败`, { cause: error }), {
            sessionId: handle.id,
          }),
        );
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
        failures.push(
          Object.assign(new Error(`会话 ${handle.id} 关闭失败`, { cause: error }), {
            sessionId: handle.id,
          }),
        );
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `关闭持久化句柄失败 (${failures.length})`);
    }
  }

  /** @internal */
  async _readCommitted(
    handle: SqliteSessionHandle,
    offset: number,
    length?: number,
  ): Promise<readonly SessionEvent[]> {
    if (!handle.isMaterialized) {
      assertRangeArgs(offset, length, 0);
      return [];
    }

    const countRow = this.#database.reader
      .prepare("SELECT event_count FROM mh_sessions WHERE session_id = ?")
      .get(handle.id) as { event_count: number } | undefined;
    const committedCount = countRow ? countRow.event_count : 0;
    const end = assertRangeArgs(offset, length, committedCount);
    if (offset === end) {
      return [];
    }

    const batchSize = this.#database.readBatchSize;
    const selectChunk = this.#database.reader.prepare(
      "SELECT seq, event_json FROM mh_events WHERE session_id = ? AND seq >= ? AND seq < ? ORDER BY seq ASC",
    );

    const events: SessionEvent[] = [];
    for (let cursor = offset; cursor < end; cursor += batchSize) {
      if (cursor > offset) {
        await yieldImmediate();
        // 让出事件循环后重新校验数据库是否仍处于打开状态
        void this.#database.reader;
      }
      const chunkEnd = Math.min(cursor + batchSize, end);
      const expectedCount = chunkEnd - cursor;
      const rows = selectChunk.all(handle.id, cursor, chunkEnd) as unknown as EventRow[];
      if (rows.length !== expectedCount) {
        throw new Error(
          `会话 ${handle.id} 事件序列缺失: 期望 [${cursor}, ${chunkEnd}) 共 ${expectedCount} 条，实际 ${rows.length} 条`,
        );
      }
      for (let i = 0; i < rows.length; i++) {
        const expectedSeq = cursor + i;
        const row = rows[i]!;
        if (row.seq !== expectedSeq) {
          throw new Error(`会话 ${handle.id} 事件序列号不连续: 期望 ${expectedSeq}，实际 ${row.seq}`);
        }
        events.push(snapshotSessionEvent(JSON.parse(row.event_json), expectedSeq, "replay"));
      }
    }

    return events;
  }

  /** @internal */
  _appendCommitted(handle: SqliteSessionHandle, events: readonly SessionEvent[]): void {
    if (handle.access !== "write") {
      throw new Error("只读会话句柄不能写入");
    }
    if (!Array.isArray(events) || events.length === 0) {
      throw new Error("事件批次不能为空");
    }

    const isFirstCommit = !handle.isMaterialized;
    this.#database.runWriteTransaction((db) => {
      if (isFirstCommit) {
        const validated: SessionEvent[] = [];
        for (let i = 0; i < events.length; i++) {
          validated.push(snapshotSessionEvent(events[i], i, "replay"));
        }
        if (handle.header.isSeeded === true) {
          const marker = validated[handle.inheritedEventCount];
          if (!marker || marker.type !== "session/end-seed") {
            throw new RangeError("分支会话首批事件缺少匹配的 session/end-seed 标记");
          }
        }

        db.prepare(
          "INSERT INTO mh_sessions (session_id, header_json, parent_session_id, created_at, inherited_count, event_count, commit_epoch) VALUES (?, ?, ?, ?, ?, ?, 1)",
        ).run(
          handle.id,
          JSON.stringify(handle.header),
          isSubagentSessionHeader(handle.header) ? handle.header.parentSessionId : null,
          handle.header.createdAt,
          handle.inheritedEventCount,
          validated.length,
        );

        const insertEvent = db.prepare(
          "INSERT INTO mh_events (session_id, seq, event_json) VALUES (?, ?, ?)",
        );
        for (const event of validated) {
          insertEvent.run(handle.id, event.seq, JSON.stringify(event));
        }
        return;
      }

      const row = db
        .prepare("SELECT event_count FROM mh_sessions WHERE session_id = ?")
        .get(handle.id) as { event_count: number } | undefined;
      if (!row) {
        throw new Error(`会话记录不存在: ${handle.id}`);
      }

      const baseSeq = row.event_count;
      const validated: SessionEvent[] = [];
      for (let i = 0; i < events.length; i++) {
        validated.push(snapshotSessionEvent(events[i], baseSeq + i, "replay"));
      }

      const insertEvent = db.prepare(
        "INSERT INTO mh_events (session_id, seq, event_json) VALUES (?, ?, ?)",
      );
      for (const event of validated) {
        insertEvent.run(handle.id, event.seq, JSON.stringify(event));
      }

      db.prepare(
        "UPDATE mh_sessions SET event_count = ?, commit_epoch = commit_epoch + 1 WHERE session_id = ?",
      ).run(baseSeq + validated.length, handle.id);
    });

    if (isFirstCommit) {
      handle.markMaterialized();
    }
  }

  /** @internal */
  _flushCommitted(handle: SqliteSessionHandle): void {
    if (handle.access !== "write") {
      throw new Error("只读会话句柄不能刷新");
    }
    this.#database.assertWritable();

    if (handle.isMaterialized) {
      return;
    }

    if (handle.header.isSeeded === true) {
      throw new Error("分支会话须通过首个非空批次提交，不能空刷新");
    }

    this.#database.runWriteTransaction((db) => {
      db.prepare(
        "INSERT INTO mh_sessions (session_id, header_json, parent_session_id, created_at, inherited_count, event_count, commit_epoch) VALUES (?, ?, ?, ?, 0, 0, 1)",
      ).run(
        handle.id,
        JSON.stringify(handle.header),
        isSubagentSessionHeader(handle.header) ? handle.header.parentSessionId : null,
        handle.header.createdAt,
      );
    });

    handle.markMaterialized();
  }

  /** @internal */
  _releaseHandle(handle: SqliteSessionHandle): void {
    this.#handles.delete(handle);
    if (handle.access === "write") {
      this.#writers.delete(handle.id);
    }
  }
}
