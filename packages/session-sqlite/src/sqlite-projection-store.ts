import {
  isValidSessionId,
  SessionProjectionStore,
  type SessionProjectionRecord,
} from "@mharness/session/server";
import type { SqliteSessionDatabase } from "./database.ts";

interface ProjectionRow {
  readonly session_id: string;
  readonly event_count: number;
  readonly inherited_count: number;
  readonly blank: number;
  readonly last_prompt_at: number | null;
}

function rowToRecord(row: ProjectionRow): SessionProjectionRecord {
  return Object.freeze({
    sessionId: row.session_id,
    eventCount: row.event_count,
    inheritedEventCount: row.inherited_count,
    metadata: Object.freeze({
      blank: row.blank !== 0,
      lastPromptAt: row.last_prompt_at,
    }),
  });
}

function validateProjectionRecord(record: SessionProjectionRecord): void {
  if (!isValidSessionId(record.sessionId)) {
    throw new RangeError(`无效的会话标识: ${JSON.stringify(record.sessionId)}`);
  }
  if (!Number.isSafeInteger(record.eventCount) || record.eventCount < 0) {
    throw new RangeError(`无效的 eventCount: ${record.eventCount}`);
  }
  if (!Number.isSafeInteger(record.inheritedEventCount) || record.inheritedEventCount < 0) {
    throw new RangeError(`无效的 inheritedEventCount: ${record.inheritedEventCount}`);
  }
  if (typeof record.metadata.blank !== "boolean") {
    throw new TypeError("metadata.blank 必须为布尔值");
  }
  if (
    record.metadata.lastPromptAt !== null
    && (!Number.isSafeInteger(record.metadata.lastPromptAt) || record.metadata.lastPromptAt < 0)
  ) {
    throw new RangeError(`无效的 metadata.lastPromptAt: ${record.metadata.lastPromptAt}`);
  }
}

/**
 * 基于 SQLite `mh_session_projections` 表的会话目录投影存储实现。
 * 读路径使用独立只读连接，写路径通过 `SqliteSessionDatabase.runWriteTransaction` 执行原子 upsert。
 */
export class SqliteSessionProjectionStore extends SessionProjectionStore {
  readonly #database: SqliteSessionDatabase;

  constructor(database: SqliteSessionDatabase) {
    super();
    this.#database = database;
  }

  async get(sessionId: string): Promise<SessionProjectionRecord | undefined> {
    const row = this.#database.reader
      .prepare(
        "SELECT session_id, event_count, inherited_count, blank, last_prompt_at FROM mh_session_projections WHERE session_id = ?",
      )
      .get(sessionId) as ProjectionRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  async list(): Promise<ReadonlyMap<string, SessionProjectionRecord>> {
    const rows = this.#database.reader
      .prepare(
        "SELECT session_id, event_count, inherited_count, blank, last_prompt_at FROM mh_session_projections ORDER BY session_id ASC",
      )
      .all() as unknown as ProjectionRow[];
    const map = new Map<string, SessionProjectionRecord>();
    for (const row of rows) {
      map.set(row.session_id, rowToRecord(row));
    }
    return map;
  }

  async put(record: SessionProjectionRecord): Promise<void> {
    validateProjectionRecord(record);
    this.#database.runWriteTransaction((db) => {
      db.prepare(`
        INSERT INTO mh_session_projections (session_id, event_count, inherited_count, blank, last_prompt_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          event_count = excluded.event_count,
          inherited_count = excluded.inherited_count,
          blank = excluded.blank,
          last_prompt_at = excluded.last_prompt_at
      `).run(
        record.sessionId,
        record.eventCount,
        record.inheritedEventCount,
        record.metadata.blank ? 1 : 0,
        record.metadata.lastPromptAt,
      );
    });
  }
}
