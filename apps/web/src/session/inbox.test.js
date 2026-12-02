import { test } from "node:test";
import assert from "node:assert/strict";
import { projectInbox, reconcileInboxActions } from "./inbox.ts";

const spliced = (seq, data) => ({
  type: "event",
  event: {
    seq,
    time: seq + 1,
    type: "agent/inbox/spliced",
    data,
  },
});

const userMsg = (seq, requestId, text = "正式消息") => ({
  type: "event",
  event: {
    seq,
    time: seq + 1,
    type: "user/message",
    surfaceOp: "append",
    data: {
      id: `u-${seq}`,
      role: "user",
      source: { kind: "user" },
      turn: 1,
      requestId,
      content: [{ type: "text", text }],
    },
  },
});

test("projectInbox 从自有事件派生 nextStep 与 nextTurn，按 nextStep 在前排序并记录回执", () => {
  const records = [
    // 继承前缀中的入队与正式消息应被忽略
    spliced(0, {
      kind: "enqueue",
      item: { id: "inh-1", requestId: "req-inh", content: [{ type: "text", text: "继承排队" }] },
    }),
    userMsg(1, "req-user-inh", "继承正式"),
    // 本会话自有事件（inheritedEventCount = 2）
    spliced(2, {
      kind: "enqueue",
      item: { id: "i-1", requestId: "req-1", content: [{ type: "text", text: "第一条" }] },
    }),
    spliced(3, {
      kind: "enqueue",
      item: { id: "i-2", requestId: "req-2", content: [{ type: "text", text: "第二条" }] },
    }),
    spliced(4, {
      kind: "edit",
      operationId: "op-edit-1",
      itemId: "i-2",
      content: [{ type: "text", text: "第二条已编辑" }],
    }),
    spliced(5, {
      kind: "steer",
      operationId: "op-steer-1",
      itemId: "i-2",
    }),
    spliced(6, {
      kind: "enqueue",
      item: { id: "i-3", requestId: "req-3", content: [{ type: "text", text: "第三条" }] },
    }),
    spliced(7, {
      kind: "remove",
      operationId: "op-rem-1",
      itemId: "i-3",
    }),
    userMsg(8, "req-legacy", "旧自有消息"),
  ];

  const projected = projectInbox(records, 2);

  assert.equal(projected.nextStep.length, 1);
  assert.equal(projected.nextTurn.length, 1);
  assert.deepEqual(
    projected.items.map((item) => ({ id: item.id, queue: item.queue, text: item.text, requestId: item.requestId })),
    [
      { id: "i-2", queue: "next-step", text: "第二条已编辑", requestId: "req-2" },
      { id: "i-1", queue: "next-turn", text: "第一条", requestId: "req-1" },
    ],
  );
  assert.equal(projected.requests.has("req-inh"), false);
  assert.equal(projected.requests.has("req-user-inh"), false);
  assert.equal(projected.requests.has("req-1"), true);
  assert.equal(projected.requests.has("req-2"), true);
  assert.equal(projected.requests.has("req-3"), true);
  assert.equal(projected.requests.has("req-legacy"), true);
  assert.equal(projected.operations.has("op-edit-1"), true);
  assert.equal(projected.operations.has("op-steer-1"), true);
  assert.equal(projected.operations.has("op-rem-1"), true);
});

test("projectInbox 处理 claim 出队并保持剩余顺序", () => {
  const records = [
    spliced(0, { kind: "enqueue", item: { id: "i-1", requestId: "r-1", content: [{ type: "text", text: "一" }] } }),
    spliced(1, { kind: "enqueue", item: { id: "i-2", requestId: "r-2", content: [{ type: "text", text: "二" }] } }),
    spliced(2, { kind: "steer", operationId: "op-1", itemId: "i-2" }),
    spliced(3, { kind: "claim", queue: "next-step", itemIds: ["i-2"] }),
    spliced(4, { kind: "claim", queue: "next-turn", itemIds: ["i-1"] }),
  ];
  const projected = projectInbox(records, 0);
  assert.deepEqual(projected.items, []);
  assert.equal(projected.requests.has("r-1"), true);
  assert.equal(projected.requests.has("r-2"), true);
});

test("reconcileInboxActions 在 operationId 确认或条目移出队列时收敛状态", () => {
  const records = [
    spliced(0, { kind: "enqueue", item: { id: "i-1", requestId: "r-1", content: [{ type: "text", text: "一" }] } }),
    spliced(1, { kind: "enqueue", item: { id: "i-2", requestId: "r-2", content: [{ type: "text", text: "二" }] } }),
    spliced(2, { kind: "edit", operationId: "op-done", itemId: "i-1", content: [{ type: "text", text: "一改" }] }),
  ];
  const projected = projectInbox(records, 0);
  const actions = {
    "i-1": { itemId: "i-1", operationId: "op-done", action: "edit", text: "一改", status: "uncertain" },
    "i-2": { itemId: "i-2", operationId: "op-pending", action: "steer", status: "sending" },
    "i-gone": { itemId: "i-gone", operationId: "op-gone", action: "remove", status: "uncertain" },
  };
  const settled = reconcileInboxActions(actions, projected);
  assert.deepEqual(Object.keys(settled), ["i-2"]);
  assert.equal(settled["i-2"].operationId, "op-pending");
});

test("projectInbox 保留附件块与 hasText 标记，且 edit 后保留原附件顺序", () => {
  const imgBlock = {
    type: "image",
    attachment: {
      attachmentId: `sha256:${"a".repeat(64)}`,
      mediaType: "image/png",
      bytes: 1200,
      width: 64,
      height: 64,
      name: "a.png",
    },
  };
  const fileBlock = {
    type: "file",
    attachment: {
      attachmentId: `sha256:${"b".repeat(64)}`,
      name: "data.csv",
      bytes: 2048,
      mediaType: "text/csv",
    },
  };
  const records = [
    spliced(0, {
      kind: "enqueue",
      item: {
        id: "img-only",
        requestId: "req-img",
        content: [imgBlock],
      },
    }),
    spliced(1, {
      kind: "enqueue",
      item: {
        id: "mixed",
        requestId: "req-mix",
        content: [{ type: "text", text: "原文" }, imgBlock, fileBlock],
      },
    }),
    spliced(2, {
      kind: "edit",
      operationId: "op-edit-mix",
      itemId: "mixed",
      content: [{ type: "text", text: "改后" }],
    }),
  ];

  const projected = projectInbox(records, 0);
  assert.equal(projected.items.length, 2);
  assert.equal(projected.items[0].hasText, false);
  assert.deepEqual(projected.items[0].attachments, [imgBlock]);
  assert.equal(projected.items[1].text, "改后");
  assert.equal(projected.items[1].hasText, true);
  assert.deepEqual(projected.items[1].attachments, [imgBlock, fileBlock]);
});
