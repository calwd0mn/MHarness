import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { MemorySessionPersistence, Session } from "@mharness/session/server";
import { AttachmentReceiptStore } from "../attachments/receipts.ts";
import { SessionCommandController } from "../commands.ts";
import { SessionDirectory } from "../session/directory.ts";
import { registerSessionRoutes } from "../session/routes.ts";
import { AgentManager } from "./manager.ts";
import { AgentError, ReActAgent } from "./react-agent.ts";

function makeImageRef(hexChar: string, bytes = 1024, name = "shot.png") {
  return {
    attachmentId: `sha256:${hexChar.repeat(64)}`,
    mediaType: "image/png" as const,
    bytes,
    width: 100,
    height: 100,
    name,
  };
}

function makeFileRef(hexChar: string, bytes = 256, name = "doc.txt") {
  return {
    attachmentId: `sha256:${hexChar.repeat(64)}`,
    name,
    bytes,
    mediaType: "text/plain",
  };
}

test("ReActAgent.prompt 消费凭证落盘、退休凭证、支持丢响应同 requestId 重试并推进目录元数据", async () => {
  const receipts = new AttachmentReceiptStore();
  const session = new Session({ sessionId: "s-att-1", createdAt: 100 });
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });

  const agent = new ReActAgent(
    session,
    async (ctx) => {
      await turnGate;
      await ctx.session.commit({ type: "turn/end", data: { turn: ctx.turn, reason: { kind: "completed" } } });
    },
    undefined,
    {
      attachmentReceipts: receipts,
      resolveInputModalities: () => ["text", "image"],
    },
  );

  const imgReceipt = receipts.issue({
    sessionId: "s-att-1",
    kind: "image",
    attachment: makeImageRef("a"),
  });
  const fileReceipt = receipts.issue({
    sessionId: null,
    kind: "file",
    attachment: makeFileRef("b"),
  });

  // 首条纯附件提交
  const res1 = await agent.prompt({
    requestId: "req-1",
    content: [
      { type: "attachment", receiptId: imgReceipt.receiptId },
      { type: "attachment", receiptId: fileReceipt.receiptId },
    ],
  });
  assert.deepEqual(res1, { accepted: true });
  assert.equal(session.listMetadata.blank, false);
  assert.notEqual(session.listMetadata.lastPromptAt, null);

  // 凭证已退休，不能再被新 requestId 消费
  await assert.rejects(
    () => agent.prompt({
      requestId: "req-other",
      content: [{ type: "attachment", receiptId: imgReceipt.receiptId }],
    }),
    (err: unknown) => err instanceof AgentError && err.code === "attachment/receipt-invalid",
  );

  // 模拟首轮响应丢失：以相同 requestId + 已退休 receiptId 重试仍幂等返回 { accepted: true }
  const retry = await agent.prompt({
    requestId: "req-1",
    content: [
      { type: "attachment", receiptId: imgReceipt.receiptId },
      { type: "attachment", receiptId: fileReceipt.receiptId },
    ],
  });
  assert.deepEqual(retry, { accepted: true });

  // 验证落盘事件中凭证已被替换为持久 ImageBlock / FileBlock
  const enqueueEvt = session.snapshot().events.find(
    (e) => e.type === "agent/inbox/spliced" && e.data.kind === "enqueue",
  );
  assert.ok(enqueueEvt && enqueueEvt.type === "agent/inbox/spliced" && enqueueEvt.data.kind === "enqueue");
  assert.equal(enqueueEvt.data.item.content[0]?.type, "image");
  assert.equal(enqueueEvt.data.item.content[1]?.type, "file");

  releaseTurn();
  await agent.stop();
});

test("session.commit 失败时释放凭证锁定，随后重试可再次消费", async () => {
  const receipts = new AttachmentReceiptStore();
  const session = new Session({ sessionId: "s-commit-fail", createdAt: 100 });
  let shouldFail = true;
  session.bindCommitter({
    commit: async () => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("disk full");
      }
    },
  });

  const agent = new ReActAgent(
    session,
    async (ctx) => {
      await ctx.session.commit({ type: "turn/end", data: { turn: ctx.turn, reason: { kind: "completed" } } });
    },
    undefined,
    { attachmentReceipts: receipts },
  );

  const r = receipts.issue({ sessionId: "s-commit-fail", kind: "file", attachment: makeFileRef("c") });
  await assert.rejects(
    () => agent.prompt({ requestId: "req-fail", content: [{ type: "attachment", receiptId: r.receiptId }] }),
    /disk full/,
  );

  // 锁定已释放，重试成功
  const retry = await agent.prompt({ requestId: "req-fail", content: [{ type: "attachment", receiptId: r.receiptId }] });
  assert.deepEqual(retry, { accepted: true });

  await agent.stop();
});

