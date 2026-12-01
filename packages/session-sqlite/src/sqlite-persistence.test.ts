import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import {
  OwnershipConflictError,
  Session,
  type SessionAppendInput,
  type SessionHeader,
} from "@mharness/session/server";
import {
  runSessionPersistenceConformanceSuite,
  runSessionProjectionStoreConformanceSuite,
} from "@mharness/session/testing";
import {
  IncompatibleSchemaError,
  SESSION_SQLITE_SCHEMA_VERSION,
  SqliteSessionDatabase,
  SqliteSessionPersistence,
  SqliteSessionProjectionStore,
  WriteConnectionRetiredError,
  type WriteDatabaseLike,
} from "./index.ts";

const turnStart = (turn: number, time = 10): SessionAppendInput => ({
  type: "turn/start",
  time,
  data: { turn },
});

const turnEnd = (turn: number, time = 20): SessionAppendInput => ({
  type: "turn/end",
  time,
  data: { turn, reason: { kind: "completed" } },
});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "mh-session-sqlite-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

class OwnedSqliteSessionPersistence extends SqliteSessionPersistence {
  readonly #ownedDb: SqliteSessionDatabase;
  readonly #tempDir: string;

  constructor(database: SqliteSessionDatabase, tempDir: string) {
    super(database);
    this.#ownedDb = database;
    this.#tempDir = tempDir;
  }

  override async close(): Promise<void> {
    try {
      await super.close();
    } finally {
      try {
        await this.#ownedDb.close();
      } finally {
        await rm(this.#tempDir, { recursive: true, force: true });
      }
    }
  }
}

class OwnedSqliteSessionProjectionStore extends SqliteSessionProjectionStore {
  readonly #ownedDb: SqliteSessionDatabase;
  readonly #tempDir: string;

  constructor(database: SqliteSessionDatabase, tempDir: string) {
    super(database);
    this.#ownedDb = database;
    this.#tempDir = tempDir;
  }

  async close(): Promise<void> {
    try {
      await this.#ownedDb.close();
    } finally {
      await rm(this.#tempDir, { recursive: true, force: true });
    }
  }
}

runSessionPersistenceConformanceSuite("@mharness/session-sqlite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mh-sqlite-conf-p-"));
  try {
    const db = await SqliteSessionDatabase.open(join(dir, "sessions.sqlite"));
    return new OwnedSqliteSessionPersistence(db, dir);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
});

runSessionProjectionStoreConformanceSuite("@mharness/session-sqlite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mh-sqlite-conf-proj-"));
  try {
    const db = await SqliteSessionDatabase.open(join(dir, "sessions.sqlite"));
    return new OwnedSqliteSessionProjectionStore(db, dir);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
});

