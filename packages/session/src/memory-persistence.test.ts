import assert from "node:assert/strict";
import { test } from "node:test";
import { MemorySessionPersistence, MemorySessionProjectionStore } from "./memory-persistence.ts";
import { Session, type SessionHeader } from "./session.ts";
import {
  runSessionPersistenceConformanceSuite,
  runSessionProjectionStoreConformanceSuite,
} from "./testing/index.ts";

runSessionPersistenceConformanceSuite(
  "MemorySessionPersistence",
  () => new MemorySessionPersistence(),
);

runSessionProjectionStoreConformanceSuite(
  "MemorySessionProjectionStore",
  () => new MemorySessionProjectionStore(),
);

test("MemorySessionPersistence.flush() 汇总多个失败句柄为 AggregateError 且继续提交健康句柄", async () => {
  const persistence = new MemorySessionPersistence();
  const hFail1Header: SessionHeader = { sessionId: "s-fail-1", createdAt: 100 };
  const hFail2Header: SessionHeader = { sessionId: "s-fail-2", createdAt: 101 };
  const hOkHeader: SessionHeader = { sessionId: "s-ok", createdAt: 102 };

  const handleFail1 = await persistence.create(hFail1Header);
  const handleFail2 = await persistence.create(hFail2Header);
  const handleOk = await persistence.create(hOkHeader);

  const sFail1 = new Session(hFail1Header);
  const sFail2 = new Session(hFail2Header);
  const sOk = new Session(hOkHeader);

  handleFail1.bind(sFail1);
  handleFail2.bind(sFail2);
  handleOk.bind(sOk);

  const err1 = new Error("flush fail 1");
  const err2 = new Error("flush fail 2");

  Object.defineProperty(handleFail1, "flush", {
    value: async () => { throw err1; },
  });
  Object.defineProperty(handleFail2, "flush", {
    value: async () => { throw err2; },
  });

  await sFail1.commit({ type: "turn/start", time: 110, data: { turn: 1 } });
  await sFail2.commit({ type: "turn/start", time: 111, data: { turn: 1 } });
  await sOk.commit({ type: "turn/start", time: 112, data: { turn: 1 } });

  let caught: unknown;
  try {
    await persistence.flush();
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof AggregateError, "应抛出 AggregateError");
  assert.equal(caught.errors.length, 2);
  for (const item of caught.errors) {
    assert.ok(item instanceof Error, "聚合项应为 Error 实例");
  }
  assert.deepEqual(
    caught.errors.map((item: Error & { sessionId?: string }) => ({
      sessionId: item.sessionId,
      cause: item.cause,
    })),
    [
      { sessionId: "s-fail-1", cause: err1 },
      { sessionId: "s-fail-2", cause: err2 },
    ],
  );

  // 健康句柄保持已提交持久化状态
  const okStat = await persistence.stat("s-ok");
  assert.ok(okStat);
  assert.equal(okStat.eventCount, 1);

  await persistence.close();
});