test("纯文本路由前置拒绝图片提交且释放锁定，模态未知时放行；超限与重复凭证按预期拒绝", async () => {
  const receipts = new AttachmentReceiptStore();
  let modalities: readonly ("text" | "image")[] | undefined = ["text"];
  const session = new Session({ sessionId: "s-modality", createdAt: 100 });

  const agent = new ReActAgent(
    session,
    async (ctx) => {
      await ctx.session.commit({ type: "turn/end", data: { turn: ctx.turn, reason: { kind: "completed" } } });
    },
    undefined,
    {
      attachmentReceipts: receipts,
      resolveInputModalities: () => modalities,
    },
  );

  const img = receipts.issue({ sessionId: "s-modality", kind: "image", attachment: makeImageRef("d") });
  await assert.rejects(
    () => agent.prompt({ requestId: "req-img-blocked", content: [{ type: "attachment", receiptId: img.receiptId }] }),
    (err: unknown) => err instanceof AgentError && err.code === "attachment/image-unsupported",
  );
  assert.equal(session.seq, 0);

  // 重复 receiptId 拒绝
  await assert.rejects(
    () => agent.prompt({
      requestId: "req-dup",
      content: [
        { type: "attachment", receiptId: img.receiptId },
        { type: "attachment", receiptId: img.receiptId },
      ],
    }),
    (err: unknown) => err instanceof AgentError && err.code === "attachment/receipt-invalid",
  );

  // 单消息附件超 10 个拒绝
  const eleven = Array.from({ length: 11 }, (_, idx) =>
    receipts.issue({
      sessionId: "s-modality",
      kind: "file",
      attachment: makeFileRef(idx.toString(16)),
    }),
  );
  await assert.rejects(
    () => agent.prompt({
      requestId: "req-11",
      content: eleven.map((item) => ({ type: "attachment" as const, receiptId: item.receiptId })),
    }),
    (err: unknown) => err instanceof AgentError && err.code === "attachment/limit-exceeded",
  );

  // 单消息图片总字节超 20 MiB 拒绝
  modalities = ["text", "image"];
  const bigImgs = [
    receipts.issue({ sessionId: "s-modality", kind: "image", attachment: makeImageRef("1", 11 * 1024 * 1024) }),
    receipts.issue({ sessionId: "s-modality", kind: "image", attachment: makeImageRef("2", 10 * 1024 * 1024) }),
  ];
  await assert.rejects(
    () => agent.prompt({
      requestId: "req-21mb",
      content: bigImgs.map((item) => ({ type: "attachment" as const, receiptId: item.receiptId })),
    }),
    (err: unknown) => err instanceof AgentError && err.code === "attachment/limit-exceeded",
  );

  // 模态声明未知（undefined）时放行，且先前被拒绝的 img 凭证锁已释放可再次消费
  modalities = undefined;
  const accepted = await agent.prompt({
    requestId: "req-unknown-ok",
    content: [{ type: "attachment", receiptId: img.receiptId }],
  });
  assert.deepEqual(accepted, { accepted: true });

  await agent.stop();
});