describe("@mharness/session-sqlite — WAL, PRAGMAs, locking, transactions & schema", () => {
  test("WAL 与 PRAGMA 配置：journal_mode=wal, synchronous=1(NORMAL), foreign_keys=1, user_version=4 且含联合索引", async () => {
    await withTempDir(async (dir) => {
      let capturedWriteDb: DatabaseSync | undefined;
      const db = await SqliteSessionDatabase.open(join(dir, "wal.sqlite"), {
        wrapWriteDb: (raw) => {
          capturedWriteDb = raw;
          return raw;
        },
      });
      try {
        assert.ok(capturedWriteDb);
        const journalMode = capturedWriteDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
        const synchronous = capturedWriteDb.prepare("PRAGMA synchronous").get() as { synchronous: number };
        const foreignKeys = capturedWriteDb.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
        const userVersion = capturedWriteDb.prepare("PRAGMA user_version").get() as { user_version: number };
        const indexRow = capturedWriteDb
          .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_mh_sessions_parent_created'")
          .get() as { name: string; tbl_name: string; sql: string } | undefined;

        assert.equal(journalMode.journal_mode.toLowerCase(), "wal");
        assert.equal(synchronous.synchronous, 1);
        assert.equal(foreignKeys.foreign_keys, 1);
        assert.equal(userVersion.user_version, SESSION_SQLITE_SCHEMA_VERSION);
        assert.equal(SESSION_SQLITE_SCHEMA_VERSION, 4);
        assert.ok(indexRow, "应存在 idx_mh_sessions_parent_created 联合索引");
        assert.equal(indexRow.tbl_name, "mh_sessions");
      } finally {
        await db.close();
      }
    });
  });

  test("写事务异常分支 1：COMMIT 失败且 isTransaction===true 时显式 ROLLBACK，连接保持可用并可重试提交", async () => {
    await withTempDir(async (dir) => {
      let rawDb!: DatabaseSync;
      let failNextCommit = false;
      const execLog: string[] = [];

      const db = await SqliteSessionDatabase.open(join(dir, "branch1.sqlite"), {
        wrapWriteDb: (raw): WriteDatabaseLike => {
          rawDb = raw;
          return {
            get isOpen() { return raw.isOpen; },
            get isTransaction() { return raw.isTransaction; },
            prepare: (sql) => raw.prepare(sql),
            close: () => raw.close(),
            exec: (sql) => {
              execLog.push(sql.trim().toUpperCase());
              if (failNextCommit && sql.trim().toUpperCase() === "COMMIT") {
                failNextCommit = false;
                throw new Error("injected COMMIT failure while transaction active");
              }
              raw.exec(sql);
            },
          };
        },
      });

      const persistence = new SqliteSessionPersistence(db);
      try {
        const header: SessionHeader = { sessionId: "tx-branch-1", createdAt: 100 };
        const session = new Session(header);
        const handle = await persistence.create(header);
        await handle.flush();
        handle.bind(session);

        execLog.length = 0;
        failNextCommit = true;
        await assert.rejects(
          session.commitBatch(() => [turnStart(1, 101), turnEnd(1, 102)]),
          /injected COMMIT failure/,
        );

        // 分支 1：触发显式 ROLLBACK，事务已结束，写连接未退役，内存零污染
        assert.ok(execLog.includes("ROLLBACK"), "应执行显式 ROLLBACK");
        assert.equal(rawDb.isTransaction, false);
        assert.equal(db.writeRetired, false);
        assert.equal(session.seq, 0);
        assert.equal((await persistence.stat(header.sessionId))?.eventCount, 0);

        // 后续提交可从原 seq 0 正常继续
        await session.commitBatch(() => [turnStart(1, 101), turnEnd(1, 102), turnStart(2, 103)]);

        const committed = await handle.read();
        assert.deepEqual(committed.map((e) => e.seq), [0, 1, 2]);
        assert.equal(session.seq, 3);
        await handle.close();
      } finally {
        await persistence.close();
        await db.close();
      }
    });
  });

  test("写事务异常分支 2：SQLite 自动回滚后 isTransaction===false 时不重复 ROLLBACK，连接保持可用并可重试提交", async () => {
    await withTempDir(async (dir) => {
      let rawDb!: DatabaseSync;
      let simulateAutoRollback = false;
      const execLog: string[] = [];

      const db = await SqliteSessionDatabase.open(join(dir, "branch2.sqlite"), {
        wrapWriteDb: (raw): WriteDatabaseLike => {
          rawDb = raw;
          return {
            get isOpen() { return raw.isOpen; },
            get isTransaction() { return raw.isTransaction; },
            prepare: (sql) => raw.prepare(sql),
            close: () => raw.close(),
            exec: (sql) => {
              const normalized = sql.trim().toUpperCase();
              execLog.push(normalized);
              if (simulateAutoRollback && normalized === "COMMIT") {
                simulateAutoRollback = false;
                // 模拟 SQLite 内部已自动回滚（如 SQLITE_FULL / ON CONFLICT ROLLBACK）
                raw.exec("ROLLBACK");
                assert.equal(raw.isTransaction, false);
                throw new Error("injected SQLite auto-rollback failure");
              }
              raw.exec(sql);
            },
          };
        },
      });

      const persistence = new SqliteSessionPersistence(db);
      try {
        const header: SessionHeader = { sessionId: "tx-branch-2", createdAt: 200 };
        const session = new Session(header);
        const handle = await persistence.create(header);
        await handle.flush();
        handle.bind(session);

        execLog.length = 0;
        simulateAutoRollback = true;
        await assert.rejects(
          session.commitBatch(() => [turnStart(1, 201), turnEnd(1, 202)]),
          /injected SQLite auto-rollback failure/,
        );

        // 分支 2：isTransaction 已经为 false，不得冗余调用 ROLLBACK，且内存零污染
        assert.ok(!execLog.includes("ROLLBACK"), "SQLite 自动回滚后不应重复执行 ROLLBACK");
        assert.equal(rawDb.isTransaction, false);
        assert.equal(db.writeRetired, false);
        assert.equal(session.seq, 0);
        assert.equal((await persistence.stat(header.sessionId))?.eventCount, 0);

        // 后续可从原 seq 0 正常继续提交
        await session.commitBatch(() => [turnStart(1, 201), turnEnd(1, 202)]);
        const committed = await handle.read();
        assert.deepEqual(committed.map((e) => e.seq), [0, 1]);
        assert.equal(session.seq, 2);
        await handle.close();
      } finally {
        await persistence.close();
        await db.close();
      }
    });
  });

  test("写事务异常分支 3：ROLLBACK 抛出时立即关闭并退役写连接，后续写/重放均拒绝而只读查询仍可用", async () => {
    await withTempDir(async (dir) => {
      let rawDb!: DatabaseSync;
      let triggerUnconfirmedRollback = false;
      let commitAttemptsAfterRetire = 0;

      const db = await SqliteSessionDatabase.open(join(dir, "branch3.sqlite"), {
        wrapWriteDb: (raw): WriteDatabaseLike => {
          rawDb = raw;
          return {
            get isOpen() { return raw.isOpen; },
            get isTransaction() { return raw.isTransaction; },
            prepare: (sql) => raw.prepare(sql),
            close: () => raw.close(),
            exec: (sql) => {
              const normalized = sql.trim().toUpperCase();
              if (db?.writeRetired) {
                commitAttemptsAfterRetire++;
              }
              if (triggerUnconfirmedRollback && normalized === "COMMIT") {
                throw new Error("injected COMMIT failure");
              }
              if (triggerUnconfirmedRollback && normalized === "ROLLBACK") {
                throw new Error("injected ROLLBACK failure");
              }
              raw.exec(sql);
            },
          };
        },
      });

      const persistence = new SqliteSessionPersistence(db);
      const projectionStore = new SqliteSessionProjectionStore(db);
      try {
        const header: SessionHeader = { sessionId: "tx-branch-3", createdAt: 300 };
        const session = new Session(header);
        const handle = await persistence.create(header);
        const firstEvent = session.append(turnStart(1, 301));
        await handle.append([firstEvent]);
        await projectionStore.put({
          sessionId: header.sessionId,
          eventCount: 1,
          inheritedEventCount: 0,
          metadata: { blank: true, lastPromptAt: null },
        });

        handle.bind(session);

        triggerUnconfirmedRollback = true;
        await assert.rejects(session.commit(turnEnd(1, 302)), WriteConnectionRetiredError);

        // 写连接已关闭并永久退役，且内存无未提交事件
        assert.equal(db.writeRetired, true);
        assert.equal(rawDb.isOpen, false);
        assert.equal(session.seq, 1);

        // 后续所有写路径均以 WriteConnectionRetiredError fail-closed 拒绝，且不触碰已退役写连接
        await assert.rejects(
          persistence.create({ sessionId: "tx-branch-3-new", createdAt: 305 }),
          WriteConnectionRetiredError,
        );
        await assert.rejects(
          persistence.open(header.sessionId, "write"),
          WriteConnectionRetiredError,
        );
        await assert.rejects(
          session.commit(turnEnd(1, 303)),
          WriteConnectionRetiredError,
        );
        await assert.rejects(
          projectionStore.put({
            sessionId: header.sessionId,
            eventCount: 2,
            inheritedEventCount: 0,
            metadata: { blank: false, lastPromptAt: 302 },
          }),
          WriteConnectionRetiredError,
        );
        assert.equal(commitAttemptsAfterRetire, 0, "退役后不得再向写连接重放 SQL");

        // 独立只读连接仍可读取已提交 WAL 前缀、stat、list 与目录投影
        const stat = await persistence.stat(header.sessionId);
        assert.equal(stat?.eventCount, 1);
        const listed = await persistence.list();
        assert.equal(listed.length, 1);
        const readHandle = await persistence.open(header.sessionId, "read");
        assert.ok(readHandle);
        assert.deepEqual((await readHandle.read()).map((e) => e.seq), [0]);
        await readHandle.close();

        const proj = await projectionStore.get(header.sessionId);
        assert.equal(proj?.eventCount, 1);

        // 无在途未提交批次，关闭原写句柄正常释放所有权
        await handle.close();
      } finally {
        await persistence.close();
        await db.close();
      }
    });
  });

  test("写事务异常分支 3b：ROLLBACK 未抛错但 isTransaction 仍为 true 时同样退役写连接", async () => {
    await withTempDir(async (dir) => {
      let rawDb!: DatabaseSync;
      let stuckInTransaction = false;

      const db = await SqliteSessionDatabase.open(join(dir, "branch3b.sqlite"), {
        wrapWriteDb: (raw): WriteDatabaseLike => {
          rawDb = raw;
          return {
            get isOpen() { return raw.isOpen; },
            get isTransaction() { return stuckInTransaction ? true : raw.isTransaction; },
            prepare: (sql) => raw.prepare(sql),
            close: () => raw.close(),
            exec: (sql) => {
              const normalized = sql.trim().toUpperCase();
              if (stuckInTransaction && normalized === "COMMIT") {
                throw new Error("injected COMMIT error");
              }
              if (stuckInTransaction && normalized === "ROLLBACK") {
                // 静默忽略 ROLLBACK，使 isTransaction 保持 true
                return;
              }
              raw.exec(sql);
            },
          };
        },
      });

      const persistence = new SqliteSessionPersistence(db);
      try {
        const handle = await persistence.create({ sessionId: "tx-branch-3b", createdAt: 310 });
        stuckInTransaction = true;
        await assert.rejects(handle.flush(), WriteConnectionRetiredError);
        assert.equal(db.writeRetired, true);
        assert.equal(rawDb.isOpen, false);
        await handle.close();
      } finally {
        await persistence.close();
        await db.close();
      }
    });
  });

  test("冷读按批通过 setImmediate 让出事件循环并返回完整有序事件", async () => {
    await withTempDir(async (dir) => {
      const db = await SqliteSessionDatabase.open(join(dir, "cold-read.sqlite"), {
        readBatchSize: 3,
      });
      const persistence = new SqliteSessionPersistence(db);
      try {
        const header: SessionHeader = { sessionId: "cold-read-12", createdAt: 400 };
        const session = new Session(header);
        for (let i = 1; i <= 6; i++) {
          session.append(turnStart(i, 400 + i * 2));
          session.append(turnEnd(i, 401 + i * 2));
        }
        const writeHandle = await persistence.create(header);
        await writeHandle.append(session.snapshot().events);
        await writeHandle.close();

        const readHandle = await persistence.open(header.sessionId, "read");
        assert.ok(readHandle);

        const order: string[] = [];
        const readPromise = readHandle.read().then((events) => {
          order.push("read-done");
          return events;
        });
        const probePromise = new Promise<void>((resolve) => {
          setImmediate(() => {
            order.push("probe");
            resolve();
          });
        });

        const [events] = await Promise.all([readPromise, probePromise]);
        assert.deepEqual(order, ["probe", "read-done"], "setImmediate 探针应在 12 事件分批冷读完成前运行");
        assert.equal(events.length, 12);
        assert.deepEqual(events.map((e) => e.seq), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

        await readHandle.close();
      } finally {
        await persistence.close();
        await db.close();
      }
    });
  });

  test("数据库级单实例锁：同库双写抛 OwnershipConflictError(instance)，只读并发允许，关闭后释放且无 session-*.sqlite", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "locked.sqlite");
      const db1 = await SqliteSessionDatabase.open(dbPath);
      const p1 = new SqliteSessionPersistence(db1);
      try {
        // 第二个可写实例应被实例锁拒绝
        await assert.rejects(
          SqliteSessionDatabase.open(dbPath),
          (err: unknown) => err instanceof OwnershipConflictError && err.scope === "instance",
        );

        // 写入多个会话
        for (const id of ["sess-a", "sess-b", "sess-c"]) {
          const h = await p1.create({ sessionId: id, createdAt: 500 });
          await h.flush();
          await h.close();
        }

        // 并发只读实例可正常打开并读取已提交数据
        const dbRo = await SqliteSessionDatabase.open(dbPath, { readOnly: true });
        try {
          const pRo = new SqliteSessionPersistence(dbRo);
          const listed = await pRo.list();
          assert.equal(listed.length, 3);
        } finally {
          await dbRo.close();
        }

        // 锁目录仅含实例锁文件，不得出现任何 session-*.sqlite
        const lockEntries = await readdir(`${dbPath}.locks`);
        assert.ok(lockEntries.includes("instance.sqlite"));
        assert.equal(lockEntries.filter((f) => f.startsWith("session-")).length, 0);
      } finally {
        await p1.close();
        await db1.close();
      }

      // 释放后可重新打开新的可写实例
      const db2 = await SqliteSessionDatabase.open(dbPath);
      try {
        const p2 = new SqliteSessionPersistence(db2);
        assert.equal((await p2.list()).length, 3);
      } finally {
        await db2.close();
      }
    });
  });

  test("不兼容或旧版数据库快速失败抛出 IncompatibleSchemaError 且不修改原库", async () => {
    const cases: Array<{
      readonly name: string;
      readonly expectedVersion: number;
      readonly setup: (db: DatabaseSync) => void;
      readonly verifyTable: string;
    }> = [
      {
        name: "user_version=0 且存在旧表",
        expectedVersion: 0,
        verifyTable: "sessions",
        setup: (db) => {
          db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, payload TEXT NOT NULL)");
          db.prepare("INSERT INTO sessions (id, payload) VALUES (?, ?)").run("legacy-0", "keep");
        },
      },
      {
        name: "user_version=1 旧版 mh_sessions/mh_events",
        expectedVersion: 1,
        verifyTable: "mh_sessions",
        setup: (db) => {
          db.exec(`
            CREATE TABLE mh_sessions (session_id TEXT PRIMARY KEY, header_json TEXT NOT NULL);
            CREATE TABLE mh_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT NOT NULL);
            PRAGMA user_version = 1;
          `);
          db.prepare("INSERT INTO mh_sessions (session_id, header_json) VALUES (?, ?)").run("legacy-1", "{}");
        },
      },
      {
        name: "user_version=2 旧版含 mh_session_list_metadata",
        expectedVersion: 2,
        verifyTable: "mh_session_list_metadata",
        setup: (db) => {
          db.exec(`
            CREATE TABLE mh_sessions (session_id TEXT PRIMARY KEY, header_json TEXT NOT NULL);
            CREATE TABLE mh_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT NOT NULL);
            CREATE TABLE mh_session_list_metadata (session_id TEXT PRIMARY KEY, blank INTEGER NOT NULL);
            PRAGMA user_version = 2;
          `);
          db.prepare("INSERT INTO mh_session_list_metadata (session_id, blank) VALUES (?, ?)").run("legacy-2", 1);
        },
      },
      {
        name: "user_version=3 完整旧版 v3 数据库",
        expectedVersion: 3,
        verifyTable: "mh_sessions",
        setup: (db) => {
          db.exec(`
            CREATE TABLE mh_sessions (
              session_id TEXT PRIMARY KEY NOT NULL,
              header_json TEXT NOT NULL,
              inherited_count INTEGER NOT NULL,
              event_count INTEGER NOT NULL,
              commit_epoch INTEGER NOT NULL
            ) STRICT;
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
            PRAGMA user_version = 3;
          `);
          db.prepare(
            "INSERT INTO mh_sessions (session_id, header_json, inherited_count, event_count, commit_epoch) VALUES (?, ?, 0, 0, 1)",
          ).run("legacy-3", JSON.stringify({ sessionId: "legacy-3", createdAt: 100 }));
        },
      },
      {
        name: "user_version=4 但表列结构被破坏",
        expectedVersion: 4,
        verifyTable: "mh_sessions",
        setup: (db) => {
          db.exec(`
            CREATE TABLE mh_sessions (session_id TEXT PRIMARY KEY, wrong_col TEXT NOT NULL) STRICT;
            CREATE TABLE mh_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT NOT NULL) STRICT;
            CREATE TABLE mh_session_projections (session_id TEXT PRIMARY KEY) STRICT;
            PRAGMA user_version = 4;
          `);
          db.prepare("INSERT INTO mh_sessions (session_id, wrong_col) VALUES (?, ?)").run("corrupt-4", "data");
        },
      },
    ];

    for (const testCase of cases) {
      await withTempDir(async (dir) => {
        const dbPath = join(dir, "legacy.sqlite");
        const setupDb = new DatabaseSync(dbPath);
        try {
          testCase.setup(setupDb);
        } finally {
          setupDb.close();
        }

        await assert.rejects(
          SqliteSessionDatabase.open(dbPath),
          IncompatibleSchemaError,
          `${testCase.name} 读写打开应抛出 IncompatibleSchemaError`,
        );

        await assert.rejects(
          SqliteSessionDatabase.open(dbPath, { readOnly: true }),
          IncompatibleSchemaError,
          `${testCase.name} 只读打开应抛出 IncompatibleSchemaError`,
        );

        // 验证原库未被修改：user_version、journal_mode 与原表行数据均保持原样
        const checkDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const ver = checkDb.prepare("PRAGMA user_version").get() as { user_version: number };
          const jm = checkDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
          const count = checkDb.prepare(`SELECT COUNT(*) AS c FROM ${testCase.verifyTable}`).get() as { c: number };

          assert.equal(ver.user_version, testCase.expectedVersion, `${testCase.name}: user_version 不应被修改`);
          assert.notEqual(jm.journal_mode.toLowerCase(), "wal", `${testCase.name}: 不应切换为 WAL`);
          assert.equal(count.c, 1, `${testCase.name}: 原表数据不应被修改`);
        } finally {
          checkDb.close();
        }
      });
    }
  });
});
