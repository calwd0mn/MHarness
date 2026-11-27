import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { SessionProjectionRecord, SessionProjectionStore } from "../projection.ts";

export type SessionProjectionStoreFactory = () => SessionProjectionStore | Promise<SessionProjectionStore>;

async function withStore(
  createStore: SessionProjectionStoreFactory,
  fn: (store: SessionProjectionStore) => Promise<void>,
): Promise<void> {
  const store = await createStore();
  try {
    await fn(store);
  } finally {
    const closeable = store as SessionProjectionStore & { close?: () => Promise<void> | void };
    if (typeof closeable.close === "function") {
      await closeable.close();
    }
  }
}

/**
 * 后端无关的 SessionProjectionStore 契约测试套件。
 * 供内存实现、SQLite 子包及后续关系型数据库实现共用验收。
 */
export function runSessionProjectionStoreConformanceSuite(
  name: string,
  createStore: SessionProjectionStoreFactory,
): void {
  describe(`${name} — SessionProjectionStore conformance`, () => {
    test("空存储 get 返回 undefined 且 list 返回空 Map", async () => {
      await withStore(createStore, async (store) => {
        assert.equal(await store.get("missing"), undefined);
        const all = await store.list();
        assert.equal(all.size, 0);
      });
    });

    test("put / get / list 往返支持 blank 与 lastPromptAt（null 及时间戳）", async () => {
      await withStore(createStore, async (store) => {
        const rec1: SessionProjectionRecord = {
          sessionId: "proj-1",
          eventCount: 0,
          inheritedEventCount: 0,
          metadata: { blank: true, lastPromptAt: null },
        };
        const rec2: SessionProjectionRecord = {
          sessionId: "proj-2",
          eventCount: 12,
          inheritedEventCount: 4,
          metadata: { blank: false, lastPromptAt: 1_700_000_000_000 },
        };

        await store.put(rec1);
        await store.put(rec2);

        assert.deepEqual(await store.get("proj-1"), rec1);
        assert.deepEqual(await store.get("proj-2"), rec2);

        const all = await store.list();
        assert.equal(all.size, 2);
        assert.deepEqual(all.get("proj-1"), rec1);
        assert.deepEqual(all.get("proj-2"), rec2);
      });
    });

    test("put 同 sessionId 执行覆盖更新语义", async () => {
      await withStore(createStore, async (store) => {
        await store.put({
          sessionId: "proj-upsert",
          eventCount: 0,
          inheritedEventCount: 0,
          metadata: { blank: true, lastPromptAt: null },
        });
        const updated: SessionProjectionRecord = {
          sessionId: "proj-upsert",
          eventCount: 5,
          inheritedEventCount: 0,
          metadata: { blank: false, lastPromptAt: 12_345 },
        };
        await store.put(updated);

        assert.deepEqual(await store.get("proj-upsert"), updated);
        const all = await store.list();
        assert.equal(all.size, 1);
        assert.deepEqual(all.get("proj-upsert"), updated);
      });
    });

    test("快照隔离：外部篡改输入对象或返回的 Map 不影响存储内部状态", async () => {
      await withStore(createStore, async (store) => {
        const mutableMetadata = { blank: true, lastPromptAt: null as number | null };
        const mutableRecord = {
          sessionId: "proj-iso",
          eventCount: 1,
          inheritedEventCount: 0,
          metadata: mutableMetadata,
        };
        await store.put(mutableRecord);

        // 篡改调用方输入对象
        mutableRecord.eventCount = 999;
        mutableMetadata.blank = false;
        mutableMetadata.lastPromptAt = 9999;

        const fetched = await store.get("proj-iso");
        assert.deepEqual(fetched, {
          sessionId: "proj-iso",
          eventCount: 1,
          inheritedEventCount: 0,
          metadata: { blank: true, lastPromptAt: null },
        });

        // 篡改 list() 返回的 Map 不影响后续查询
        const listed = await store.list();
        (listed as Map<string, SessionProjectionRecord>).delete("proj-iso");
        assert.equal((await store.list()).size, 1);
        assert.ok(await store.get("proj-iso"));
      });
    });
  });
}