test("含附件队列项支持混合项仅改文本保留附件、拒绝纯附件项编辑、正常 steer/remove，且 HTTP 映射为 400/409", async () => {
  const receipts = new AttachmentReceiptStore();
  const persistence = new MemorySessionPersistence();
  let releaseFirstTurn!: () => void;
  const firstTurnGate = new Promise<void>((resolve) => { releaseFirstTurn = resolve; });
  let turnStarted!: () => void;
  const turnStartedReady = new Promise<void>((resolve) => { turnStarted = resolve; });

  let modalities: readonly ("text" | "image")[] = ["text", "image"];
  const manager = new AgentManager(
    persistence,
    async (ctx) => {
      turnStarted();
      await firstTurnGate;
      await ctx.session.commit({ type: "turn/end", data: { turn: ctx.turn, reason: { kind: "completed" } } });
    },
    {
      attachmentReceipts: receipts,
      resolveInputModalities: () => modalities,
    },
  );
  const commands = new SessionCommandController(manager);
  const app = Fastify();
  registerSessionRoutes(app, "/api/sessions", persistence, commands, manager, () => new SessionDirectory());

  try {
    const createRes = await app.inject({ method: "POST", url: "/api/sessions", payload: {} });
    const sessionId = createRes.json().sessionId as string;

    // 占住第一个 Turn
    await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/messages`,
      payload: { requestId: "req-turn1", content: [{ type: "text", text: "first" }] },
    });
    await turnStartedReady;

    // 入队一个图文混合项（含两段文本与两个附件）
    const rImg = receipts.issue({ sessionId, kind: "image", attachment: makeImageRef("e") });
    const rFile = receipts.issue({ sessionId, kind: "file", attachment: makeFileRef("f") });
    await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/messages`,
      payload: {
        requestId: "req-mixed",
        content: [
          { type: "text", text: "old1" },
          { type: "attachment", receiptId: rImg.receiptId },
          { type: "text", text: "old2" },
          { type: "attachment", receiptId: rFile.receiptId },
        ],
      },
    });

    // 入队一个纯附件项
    const rPure = receipts.issue({ sessionId, kind: "file", attachment: makeFileRef("9") });
    await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/messages`,
      payload: {
        requestId: "req-pure",
        content: [{ type: "attachment", receiptId: rPure.receiptId }],
      },
    });

    const agent = manager.get(sessionId)!;
    const mixedItem = agent.session.inbox.nextTurn.find((item) => item.requestId === "req-mixed")!;
    const pureItem = agent.session.inbox.nextTurn.find((item) => item.requestId === "req-pure")!;

    // 混合项编辑：替换为单条新文本块 + 保留原所有附件块相对顺序
    const editMixedRes = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/inbox/${mixedItem.id}/actions`,
      payload: { operationId: "op-edit-mixed", action: "edit", text: "new text" },
    });
    assert.equal(editMixedRes.statusCode, 202);
    const updatedMixed = agent.session.inbox.nextTurn.find((item) => item.id === mixedItem.id)!;
    assert.equal(updatedMixed.content.length, 3);
    assert.deepEqual(updatedMixed.content[0], { type: "text", text: "new text" });
    assert.equal(updatedMixed.content[1]?.type, "image");
    assert.equal(updatedMixed.content[2]?.type, "file");

    // 纯附件项编辑：HTTP 409 + inbox/edit-unsupported
    const editPureRes = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/inbox/${pureItem.id}/actions`,
      payload: { operationId: "op-edit-pure", action: "edit", text: "try edit" },
    });
    assert.equal(editPureRes.statusCode, 409);
    assert.equal(editPureRes.json().code, "inbox/edit-unsupported");

    // 纯附件项 steer & remove 正常生效
    const steerRes = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/inbox/${pureItem.id}/actions`,
      payload: { operationId: "op-steer-pure", action: "steer" },
    });
    assert.equal(steerRes.statusCode, 202);
    assert.equal(agent.session.inbox.nextStep.some((item) => item.id === pureItem.id), true);

    const removeRes = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/inbox/${pureItem.id}/actions`,
      payload: { operationId: "op-remove-pure", action: "remove" },
    });
    assert.equal(removeRes.statusCode, 202);
    assert.equal(agent.session.inbox.nextStep.some((item) => item.id === pureItem.id), false);

    // 切到纯文本路由，提交图片返回 HTTP 400 + attachment/image-unsupported
    modalities = ["text"];
    const rBlockedImg = receipts.issue({ sessionId, kind: "image", attachment: makeImageRef("8") });
    const blockedRes = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/messages`,
      payload: {
        requestId: "req-http-blocked",
        content: [{ type: "attachment", receiptId: rBlockedImg.receiptId }],
      },
    });
    assert.equal(blockedRes.statusCode, 400);
    assert.equal(blockedRes.json().code, "attachment/image-unsupported");
  } finally {
    releaseFirstTurn();
    await manager.close();
    await app.close();
  }
});
