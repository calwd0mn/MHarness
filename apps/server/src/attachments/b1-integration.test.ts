import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Session } from "@mharness/session/server";
import { buildCompactionSummaryRequest } from "../agent/compaction-summary.ts";
import { selectCompactionPrefix } from "../agent/compaction-selection.ts";
import { createEventSessionApp } from "../app.ts";
import type { ModelMessage } from "../model/adapter.ts";
import type { PreparedModel } from "../model/runtime.ts";
import { estimateSurfaceMessageTokens } from "../model/token-meter.ts";
import { LocalAttachmentStore } from "./store.ts";

function makePng(width = 16, height = 16): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test("B1 端到端集成：欢迎态上传 -> 建会话消费 -> 授权读取 -> Fork 共享无重复副本", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-b1-e2e-"));
  const dbPath = join(dir, "sessions.sqlite");
  const attDir = join(dir, "attachments");
  const prevProvider = process.env.MHARNESS_MODEL_PROVIDER;
  process.env.MHARNESS_MODEL_PROVIDER = "mock";

  const app = await createEventSessionApp(dbPath, false, undefined, {
    attachmentStore: new LocalAttachmentStore({ rootDir: attDir }),
  });

  try {
    await app.ready();

    // 1. 欢迎态上传图片与通用文本文件（无 sessionId）
    const pngBytes = makePng(32, 32);
    const imgUpload = await app.inject({
      method: "POST",
      url: `/api/attachments?filename=${encodeURIComponent("首页截图.png")}`,
      headers: { "content-type": "image/png" },
      payload: pngBytes,
    });
    assert.equal(imgUpload.statusCode, 201);
    const imgBody = imgUpload.json();

    const fileBytes = Buffer.from("第一行\n第二行\n", "utf8");
    const fileUpload = await app.inject({
      method: "POST",
      url: `/api/attachments?filename=${encodeURIComponent("说明.txt")}`,
      headers: { "content-type": "text/plain" },
      payload: fileBytes,
    });
    assert.equal(fileUpload.statusCode, 201);
    const fileBody = fileUpload.json();

    // 2. 惰性创建会话并消费暂存凭证
    const createRes = await app.inject({ method: "POST", url: "/api/sessions", payload: {} });
    assert.equal(createRes.statusCode, 201);
    const sessionId = createRes.json().sessionId as string;

    const promptRes = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/messages`,
      payload: {
        requestId: "req-welcome-1",
        content: [
          { type: "text", text: "请看这两个附件" },
          { type: "attachment", receiptId: imgBody.receiptId },
          { type: "attachment", receiptId: fileBody.receiptId },
        ],
      },
    });
    assert.equal(promptRes.statusCode, 202);

    // 3. 会话作用域授权读取
    const getImg = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/attachments/${encodeURIComponent(imgBody.attachment.attachmentId)}`,
    });
    assert.equal(getImg.statusCode, 200);
    assert.equal(getImg.headers["x-content-type-options"], "nosniff");
    assert.deepEqual(getImg.rawPayload, pngBytes);

    const getFile = await app.inject({
      method: "GET",
      url: `/api/sessions/${sessionId}/attachments/${encodeURIComponent(fileBody.attachment.attachmentId)}`,
    });
    assert.equal(getFile.statusCode, 200);
    assert.match(String(getFile.headers["content-disposition"]), /^attachment;/);
    assert.deepEqual(getFile.rawPayload, fileBytes);

    // 4. 等待首轮 mock Turn 结束后 Fork 子会话，验证共享父会话附件授权且对象目录无重复副本
    for (let i = 0; i < 40; i++) {
      const history = (await app.inject({ method: "GET", url: `/api/sessions/${sessionId}` })).json();
      if (history.records.some((r: { event: { type: string } }) => r.event.type === "turn/end")) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const commands = app.getDecorator<import("../commands.ts").SessionCommandController>("sessionCommands");
    const forkResult = await commands.fork({ sessionId });
    const forkId = forkResult.sessionId;
    assert.ok(forkId && forkId !== sessionId);

    const forkGetImg = await app.inject({
      method: "GET",
      url: `/api/sessions/${forkId}/attachments/${encodeURIComponent(imgBody.attachment.attachmentId)}`,
    });
    assert.equal(forkGetImg.statusCode, 200);
    assert.deepEqual(forkGetImg.rawPayload, pngBytes);

    // 验证内容寻址目录中图片对象仅存在一份
    const imgHex = (imgBody.attachment.attachmentId as string).slice("sha256:".length);
    const objectsInBucket = await readdir(join(attDir, "v1", "objects", imgHex.slice(0, 2)));
    assert.equal(objectsInBucket.filter((name) => name === imgHex).length, 1);
  } finally {
    await app.close();
    if (prevProvider === undefined) delete process.env.MHARNESS_MODEL_PROVIDER;
    else process.env.MHARNESS_MODEL_PROVIDER = prevProvider;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Compaction 摘要请求按 inputModalities 共享双轨投影，折叠后检查点仅含纯文本", () => {
  const session = new Session({ sessionId: "s-cmp-att", createdAt: 100 });
  const imgRef = {
    attachmentId: `sha256:${"a".repeat(64)}`,
    mediaType: "image/png" as const,
    bytes: 64,
    width: 16,
    height: 16,
    name: "old.png",
  };
  const fileRef = {
    attachmentId: `sha256:${"b".repeat(64)}`,
    name: "notes.txt",
    bytes: 120,
    mediaType: "text/plain",
  };

  session.append({
    type: "user/message",
    surfaceOp: "append",
    data: {
      id: "m1",
      role: "user",
      turn: 1,
      requestId: "r1",
      source: { kind: "user" },
      content: [
        { type: "text", text: "旧问题" },
        { type: "image", attachment: imgRef },
        { type: "file", attachment: fileRef },
      ],
    },
  });
  session.append({
    type: "assistant/message",
    surfaceOp: "append",
    data: {
      turn: 1,
      step: 1,
      message: { id: "a1", role: "assistant", source: { provider: "p", model: "m" }, content: [{ type: "text", text: "旧回答" }] },
      finishReason: { kind: "stop" },
      stream: [],
      includeInModelContext: true,
    },
  });
  session.append({
    type: "user/message",
    surfaceOp: "append",
    data: {
      id: "m2",
      role: "user",
      turn: 2,
      requestId: "r2",
      source: { kind: "user" },
      content: [{ type: "text", text: "最新问题" }],
    },
  });

  const dummyPrepared = {
    route: { provider: "p", model: "m" },
    effectiveParams: {},
    inputModalities: ["text"] as const,
    generate: () => { throw new Error("unused"); },
  } as unknown as PreparedModel;

  const selection = selectCompactionPrefix(
    session,
    0,
    (msg) => estimateSurfaceMessageTokens(dummyPrepared, msg, []),
  );
  assert.ok(selection);

  // 视觉路由摘要保留图片、投影文件为 handle
  const visionReq = buildCompactionSummaryRequest(selection, {
    route: { provider: "p", model: "vision" },
    inputModalities: ["text", "image"],
  });
  const visionFirst = visionReq.input.messages[0] as Extract<ModelMessage, { role: "user" }>;
  assert.equal(visionFirst.parts?.some((p) => p.type === "image"), true);
  assert.equal(visionFirst.text.includes("read_attachment"), true);

  // 纯文本路由摘要将历史图片降级为占位文本
  const textReq = buildCompactionSummaryRequest(selection, {
    route: { provider: "p", model: "text-only" },
    inputModalities: ["text"],
  });
  const textFirst = textReq.input.messages[0] as Extract<ModelMessage, { role: "user" }>;
  assert.equal(textFirst.parts?.some((p) => p.type === "image"), false);
  assert.equal(textFirst.text.includes(imgRef.attachmentId), true);
  assert.equal(textFirst.text.includes("read_attachment"), true);
});
