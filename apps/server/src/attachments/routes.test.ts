import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { MemorySessionPersistence, Session } from "@mharness/session/server";
import { AttachmentReceiptStore } from "./receipts.ts";
import { registerAttachmentRoutes } from "./routes.ts";
import { LocalAttachmentStore } from "./store.ts";

function makePngWithSize(width: number, height: number, totalBytes: number): Buffer {
  const buf = Buffer.alloc(Math.max(24, totalBytes), 0x00);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

async function withAttachmentApp(
  run: (ctx: {
    app: ReturnType<typeof Fastify>;
    store: LocalAttachmentStore;
    receipts: AttachmentReceiptStore;
    persistence: MemorySessionPersistence;
    hotSessions: Map<string, Session>;
    rootDir: string;
  }) => Promise<void>,
  limits?: { maxImageBytes?: number; maxFileBytes?: number },
): Promise<void> {
  const rootDir = await mkdtemp(join(tmpdir(), "mharness-att-routes-"));
  const app = Fastify();
  const store = new LocalAttachmentStore({ rootDir });
  const receipts = new AttachmentReceiptStore();
  const persistence = new MemorySessionPersistence();
  const hotSessions = new Map<string, Session>();

  registerAttachmentRoutes(app, {
    store,
    receipts,
    persistence,
    getHotSession: (sessionId) => hotSessions.get(sessionId),
    maxImageBytes: limits?.maxImageBytes,
    maxFileBytes: limits?.maxFileBytes,
  });

  try {
    await run({ app, store, receipts, persistence, hotSessions, rootDir });
  } finally {
    await app.close();
    await rm(rootDir, { recursive: true, force: true });
  }
}

test("POST /api/attachments 支持超过 2 MiB 图片、中文文件名与 0 字节通用文件流式上传", async () => {
  await withAttachmentApp(async ({ app }) => {
    // > 2 MiB 合法 PNG，验证突破 Fastify 默认 1 MiB bodyLimit
    const bigPng = makePngWithSize(640, 480, 2 * 1024 * 1024 + 128);
    const pngRes = await app.inject({
      method: "POST",
      url: `/api/attachments?filename=${encodeURIComponent("测试截图.png")}`,
      headers: { "content-type": "image/png" },
      payload: bigPng,
    });
    assert.equal(pngRes.statusCode, 201);
    const pngBody = pngRes.json();
    assert.equal(pngBody.kind, "image");
    assert.equal(typeof pngBody.receiptId, "string");
    assert.equal(pngBody.attachment.width, 640);
    assert.equal(pngBody.attachment.height, 480);
    assert.equal(pngBody.attachment.bytes, bigPng.byteLength);
    assert.equal(pngBody.attachment.name, "测试截图.png");

    // 0 字节通用文件 + x-attachment-filename 编码头
    const emptyRes = await app.inject({
      method: "POST",
      url: "/api/attachments",
      headers: {
        "content-type": "text/plain",
        "x-attachment-filename": encodeURIComponent("空笔记.txt"),
      },
      payload: Buffer.alloc(0),
    });
    assert.equal(emptyRes.statusCode, 201);
    const emptyBody = emptyRes.json();
    assert.equal(emptyBody.kind, "file");
    assert.equal(emptyBody.attachment.bytes, 0);
    assert.equal(emptyBody.attachment.name, "空笔记.txt");
  });
});

test("POST /api/attachments 拒绝超限文件、SVG 与伪造 PNG 头且不签发 receiptId", async () => {
  await withAttachmentApp(async ({ app }) => {
    // SVG 拒绝
    const svgRes = await app.inject({
      method: "POST",
      url: "/api/attachments?filename=icon.svg",
      headers: { "content-type": "image/svg+xml" },
      payload: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
    });
    assert.equal(svgRes.statusCode, 400);
    assert.equal(svgRes.headers.connection, "close");
    assert.equal(svgRes.json().error.code, "attachment/invalid-image");
    assert.equal(svgRes.json().receiptId, undefined);

    // 伪造 PNG 头拒绝
    const fakePngRes = await app.inject({
      method: "POST",
      url: "/api/attachments?filename=fake.png",
      headers: { "content-type": "image/png" },
      payload: Buffer.from("plain text pretending to be png"),
    });
    assert.equal(fakePngRes.statusCode, 400);
    assert.equal(fakePngRes.json().error.code, "attachment/invalid-image");

    // 超出配置大小上限拒绝
    const tooLargeRes = await app.inject({
      method: "POST",
      url: "/api/attachments?filename=big.bin",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.alloc(2048, 0x55),
    });
    assert.equal(tooLargeRes.statusCode, 413);
    assert.equal(tooLargeRes.headers.connection, "close");
    assert.equal(tooLargeRes.json().error.code, "attachment/too-large");
  }, { maxImageBytes: 512, maxFileBytes: 1024 });
});

test("GET /api/sessions/:sessionId/attachments/:attachmentId 校验热/冷会话、待发队列与 Fork 继承授权", async () => {
  await withAttachmentApp(async ({ app, persistence, hotSessions }) => {
    // 上传图片与通用文件
    const pngBytes = makePngWithSize(32, 32, 64);
    const pngUpload = (await app.inject({
      method: "POST",
      url: "/api/attachments?filename=pic.png",
      headers: { "content-type": "image/png" },
      payload: pngBytes,
    })).json();

    const fileBytes = Buffer.from("hello file body", "utf8");
    const fileUpload = (await app.inject({
      method: "POST",
      url: "/api/attachments?filename=notes.txt",
      headers: { "content-type": "text/plain" },
      payload: fileBytes,
    })).json();

    // 1. 热会话（待发队列引用）命中
    const hotSession = new Session({ sessionId: "hot-1", createdAt: 100 });
    hotSession.append({
      type: "agent/inbox/spliced",
      data: {
        kind: "enqueue",
        item: {
          id: "i1",
          requestId: "r1",
          content: [{ type: "file", attachment: fileUpload.attachment }],
        },
      },
    });
    hotSessions.set("hot-1", hotSession);

    const hotRes = await app.inject({
      method: "GET",
      url: `/api/sessions/hot-1/attachments/${encodeURIComponent(fileUpload.attachment.attachmentId)}`,
    });
    assert.equal(hotRes.statusCode, 200);
    assert.equal(hotRes.headers["x-content-type-options"], "nosniff");
    assert.match(String(hotRes.headers["content-disposition"]), /^attachment;/);
    assert.deepEqual(hotRes.rawPayload, fileBytes);

    // 2. 冷会话 + Fork 继承前缀命中
    const parentHandle = await persistence.create({ sessionId: "parent-1", createdAt: 100 });
    const parentSession = new Session({ sessionId: "parent-1", createdAt: 100 });
    const parentMsg = parentSession.append({
      type: "user/message",
      surfaceOp: "append",
      data: {
        id: "m1",
        role: "user",
        turn: 1,
        requestId: "r1",
        source: { kind: "user" },
        content: [{ type: "image", attachment: pngUpload.attachment }],
      },
    });
    await parentHandle.append([parentMsg]);
    await parentHandle.close();

    const childSession = new Session(
      { sessionId: "child-1", createdAt: 200, isSeeded: true, parentSession: "parent-1" },
      { seed: { kind: "fork", events: [parentMsg] } },
    );
    const childHandle = await persistence.create(
      childSession.header,
      { inheritedEventCount: childSession.inheritedEventCount },
    );
    await childHandle.append(childSession.snapshot().events);
    await childHandle.close();

    const forkRes = await app.inject({
      method: "GET",
      url: `/api/sessions/child-1/attachments/${encodeURIComponent(pngUpload.attachment.attachmentId)}`,
    });
    assert.equal(forkRes.statusCode, 200);
    assert.equal(forkRes.headers["x-content-type-options"], "nosniff");
    assert.equal(forkRes.headers["content-type"], "image/png");
    assert.deepEqual(forkRes.rawPayload, pngBytes);

    // 3. 跨会话与未提交暂存对象返回 404
    const crossRes = await app.inject({
      method: "GET",
      url: `/api/sessions/hot-1/attachments/${encodeURIComponent(pngUpload.attachment.attachmentId)}`,
    });
    assert.equal(crossRes.statusCode, 404);

    const missingSessionRes = await app.inject({
      method: "GET",
      url: `/api/sessions/non-existent/attachments/${encodeURIComponent(pngUpload.attachment.attachmentId)}`,
    });
    assert.equal(missingSessionRes.statusCode, 404);
  });
});

test("M2/M3/m2/m3 回归：伪造图片不落盘、同长度篡改返回 500、超长 Content-Type 降级且超大 Content-Length 返回统一 413", async () => {
  await withAttachmentApp(async ({ app, hotSessions, rootDir }) => {
    // M2：上传 SVG 与伪造 PNG 拒绝后，v1/objects/ 中不产生任何文件
    const fakeRes = await app.inject({
      method: "POST",
      url: "/api/attachments?filename=fake.png",
      headers: { "content-type": "image/png" },
      payload: Buffer.from("not a real png payload"),
    });
    assert.equal(fakeRes.statusCode, 400);
    assert.equal(fakeRes.json().error.code, "attachment/invalid-image");
    const bucketsAfterFake = await readdir(join(rootDir, "v1", "objects")).catch(() => []);
    assert.deepEqual(bucketsAfterFake, []);

    // m2：超长非法 Content-Type 回退 undefined，不触发 500
    const longMimeRes = await app.inject({
      method: "POST",
      url: "/api/attachments?filename=note.bin",
      headers: { "content-type": `application/${"x".repeat(300)}` },
      payload: Buffer.from("hello"),
    });
    assert.equal(longMimeRes.statusCode, 201);
    assert.equal(longMimeRes.json().attachment.mediaType, undefined);

    // m3：超过路由 bodyLimit 的超大负载统一归一化为 413 attachment/too-large
    const hugeRes = await app.inject({
      method: "POST",
      url: "/api/attachments?filename=huge.bin",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.alloc(100 * 1024, 0x42),
    });
    assert.equal(hugeRes.statusCode, 413);
    assert.equal(hugeRes.json().error.code, "attachment/too-large");

    // M3：同长度篡改磁盘对象字节后 GET 必须在发响应头前返回 500 attachment/integrity-failed
    const original = Buffer.from("valid-content-1234", "utf8");
    const uploaded = (await app.inject({
      method: "POST",
      url: "/api/attachments?filename=check.txt",
      headers: { "content-type": "text/plain" },
      payload: original,
    })).json();
    const s = new Session({ sessionId: "s-tamper", createdAt: 100 });
    s.append({
      type: "agent/inbox/spliced",
      data: {
        kind: "enqueue",
        item: {
          id: "i1",
          requestId: "r1",
          content: [{ type: "file", attachment: uploaded.attachment }],
        },
      },
    });
    hotSessions.set("s-tamper", s);

    const hex = (uploaded.attachment.attachmentId as string).slice("sha256:".length);
    await writeFile(join(rootDir, "v1", "objects", hex.slice(0, 2), hex), Buffer.from("TAMPERED-BYTE-1234", "utf8"));

    const tamperedRes = await app.inject({
      method: "GET",
      url: `/api/sessions/s-tamper/attachments/${encodeURIComponent(uploaded.attachment.attachmentId)}`,
    });
    assert.equal(tamperedRes.statusCode, 500);
    assert.equal(tamperedRes.json().error.code, "attachment/integrity-failed");
  }, { maxImageBytes: 512, maxFileBytes: 1024 });
});
