import assert from "node:assert/strict";
import test from "node:test";
import { AttachmentReceiptStore, ReceiptInvalidError } from "./receipts.ts";

const sampleImageRef = {
  attachmentId: `sha256:${"a".repeat(64)}`,
  mediaType: "image/png" as const,
  bytes: 128,
  width: 16,
  height: 16,
  name: "shot.png",
};

const sampleFileRef = {
  attachmentId: `sha256:${"b".repeat(64)}`,
  name: "report.txt",
  bytes: 42,
  mediaType: "text/plain",
};

test("AttachmentReceiptStore 签发、绑定会话与欢迎态 null、TTL 过期失效", () => {
  let now = 1_000;
  const store = new AttachmentReceiptStore({ ttlMs: 10_000, now: () => now });

  const bound = store.issue({ sessionId: "s1", kind: "image", attachment: sampleImageRef });
  const unbound = store.issue({ sessionId: null, kind: "file", attachment: sampleFileRef });

  // 欢迎态凭证可被任意会话锁定
  const locked = store.lockForCommit([bound.receiptId, unbound.receiptId], "s1", "req-1");
  assert.equal(locked.length, 2);
  assert.equal(locked[0]!.kind, "image");
  assert.equal(locked[1]!.kind, "file");

  store.releaseLocks([bound.receiptId, unbound.receiptId], "req-1");

  // 推进时钟至过期后无法锁定
  now += 10_001;
  assert.throws(
    () => store.lockForCommit([bound.receiptId], "s1", "req-2"),
    ReceiptInvalidError,
  );
});

test("AttachmentReceiptStore 拒绝跨会话、单请求重复 receiptId、并发锁冲突与已退休凭证", () => {
  const store = new AttachmentReceiptStore({ ttlMs: 60_000 });
  const r1 = store.issue({ sessionId: "s1", kind: "image", attachment: sampleImageRef });
  const r2 = store.issue({ sessionId: "s1", kind: "file", attachment: sampleFileRef });

  // 跨会话拒绝
  assert.throws(
    () => store.lockForCommit([r1.receiptId], "s2", "req-other"),
    ReceiptInvalidError,
  );

  // 单请求重复传入同一 receiptId 拒绝，且不产生残留锁
  assert.throws(
    () => store.lockForCommit([r1.receiptId, r1.receiptId], "s1", "req-dup"),
    ReceiptInvalidError,
  );

  // 正常锁定
  store.lockForCommit([r1.receiptId, r2.receiptId], "s1", "req-1");

  // 并发其他请求冲突
  assert.throws(
    () => store.lockForCommit([r1.receiptId], "s1", "req-2"),
    ReceiptInvalidError,
  );

  // 释放锁后允许其他请求再次锁定
  store.releaseLocks([r1.receiptId, r2.receiptId], "req-1");
  store.lockForCommit([r1.receiptId], "s1", "req-2");

  // 退休后不可再次锁定
  store.retire([r1.receiptId], "req-2");
  assert.throws(
    () => store.lockForCommit([r1.receiptId], "s1", "req-3"),
    ReceiptInvalidError,
  );
});

test("M4 回归：欢迎态未绑定凭证在不同会话使用相同 requestId 时互斥隔离且失败释放不误清原锁", () => {
  const store = new AttachmentReceiptStore({ ttlMs: 60_000 });
  const unbound = store.issue({ sessionId: null, kind: "file", attachment: sampleFileRef });

  // 会话 s1 率先锁定
  const locked = store.lockForCommit([unbound.receiptId], "s1", "same-req");
  assert.equal(locked.length, 1);

  // 会话 s2 携带相同 requestId 尝试抢占同一未绑定凭证，必须被拒绝
  assert.throws(
    () => store.lockForCommit([unbound.receiptId], "s2", "same-req"),
    ReceiptInvalidError,
  );

  // s2 的释放调用不得误清 s1 持有的锁
  store.releaseLocks([unbound.receiptId], "same-req", "s2");
  assert.throws(
    () => store.lockForCommit([unbound.receiptId], "s2", "other-req"),
    ReceiptInvalidError,
  );

  // 仅 s1 自己能退休或释放
  store.retire([unbound.receiptId], "same-req", "s1");
  assert.throws(
    () => store.lockForCommit([unbound.receiptId], "s1", "after-retire"),
    ReceiptInvalidError,
  );
});
