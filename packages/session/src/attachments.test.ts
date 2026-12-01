import assert from "node:assert/strict";
import test from "node:test";
import { attachmentErrorCodeSchema } from "./api/contracts.ts";
import { promptRequestSchema } from "./api/prompt.ts";
import { sessionEventSchema } from "./events.ts";
import {
  collectReferencedAttachmentIds,
  collectReferencedAttachments,
  exportSessionJsonlLines,
  MemorySessionPersistence,
} from "./server.ts";

const validIdA = `sha256:${"a".repeat(64)}`;
const validIdB = `sha256:${"b".repeat(64)}`;
const validIdC = `sha256:${"c".repeat(64)}`;

test("双轨附件块校验合法 ImageBlock 与 FileBlock 并拒绝路径穿越、控制字符、非法 ID 与 SVG", () => {
  const validEvent = sessionEventSchema.safeParse({
    seq: 0,
    time: 100,
    type: "user/message",
    surfaceOp: "append",
    data: {
      id: "m1",
      role: "user",
      turn: 1,
      requestId: "r1",
      source: { kind: "user" },
      content: [
        { type: "text", text: "看看这张图和附件" },
        {
          type: "image",
          attachment: {
            attachmentId: validIdA,
            mediaType: "image/png",
            bytes: 128,
            width: 16,
            height: 16,
            name: "shot.png",
          },
        },
        {
          type: "file",
          attachment: {
            attachmentId: validIdB,
            name: "notes.txt",
            bytes: 42,
            mediaType: "text/plain",
          },
        },
      ],
    },
  });
  assert.equal(validEvent.success, true);

  // 拒绝路径分隔符与穿越
  for (const badName of ["../secret.txt", "a/b.txt", "a\\b.txt", "..", ".", "bad\u0000name.txt", "line\nbreak.txt"]) {
    const res = sessionEventSchema.safeParse({
      seq: 0,
      time: 100,
      type: "user/message",
      surfaceOp: "append",
      data: {
        id: "m1",
        role: "user",
        turn: 1,
        requestId: "r1",
        source: { kind: "user" },
        content: [{ type: "file", attachment: { attachmentId: validIdA, name: badName, bytes: 10 } }],
      },
    });
    assert.equal(res.success, false, `应拒绝非法文件名: ${JSON.stringify(badName)}`);
  }

  // 拒绝非 sha256:<64hex>
  for (const badId of ["sha256:1234", "md5:" + "a".repeat(32), "sha256:" + "A".repeat(64), "../etc/passwd"]) {
    const res = sessionEventSchema.safeParse({
      seq: 0,
      time: 100,
      type: "user/message",
      surfaceOp: "append",
      data: {
        id: "m1",
        role: "user",
        turn: 1,
        requestId: "r1",
        source: { kind: "user" },
        content: [{ type: "file", attachment: { attachmentId: badId, name: "a.txt", bytes: 1 } }],
      },
    });
    assert.equal(res.success, false, `应拒绝非法 attachmentId: ${badId}`);
  }

  // 拒绝 SVG MIME 与内联 data 字段
  const svgRes = sessionEventSchema.safeParse({
    seq: 0,
    time: 100,
    type: "user/message",
    surfaceOp: "append",
    data: {
      id: "m1",
      role: "user",
      turn: 1,
      requestId: "r1",
      source: { kind: "user" },
      content: [{
        type: "image",
        attachment: {
          attachmentId: validIdA,
          mediaType: "image/svg+xml",
          bytes: 128,
          width: 16,
          height: 16,
        },
      }],
    },
  });
  assert.equal(svgRes.success, false);

  const inlineBase64Res = sessionEventSchema.safeParse({
    seq: 0,
    time: 100,
    type: "user/message",
    surfaceOp: "append",
    data: {
      id: "m1",
      role: "user",
      turn: 1,
      requestId: "r1",
      source: { kind: "user" },
      content: [{
        type: "image",
        data: "iVBORw0KGgo=",
        attachment: {
          attachmentId: validIdA,
          mediaType: "image/png",
          bytes: 128,
          width: 16,
          height: 16,
        },
      }],
    },
  });
  assert.equal(inlineBase64Res.success, false);
});

