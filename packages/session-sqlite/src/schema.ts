import type { DatabaseSync } from "node:sqlite";

/** `@mharness/session-sqlite` WAL 干净架构版本号。 */
export const SESSION_SQLITE_SCHEMA_VERSION = 4;

/** 检测到旧版或结构不匹配的数据库架构时抛出，保证不修改原库。 */
export class IncompatibleSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompatibleSchemaError";
  }
}

interface ExpectedColumn {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly pk: number;
}

const EXPECTED_TABLES: Readonly<Record<string, readonly ExpectedColumn[]>> = {
  mh_sessions: [
    { name: "session_id", type: "TEXT", notnull: 1, pk: 1 },
    { name: "header_json", type: "TEXT", notnull: 1, pk: 0 },
    { name: "parent_session_id", type: "TEXT", notnull: 0, pk: 0 },
    { name: "created_at", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "inherited_count", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "event_count", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "commit_epoch", type: "INTEGER", notnull: 1, pk: 0 },
  ],
  mh_events: [
    { name: "session_id", type: "TEXT", notnull: 1, pk: 1 },
    { name: "seq", type: "INTEGER", notnull: 1, pk: 2 },
    { name: "event_json", type: "TEXT", notnull: 1, pk: 0 },
  ],
  mh_session_projections: [
    { name: "session_id", type: "TEXT", notnull: 1, pk: 1 },
    { name: "event_count", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "inherited_count", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "blank", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "last_prompt_at", type: "INTEGER", notnull: 0, pk: 0 },
  ],
};

const EXPECTED_TABLE_NAMES = Object.keys(EXPECTED_TABLES).sort();

/**
 * 仅使用只读查询检查数据库架构状态：
 * - `"new"`: 全新空库（`user_version === 0` 且无任何用户表）
 * - `"v4"`: 已验证为干净 v4 `STRICT` 架构
 * 其余情况立即抛出 `IncompatibleSchemaError`，绝不修改数据库文件。
 */
export function verifyOrClassifySchema(db: Pick<DatabaseSync, "prepare">): "new" | "v4" {
  const versionRow = db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined;
  const userVersion = typeof versionRow?.user_version === "number" ? versionRow.user_version : -1;

  const tableRows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
    .all() as Array<{ name: string }>;
  const tableNames = tableRows.map((row) => row.name);

  if (userVersion === 0) {
    if (tableNames.length === 0) {
      return "new";
    }
    throw new IncompatibleSchemaError(
      `不兼容的数据库架构: user_version=0 但已存在用户表 (${tableNames.join(", ")})`,
    );
  }

  if (userVersion !== SESSION_SQLITE_SCHEMA_VERSION) {
    throw new IncompatibleSchemaError(
      `不兼容的数据库架构版本: 期望 ${SESSION_SQLITE_SCHEMA_VERSION}，实际 ${userVersion}`,
    );
  }

  if (
    tableNames.length !== EXPECTED_TABLE_NAMES.length
    || tableNames.some((name, index) => name !== EXPECTED_TABLE_NAMES[index])
  ) {
    throw new IncompatibleSchemaError(
      `不兼容的 v4 数据库表集合: 期望 [${EXPECTED_TABLE_NAMES.join(", ")}]，实际 [${tableNames.join(", ")}]`,
    );
  }

  const tableListRows = db.prepare("PRAGMA table_list").all() as Array<{
    name: string;
    strict: number;
  }>;
  const strictByName = new Map(tableListRows.map((row) => [row.name, row.strict]));

  for (const tableName of EXPECTED_TABLE_NAMES) {
    if (strictByName.get(tableName) !== 1) {
      throw new IncompatibleSchemaError(`不兼容的 v4 表 ${tableName}: 必须为 STRICT 表`);
    }
    const expectedCols = EXPECTED_TABLES[tableName]!;
    const actualCols = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }>;
    if (actualCols.length !== expectedCols.length) {
      throw new IncompatibleSchemaError(
        `不兼容的 v4 表 ${tableName}: 列数量不匹配（期望 ${expectedCols.length}，实际 ${actualCols.length}）`,
      );
    }
    for (let i = 0; i < expectedCols.length; i++) {
      const exp = expectedCols[i]!;
      const act = actualCols[i]!;
      if (
        act.name !== exp.name
        || act.type.toUpperCase() !== exp.type
        || act.notnull !== exp.notnull
        || act.pk !== exp.pk
      ) {
        throw new IncompatibleSchemaError(
          `不兼容的 v4 表 ${tableName}: 列 ${exp.name} 定义不匹配`,
        );
      }
    }
  }

  return "v4";
}

/** 验证只读打开的目标数据库已初始化为干净 v4 架构。 */
export function verifyReadOnlySchema(db: Pick<DatabaseSync, "prepare">): void {
  const classification = verifyOrClassifySchema(db);
  if (classification !== "v4") {
    throw new IncompatibleSchemaError("只读打开的目标数据库尚未初始化为 v4 架构");
  }
}

/** 在全新空库上原子创建 v4 `STRICT` 表结构与子会话联合索引，并写入 `PRAGMA user_version = 4`。 */
export function initializeSchema(db: Pick<DatabaseSync, "exec" | "isTransaction">): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE mh_sessions (
        session_id TEXT PRIMARY KEY NOT NULL,
        header_json TEXT NOT NULL,
        parent_session_id TEXT,
        created_at INTEGER NOT NULL,
        inherited_count INTEGER NOT NULL,
        event_count INTEGER NOT NULL,
        commit_epoch INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX idx_mh_sessions_parent_created ON mh_sessions(parent_session_id, created_at);

      CREATE TABLE mh_events (
        session_id TEXT NOT NULL REFERENCES mh_sessions(session_id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      ) STRICT;

      CREATE TABLE mh_session_projections (
        session_id TEXT PRIMARY KEY NOT NULL,
        event_count INTEGER NOT NULL,
        inherited_count INTEGER NOT NULL,
        blank INTEGER NOT NULL,
        last_prompt_at INTEGER
      ) STRICT;

      PRAGMA user_version = ${SESSION_SQLITE_SCHEMA_VERSION};
    `);
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // 保留原始初始化错误
      }
    }
    throw error;
  }
}
