import { DatabaseSync } from "node:sqlite";
import { acquireInstanceOwnership, type InstanceOwnership } from "./instance-lock.ts";
import { initializeSchema, verifyOrClassifySchema, verifyReadOnlySchema } from "./schema.ts";

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const DEFAULT_READ_BATCH_SIZE = 500;

/** 写事务失败后回滚未得到确认，写连接已立即关闭并永久退役；独立只读连接仍可读取已提交 WAL 数据。 */
export class WriteConnectionRetiredError extends Error {
  constructor(cause?: unknown) {
    super(
      "SQLite 写连接因未确认的事务回滚已永久退役，禁止后续写入或重放",
      cause !== undefined ? { cause } : undefined,
    );
    this.name = "WriteConnectionRetiredError";
  }
}

/** 写连接最小契约，允许测试在真实 `DatabaseSync` 上注入事务故障包装而不引入 `any`。 */
export type WriteDatabaseLike = Pick<
  DatabaseSync,
  "exec" | "prepare" | "close" | "isOpen" | "isTransaction"
>;

/** 打开 `SqliteSessionDatabase` 的配置项。 */
export interface SqliteSessionDatabaseOptions {
  /** 为 true 时以只读模式打开，不获取实例锁、不创建或修改数据库文件。 */
  readonly readOnly?: boolean;
  /** SQLite 忙等待超时毫秒数，默认 5000。 */
  readonly busyTimeoutMs?: number;
  /** 冷读分批让出事件循环的单批行数，默认 500。 */
  readonly readBatchSize?: number;
  /** 可选写连接包装钩子（主要用于事务故障注入测试）。 */
  readonly wrapWriteDb?: (db: DatabaseSync) => WriteDatabaseLike;
}

/**
 * 拥有跨进程单实例锁、WAL 写连接与独立只读连接的 SQLite 会话数据库容器。
 * 统一实现基于 `DatabaseSync.isTransaction` 的三分支事务异常与写连接退役协议。
 */
export class SqliteSessionDatabase {
  readonly #path: string;
  readonly #readOnly: boolean;
  readonly #readBatchSize: number;
  readonly #db?: WriteDatabaseLike;
  readonly #reader: DatabaseSync;
  readonly #instanceOwnership?: InstanceOwnership;

  #writeRetired = false;
  #closed = false;
  #closing?: Promise<void>;

  private constructor(
    path: string,
    readOnly: boolean,
    readBatchSize: number,
    db: WriteDatabaseLike | undefined,
    reader: DatabaseSync,
    instanceOwnership: InstanceOwnership | undefined,
  ) {
    this.#path = path;
    this.#readOnly = readOnly;
    this.#readBatchSize = readBatchSize;
    this.#db = db;
    this.#reader = reader;
    this.#instanceOwnership = instanceOwnership;
  }

  /**
   * 打开并验证 WAL SQLite 会话数据库。
   * 写模式先取实例锁并只读校验架构，确认全新或 v3 后才开启 WAL，绝不修改不兼容旧库。
   */
  static async open(
    databasePath: string,
    options: SqliteSessionDatabaseOptions = {},
  ): Promise<SqliteSessionDatabase> {
    const readOnly = options.readOnly === true;
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    const readBatchSize = options.readBatchSize ?? DEFAULT_READ_BATCH_SIZE;

    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new RangeError(`无效的 busyTimeoutMs: ${busyTimeoutMs}`);
    }
    if (!Number.isSafeInteger(readBatchSize) || readBatchSize <= 0) {
      throw new RangeError(`无效的 readBatchSize: ${readBatchSize}`);
    }

    if (readOnly) {
      const reader = new DatabaseSync(databasePath, { readOnly: true });
      try {
        reader.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
        verifyReadOnlySchema(reader);
      } catch (error) {
        try {
          if (reader.isOpen) reader.close();
        } catch {
          // 保留原始打开/校验错误
        }
        throw error;
      }
      return new SqliteSessionDatabase(databasePath, true, readBatchSize, undefined, reader, undefined);
    }

    const ownership = await acquireInstanceOwnership(databasePath);
    let rawDb: DatabaseSync | undefined;
    let reader: DatabaseSync | undefined;

