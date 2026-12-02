import { test } from "node:test";
import assert from "node:assert/strict";
import { makeSubmission, confirmFromRecords } from "./submission.ts";

test("重发未确认内容沿用编号，修改内容生成新编号", () => {
  const first = makeSubmission(undefined, "hello", () => "one");
  assert.equal(makeSubmission({ ...first, status: "uncertain" }, "hello", () => "two").requestId, "one");
  assert.equal(makeSubmission({ ...first, status: "uncertain" }, "changed", () => "two").requestId, "two");
  assert.equal(makeSubmission({ ...first, status: "accepted" }, "hello", () => "two").requestId, "two");
});

test("只有本会话真实用户追加事件确认发送", () => {
  const pending = makeSubmission(undefined, "hello", () => "id");
  const event = { type: "event", event: { type: "user/message", seq: 0, surfaceOp: "append", data: { source: { kind: "user" }, requestId: "id" } } };
  assert.equal(confirmFromRecords(pending, [event], 1).status, "sending");
  assert.equal(confirmFromRecords(pending, [event], 0).status, "accepted");
});

test("忙碌拒绝后再次提交使用新编号", () => {
  const rejected = { ...makeSubmission(undefined, "hello", () => "one"), status: "busy" };
  assert.equal(makeSubmission(rejected, "hello", () => "two").requestId, "two");
});

test("本会话自有 enqueue 事件可确认提交，继承前缀的 enqueue 不可确认", () => {
  const pending = makeSubmission(undefined, "queued", () => "req-q1");
  const enqueueEvent = {
    type: "event",
    event: {
      seq: 0,
      time: 1,
      type: "agent/inbox/spliced",
      data: {
        kind: "enqueue",
        item: { id: "item-1", requestId: "req-q1", content: [{ type: "text", text: "queued" }] },
      },
    },
  };
  assert.equal(confirmFromRecords(pending, [enqueueEvent], 1).status, "sending");
  assert.equal(confirmFromRecords(pending, [enqueueEvent], 0).status, "accepted");
});

test("makeSubmission 按完整 payloadKey 区分不同纯附件消息，同载荷 uncertain 沿用 requestId", () => {
  const contentA = [{ type: "attachment", receiptId: "rcpt_a" }];
  const contentB = [{ type: "attachment", receiptId: "rcpt_b" }];

  const first = makeSubmission(undefined, "", () => "req-a", { content: contentA });
  assert.equal(first.requestId, "req-a");
  assert.deepEqual(first.content, contentA);

  const retrySame = makeSubmission({ ...first, status: "uncertain" }, "", () => "req-new", { content: contentA });
  assert.equal(retrySame.requestId, "req-a");

  const differentAttachment = makeSubmission({ ...first, status: "uncertain" }, "", () => "req-b", { content: contentB });
  assert.equal(differentAttachment.requestId, "req-b");
});
