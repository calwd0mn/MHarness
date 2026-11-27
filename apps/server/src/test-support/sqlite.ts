import {
  SqliteSessionDatabase,
  SqliteSessionPersistence,
  SqliteSessionProjectionStore,
  type SqliteSessionDatabaseOptions,
} from "@mharness/session-sqlite";

export interface TestSqliteContext {
  readonly database: SqliteSessionDatabase;
  readonly persistence: SqliteSessionPersistence;
  readonly projectionStore: SqliteSessionProjectionStore;
  close(): Promise<void>;
}

/**
 * 打开测试用 SQLite 会话数据库，并组装持久化与目录投影存储。
 * 关闭时按 persistence -> database 顺序在 finally 中逐层释放资源与实例锁。
 */
export async function openTestSqlite(
  path: string,
  options?: SqliteSessionDatabaseOptions,
): Promise<TestSqliteContext> {
  const database = await SqliteSessionDatabase.open(path, options);
  try {
    const persistence = new SqliteSessionPersistence(database);
    const projectionStore = new SqliteSessionProjectionStore(database);
    return {
      database,
      persistence,
      projectionStore,
      async close() {
        try {
          await persistence.close();
        } finally {
          await database.close();
        }
      },
    };
  } catch (error) {
    await database.close();
    throw error;
  }
}