    try {
      rawDb = new DatabaseSync(databasePath);
      rawDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA foreign_keys = ON;`);

      // 先校验架构，确认是全新空库或合法 v3 后再执行 WAL 与建表，避免污染任何不兼容旧库
      const schemaKind = verifyOrClassifySchema(rawDb);
      const journalRow = rawDb.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode?: unknown } | undefined;
      if (typeof journalRow?.journal_mode !== "string" || journalRow.journal_mode.toLowerCase() !== "wal") {
        throw new Error(`无法启用 SQLite WAL 模式，实际 journal_mode=${String(journalRow?.journal_mode)}`);
      }
      rawDb.exec("PRAGMA synchronous = NORMAL;");
      if (schemaKind === "new") {
        initializeSchema(rawDb);
      }

      const writeDb: WriteDatabaseLike = options.wrapWriteDb ? options.wrapWriteDb(rawDb) : rawDb;
      reader = new DatabaseSync(databasePath, { readOnly: true });
      reader.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);

      return new SqliteSessionDatabase(databasePath, false, readBatchSize, writeDb, reader, ownership);
    } catch (error) {
      try {
        if (reader?.isOpen) reader.close();
      } catch {
        // 保留原始错误
      }
      try {
        if (rawDb?.isOpen) rawDb.close();
      } catch {
        // 保留原始错误
      }
      try {
        await ownership.release();
      } catch {
        // 保留原始错误
      }
      throw error;
    }
  }

  get path(): string {
    return this.#path;
  }

  get readOnly(): boolean {
    return this.#readOnly;
  }

  get readBatchSize(): number {
    return this.#readBatchSize;
  }

  get writeRetired(): boolean {
    return this.#writeRetired;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  /** 获取独立只读连接，用于快照读取、目录查询与分批冷读。 */
  get reader(): DatabaseSync {
    if (this.#closed || !this.#reader.isOpen) {
      throw new Error("SQLite 会话数据库已关闭");
    }
    return this.#reader;
  }

  /** 校验当前数据库是否允许执行写操作；已退役时抛出 `WriteConnectionRetiredError`。 */
  assertWritable(): void {
    if (this.#closed) {
      throw new Error("SQLite 会话数据库已关闭");
    }
    if (this.#readOnly) {
      throw new Error("只读 SQLite 会话数据库不允许写入");
    }
    if (this.#writeRetired || !this.#db || !this.#db.isOpen) {
      throw new WriteConnectionRetiredError();
    }
  }

  /**
   * 在 `BEGIN IMMEDIATE` 事务中执行写操作，并严格执行三分支 `isTransaction` 异常处理协议：
   * - 分支 1：`isTransaction === true` -> 显式 `ROLLBACK` 并确认 `!isTransaction`，保留写连接可重试；
   * - 分支 2：`isTransaction === false` -> SQLite 已自动回滚，跳过冗余 `ROLLBACK`，保留写连接可重试；
   * - 分支 3：`ROLLBACK` 抛出或 `isTransaction` 仍为 `true` -> 先标记 `#writeRetired = true` 再关闭写连接并抛出 `WriteConnectionRetiredError`。
   */
  runWriteTransaction<T>(fn: (db: WriteDatabaseLike) => T): T {
    this.assertWritable();
    const db = this.#db!;

    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } catch (txError) {
      if (db.isTransaction) {
        try {
          db.exec("ROLLBACK");
        } catch (rollbackError) {
          this.#retireWriteConnection();
          throw new WriteConnectionRetiredError(rollbackError);
        }
        if (db.isTransaction) {
          this.#retireWriteConnection();
          throw new WriteConnectionRetiredError(txError);
        }
        throw txError;
      }
      // 分支 2：SQLite 已自动回滚，不执行冗余 ROLLBACK，原样抛出错误以便上层重试
      throw txError;
    }
  }

  #retireWriteConnection(): void {
    // 必须先置位退役标记再关闭连接，确保 close() 抛错时也不会阻碍退役或掩盖 WriteConnectionRetiredError
    this.#writeRetired = true;
    const db = this.#db;
    if (db) {
      try {
        if (db.isOpen) db.close();
      } catch {
        // 忽略关闭异常
      }
    }
  }

  /** 关闭只读连接、写连接并释放实例锁（幂等且并发调用共享同一清理结果）。 */
  close(): Promise<void> {
    if (!this.#closing) {
      this.#closing = this.#performClose();
    }
    return this.#closing;
  }

  async #performClose(): Promise<void> {
    this.#closed = true;

    let firstError: unknown;
    let hasError = false;

    try {
      // 先关只读连接再关写连接，使写连接作为最后关闭的连接在 Windows 上干净收尾 WAL/SHM
      try {
        if (this.#reader.isOpen) {
          this.#reader.close();
        }
      } catch (error) {
        firstError = error;
        hasError = true;
      }

      if (this.#db) {
        try {
          if (this.#db.isOpen) {
            this.#db.close();
          }
        } catch (error) {
          if (!hasError) {
            firstError = error;
            hasError = true;
          }
        }
      }
    } finally {
      if (this.#instanceOwnership) {
        try {
          await this.#instanceOwnership.release();
        } catch (error) {
          if (!hasError) {
            firstError = error;
            hasError = true;
          }
        }
      }
    }

    if (hasError) {
      throw firstError;
    }
  }
}
