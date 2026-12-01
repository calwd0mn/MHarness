import { test } from "node:test";
import assert from "node:assert/strict";
import { Session } from "./session.ts";

test("Inbox 按事件保持顺序并保留已领取请求的回执", () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const item = (id: string) => ({ id, requestId: id, content: [{ type: "text" as const, text: id }] });
  session.append({ type: "agent/inbox/spliced", data: { kind: "enqueue", item: item("a") } });
  session.append({ type: "agent/inbox/spliced", data: { kind: "enqueue", item: item("b") } });
  session.append({ type: "agent/inbox/spliced", data: { kind: "edit", operationId: "op1", itemId: "b", content: [{ type: "text", text: "edited" }] } });
  session.append({ type: "agent/inbox/spliced", data: { kind: "steer", operationId: "op2", itemId: "b" } });
  assert.deepEqual(session.inbox.nextTurn.map((entry) => entry.id), ["a"]);
  assert.deepEqual(session.inbox.nextStep.map((entry) => entry.content[0]?.type === "text" ? entry.content[0].text : undefined), ["edited"]);
  session.append({ type: "agent/inbox/spliced", data: { kind: "claim", queue: "next-step", itemIds: ["b"] } });
  assert.equal(session.inbox.hasRequest("b"), true);
  assert.equal(session.inbox.hasOperation("op2"), true);
});

test("首次自有入队立即让目录可见并推进活动时间", () => {
  const session = new Session({ sessionId: "directory", createdAt: 1 });
  session.append({ type: "agent/inbox/spliced", time: 10, data: { kind: "enqueue", item: { id: "a", requestId: "r", content: [{ type: "text", text: "hello" }] } } });
  assert.deepEqual(session.listMetadata, { blank: false, lastPromptAt: 10 });
});

test("后置无效领取不会安装整批投影或通知", async () => {
  const session = new Session({ sessionId: "atomic", createdAt: 1 });
  const noticed: string[] = [];
  session.on("session/event", event => noticed.push(event.type));
  await assert.rejects(session.commitBatch(() => [
    { type: "agent/inbox/spliced", data: { kind: "enqueue", item: { id: "a", requestId: "a", content: [{ type: "text", text: "a" }] } } },
    { type: "agent/inbox/spliced", data: { kind: "claim", queue: "next-turn", itemIds: ["wrong"] } },
  ]));
  assert.equal(session.seq, 0);
  assert.equal(session.inbox.hasRequest("a"), false);
  assert.deepEqual(noticed, []);
});

test("分支不继承父队列和回执", () => {
  const parent = new Session({ sessionId: "parent", createdAt: 1 });
  parent.append({ type: "agent/inbox/spliced", data: { kind: "enqueue", item: { id: "a", requestId: "r", content: [{ type: "text", text: "a" }] } } });
  const child = new Session({ sessionId: "child", createdAt: 2, isSeeded: true, parentSession: "parent" }, { seed: { kind: "fork", events: parent.snapshot().events } });
  assert.deepEqual(child.inbox.nextTurn, []);
  assert.equal(child.inbox.hasRequest("r"), false);
  assert.equal(child.listMetadata.blank, true);
});

test("已引导条目仍可编辑和移除，重复引导不可用", () => {
  const session = new Session({ sessionId: "steered", createdAt: 1 });
  session.append({ type: "agent/inbox/spliced", data: { kind: "enqueue", item: { id: "a", requestId: "r", content: [{ type: "text", text: "a" }] } } });
  session.append({ type: "agent/inbox/spliced", data: { kind: "steer", itemId: "a", operationId: "s" } });
  session.append({ type: "agent/inbox/spliced", data: { kind: "edit", itemId: "a", operationId: "e", content: [{ type: "text", text: "new" }] } });
  const editedBlock = session.inbox.nextStep[0]?.content[0];
  assert.equal(editedBlock?.type === "text" ? editedBlock.text : undefined, "new");
  assert.throws(() => session.append({ type: "agent/inbox/spliced", data: { kind: "steer", itemId: "a", operationId: "s2" } }));
  session.append({ type: "agent/inbox/spliced", data: { kind: "remove", itemId: "a", operationId: "d" } });
  assert.deepEqual(session.inbox.nextStep, []);
});

test("已取得的 Inbox 读取视图只观察已安装状态，不能篡改投影", async () => {
  const session = new Session({ sessionId: "view", createdAt: 1 });
  const view = session.inbox;
  assert.equal("accept" in view, false);
  await session.commit({ type: "agent/inbox/spliced", data: { kind: "enqueue", item: {
    id: "a", requestId: "r", content: [{ type: "text", text: "原文" }],
  } } });
  await session.commit({ type: "agent/inbox/spliced", data: {
    kind: "edit", itemId: "a", operationId: "edit", content: [{ type: "text", text: "修改后" }],
  } });
  const item = view.nextTurn[0];
  const firstBlock = item?.content[0];
  assert.equal(firstBlock?.type === "text" ? firstBlock.text : undefined, "修改后");
  assert.ok(item);
  assert.equal(Reflect.set(item, "requestId", "伪造编号"), false);
  assert.equal(session.inbox.hasRequest("伪造编号"), false);
  assert.equal(session.inbox.nextTurn[0]?.requestId, "r");
});