test("compact 来源的 user/message 仍仅接受纯文本块，且旧纯文本日志与 JSONL 导出兼容", async () => {
  const compactWithImage = sessionEventSchema.safeParse({
    seq: 2,
    time: 200,
    type: "user/message",
    surfaceOp: { op: "replace", start: 0, end: 1 },
    sourceEventSeqs: [0, 1],
    data: {
      id: "c1",
      role: "user",
      source: { kind: "compact", compactionId: "cmp-1" },
      content: [{
        type: "image",
        attachment: {
          attachmentId: validIdA,
          mediaType: "image/png",
          bytes: 128,
          width: 16,
          height: 16,
        },
      }],
    },
  });
  assert.equal(compactWithImage.success, false);

  const persistence = new MemorySessionPersistence();
  const handle = await persistence.create({ sessionId: "session-legacy", createdAt: 100 });
  const legacyTextEvent = sessionEventSchema.parse({
    seq: 0,
    time: 100,
    type: "user/message",
    surfaceOp: "append",
    data: {
      id: "m0",
      role: "user",
      turn: 1,
      requestId: "r0",
      source: { kind: "user" },
      content: [{ type: "text", text: "legacy plain text" }],
    },
  });
  await handle.append([legacyTextEvent]);
  const lines: string[] = [];
  for await (const line of exportSessionJsonlLines(handle)) {
    lines.push(line);
  }
  await handle.close();
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /legacy plain text/);
});

test("promptRequestSchema 接受纯文本、纯附件与图文混合，拒绝空数组与纯空白文本", () => {
  assert.equal(promptRequestSchema.safeParse({
    requestId: "r1",
    content: [{ type: "text", text: "hello" }],
  }).success, true);

  assert.equal(promptRequestSchema.safeParse({
    requestId: "r2",
    content: [{ type: "attachment", receiptId: "rcpt-1" }],
  }).success, true);

  assert.equal(promptRequestSchema.safeParse({
    requestId: "r3",
    content: [
      { type: "text", text: "   " },
      { type: "attachment", receiptId: "rcpt-1" },
    ],
  }).success, true);

  assert.equal(promptRequestSchema.safeParse({
    requestId: "r4",
    content: [{ type: "text", text: "   \n\t  " }],
  }).success, false);

  assert.equal(promptRequestSchema.safeParse({
    requestId: "r5",
    content: [],
  }).success, false);
});

test("collectReferencedAttachmentIds 与 collectReferencedAttachments 覆盖已提交消息、继承前缀与待发队列引用", () => {
  const inheritedMsg = sessionEventSchema.parse({
    seq: 0,
    time: 100,
    type: "user/message",
    surfaceOp: "append",
    data: {
      id: "m0",
      role: "user",
      turn: 1,
      requestId: "r0",
      source: { kind: "user" },
      content: [{
        type: "image",
        attachment: {
          attachmentId: validIdA,
          mediaType: "image/jpeg",
          bytes: 256,
          width: 32,
          height: 32,
          name: "inherited.jpg",
        },
      }],
    },
  });
  const endSeed = sessionEventSchema.parse({
    seq: 1,
    time: 101,
    type: "session/end-seed",
    data: { inherited: true },
  });
  const enqueueEvt = sessionEventSchema.parse({
    seq: 2,
    time: 102,
    type: "agent/inbox/spliced",
    data: {
      kind: "enqueue",
      item: {
        id: "i1",
        requestId: "r1",
        content: [{ type: "file", attachment: { attachmentId: validIdB, name: "a.txt", bytes: 1 } }],
      },
    },
  });
  const editEvt = sessionEventSchema.parse({
    seq: 3,
    time: 103,
    type: "agent/inbox/spliced",
    data: {
      kind: "edit",
      operationId: "op1",
      itemId: "i1",
      content: [
        { type: "text", text: "updated" },
        { type: "file", attachment: { attachmentId: validIdC, name: "b.txt", bytes: 2, mediaType: "text/plain" } },
      ],
    },
  });

  const ids = collectReferencedAttachmentIds([inheritedMsg, endSeed, enqueueEvt, editEvt]);
  assert.equal(ids.has(validIdA), true);
  assert.equal(ids.has(validIdB), true);
  assert.equal(ids.has(validIdC), true);
  assert.equal(ids.size, 3);

  const refs = collectReferencedAttachments([inheritedMsg, endSeed, enqueueEvt, editEvt]);
  assert.equal(refs.get(validIdA)?.kind, "image");
  assert.equal(refs.get(validIdA)?.ref.name, "inherited.jpg");
  assert.equal(refs.get(validIdB)?.kind, "file");
  assert.equal(refs.get(validIdC)?.ref.mediaType, "text/plain");
});

test("attachmentErrorCodeSchema 覆盖服务端路由返回的全部附件错误码", () => {
  for (const code of [
    "attachment/invalid-session",
    "attachment/invalid-body",
    "attachment/integrity-failed",
  ]) {
    assert.equal(attachmentErrorCodeSchema.safeParse(code).success, true, `应包含错误码 ${code}`);
  }
});
