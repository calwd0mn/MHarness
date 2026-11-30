import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sessionDirectorySnapshotSchema } from "@mharness/session/contracts";
import { createEventSessionApp } from "../app.ts";
import { openTestSqlite } from "../test-support/sqlite.ts";
import { SessionDirectory } from "./directory.ts";

const exitDuringFirstTurn = `
  import assert from "node:assert/strict";
  import { Session } from "@mharness/session/server";
  import { SqliteSessionDatabase, SqliteSessionPersistence, SqliteSessionProjectionStore } from "@mharness/session-sqlite";
  const [path, mode] = process.argv.slice(1);
  const database = await SqliteSessionDatabase.open(path);
  const store = new SqliteSessionPersistence(database);
  const projections = new SqliteSessionProjectionStore(database);
  const session = new Session({ sessionId: "first-turn", createdAt: 10 });
  const handle = await store.create(session.header);
  await handle.flush();
  await projections.put({
    sessionId: "first-turn",
    eventCount: 0,
    inheritedEventCount: 0,
    metadata: { blank: true, lastPromptAt: null },
  });
  handle.bind(session);
  if (mode === "committed") {
    await session.commit({ type: "turn/start", time: 20, data: { turn: 1 } });
    assert.equal(session.listMetadata.blank, false);
  } else {
    assert.equal(session.listMetadata.blank, true);
  }
  process.exit(0);
`;

for (const mode of ["uncommitted", "committed"] as const) {
  const blank = mode === "uncommitted";
  test(blank ? "首个 Turn 尚未提交时重启保留空检查点" : "首个 Turn 已提交时重启沿用可见的冷摘要", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mharness-directory-restart-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "events.sqlite");
    await promisify(execFile)(process.execPath, ["--experimental-transform-types", "--input-type=module",
      "-e", exitDuringFirstTurn, path, mode], { cwd: fileURLToPath(new URL("../../", import.meta.url)), timeout: 10_000 });

    const expected = { revision: 0, sessions: [
      { sessionId: "first-turn", createdAt: 10, updatedAt: 10, running: false, blank },
    ] };
    const reopened = await openTestSqlite(path);
    try {
      const [entry] = await reopened.persistence.list();
      assert.equal(entry?.eventCount, blank ? 0 : 1);
      assert.deepEqual(await reopened.projectionStore.get("first-turn"), {
        sessionId: "first-turn",
        eventCount: 0,
        inheritedEventCount: 0,
        metadata: { blank: true, lastPromptAt: null },
      });
      // 启动惰性恢复不写库，直接验证落后检查点在冷目录中的降级行为。
      t.mock.method(reopened.persistence, "open", async () => { assert.fail("冷目录不应打开事件日志"); });
      const directory = await SessionDirectory.restore(reopened.persistence, reopened.projectionStore);
      assert.deepEqual(directory.snapshot(), expected);
      assert.deepEqual(await directory.query(reopened.persistence, reopened.projectionStore, () => undefined), expected);
    } finally {
      await reopened.close();
    }

    const app = await createEventSessionApp(path);
    try {
      const result = await app.inject({ method: "GET", url: "/api/sessions" });
      assert.equal(result.statusCode, 200);
      assert.deepEqual(sessionDirectorySnapshotSchema.parse(result.json()), expected);
    } finally {
      await app.close();
    }
  });
}
