import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { Session } from "@mharness/session/server";
import { ApprovalService } from "../approval/service.ts";
import { runToolBatch } from "../tools/batch.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { createReadAttachmentTool } from "./read-tool.ts";
import { LocalAttachmentStore } from "./store.ts";

function appendAssistantToolCalls(
  session: Session,
  turn: number,
  step: number,
  calls: readonly { id: string; name: string; arguments: string }[],
): void {
  session.append({
    type: "assistant/message",
    surfaceOp: "append",
    data: {
      turn,
      step,
      message: {
        id: `a-${turn}-${step}`,
        role: "assistant",
        source: { provider: "mock", model: "test-model" },
        content: calls.map((call) => ({
          type: "tool-call" as const,
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        })),
      },
      finishReason: { kind: "tool_calls" },
      stream: [],
      includeInModelContext: true,
    },
  });
}

function getLastToolResultText(session: Session): { isError: boolean; text: string } {
  const evt = session.snapshot().events.findLast((e) => e.type === "tool/result");
  assert.ok(evt && evt.type === "tool/result");
  const block = evt.data.message.content[0];
  const firstItem = block.content[0];
  const text = typeof firstItem === "object" && firstItem !== null && "text" in firstItem && typeof firstItem.text === "string"
    ? firstItem.text
    : JSON.stringify(block.content);
  return { isError: block.isError, text };
}

test("read_attachment 免审批注册、支持分段读取 UTF-8、32 KiB 硬截断、二进制识别、越权拒绝与 Fork 继承", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "mharness-read-tool-"));
  const store = new LocalAttachmentStore({ rootDir });
  try {
    const registry = new ToolRegistry();
    const tool = createReadAttachmentTool(store);
    registry.register(tool);

    // 验证治理策略：只读免审批
    const gov = registry.governance("read_attachment");
    assert.ok(gov);
    assert.equal(gov.sideEffect, "read-only");
    assert.equal(gov.approvalPolicy, "allow");

    // 准备 3 个测试对象：多行文本、超长单行文本（> 40 KiB）、含 NUL 的二进制文件
    const multilineText = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join("\n");
    const savedText = await store.putStream(Readable.from([Buffer.from(multilineText, "utf8")]));

    const longLine = "A".repeat(40 * 1024);
    const savedLong = await store.putStream(Readable.from([Buffer.from(longLine, "utf8")]));

    const binaryBytes = Buffer.from([0x89, 0x50, 0x00, 0xff, 0xfe, 0x01]);
    const savedBin = await store.putStream(Readable.from([binaryBytes]));

    const unreferencedBytes = Buffer.from("secret from other session", "utf8");
    const savedOther = await store.putStream(Readable.from([unreferencedBytes]));

    const session = new Session({ sessionId: "s-read-1", createdAt: 100 });
    session.append({ type: "turn/start", data: { turn: 1 } });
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
          { type: "file", attachment: { attachmentId: savedText.attachmentId, name: "lines.txt", bytes: savedText.bytes, mediaType: "text/plain" } },
          { type: "file", attachment: { attachmentId: savedLong.attachmentId, name: "long.txt", bytes: savedLong.bytes, mediaType: "text/plain" } },
          { type: "file", attachment: { attachmentId: savedBin.attachmentId, name: "data.bin", bytes: savedBin.bytes, mediaType: "application/octet-stream" } },
        ],
      },
    });

    const approvals = new ApprovalService();
    const signal = new AbortController().signal;

    // 1. 分段读取 UTF-8 文本（startLine=3, maxLines=4）
    const calls1 = [{ id: "c1", name: "read_attachment", arguments: JSON.stringify({ attachmentId: savedText.attachmentId, startLine: 3, maxLines: 4 }) }];
    appendAssistantToolCalls(session, 1, 1, calls1);
    const out1 = await runToolBatch(session, registry, approvals, { turn: 1, step: 1 }, calls1, signal);
    assert.equal(out1.kind, "completed");
    const res1 = getLastToolResultText(session);
    assert.equal(res1.isError, false);
    const parsed1 = JSON.parse(res1.text);
    assert.equal(parsed1.isText, true);
    assert.equal(parsed1.totalLines, 10);
    assert.equal(parsed1.returnedStartLine, 3);
    assert.equal(parsed1.returnedEndLine, 6);
    assert.equal(parsed1.truncated, false);
    assert.equal(parsed1.content, "line-3\nline-4\nline-5\nline-6");

    // 2. 超长单行触发 32 KiB 硬上限截断
    const calls2 = [{ id: "c2", name: "read_attachment", arguments: JSON.stringify({ attachmentId: savedLong.attachmentId }) }];
    appendAssistantToolCalls(session, 1, 2, calls2);
    await runToolBatch(session, registry, approvals, { turn: 1, step: 2 }, calls2, signal);
    const res2 = getLastToolResultText(session);
    assert.equal(res2.isError, false);
    const parsed2 = JSON.parse(res2.text);
    assert.equal(parsed2.isText, true);
    assert.equal(parsed2.truncated, true);
    assert.ok(Buffer.byteLength(parsed2.content, "utf8") <= 32 * 1024);

    // 3. 二进制文件返回 isText: false
    const calls3 = [{ id: "c3", name: "read_attachment", arguments: JSON.stringify({ attachmentId: savedBin.attachmentId }) }];
    appendAssistantToolCalls(session, 1, 3, calls3);
    await runToolBatch(session, registry, approvals, { turn: 1, step: 3 }, calls3, signal);
    const res3 = getLastToolResultText(session);
    assert.equal(res3.isError, false);
    const parsed3 = JSON.parse(res3.text);
    assert.equal(parsed3.isText, false);
    assert.equal(parsed3.name, "data.bin");
    assert.equal(parsed3.bytes, savedBin.bytes);
    assert.equal(typeof parsed3.message, "string");

    // 4. 非法 attachmentId 与未授权 attachmentId 均返回错误
    const calls4 = [
      { id: "c4", name: "read_attachment", arguments: JSON.stringify({ attachmentId: "../etc/passwd" }) },
      { id: "c5", name: "read_attachment", arguments: JSON.stringify({ attachmentId: savedOther.attachmentId }) },
    ];
    appendAssistantToolCalls(session, 1, 4, calls4);
    await runToolBatch(session, registry, approvals, { turn: 1, step: 4 }, calls4, signal);
    const toolResults = session.snapshot().events.filter((e) => e.type === "tool/result").slice(-2);
    assert.equal(toolResults.length, 2);
    assert.equal(toolResults[0]!.type === "tool/result" && toolResults[0]!.data.message.content[0].isError, true);
    assert.equal(toolResults[1]!.type === "tool/result" && toolResults[1]!.data.message.content[0].isError, true);

    // 5. Fork 子会话继承父会话附件读取权限
    const childSession = new Session(
      { sessionId: "s-read-child", createdAt: 200, isSeeded: true, parentSession: "s-read-1" },
      { seed: { kind: "fork", events: session.snapshot().events } },
    );
    childSession.append({ type: "turn/start", data: { turn: 2 } });
    const calls6 = [{ id: "c6", name: "read_attachment", arguments: JSON.stringify({ attachmentId: savedText.attachmentId, startLine: 1, maxLines: 2 }) }];
    appendAssistantToolCalls(childSession, 2, 1, calls6);
    await runToolBatch(childSession, registry, approvals, { turn: 2, step: 1 }, calls6, signal);
    const resChild = getLastToolResultText(childSession);
    assert.equal(resChild.isError, false);
    assert.equal(JSON.parse(resChild.text).content, "line-1\nline-2");

    // 6. M1 回归：多行长文本触发 32 KiB 截断时 returnedEndLine 与实际返回行严格一致，翻页不丢行
    const manyLines = Array.from({ length: 100 }, (_, i) => `L${String(i + 1).padStart(3, "0")}-${"x".repeat(1000)}`);
    const savedMany = await store.putStream(Readable.from([Buffer.from(manyLines.join("\n"), "utf8")]));
    const pageSession = new Session({ sessionId: "s-read-page", createdAt: 300 });
    pageSession.append({ type: "turn/start", data: { turn: 1 } });
    pageSession.append({
      type: "user/message",
      surfaceOp: "append",
      data: {
        id: "mp1",
        role: "user",
        turn: 1,
        requestId: "rp1",
        source: { kind: "user" },
        content: [{ type: "file", attachment: { attachmentId: savedMany.attachmentId, name: "many.txt", bytes: savedMany.bytes, mediaType: "text/plain" } }],
      },
    });
    const pageCalls1 = [{ id: "cp1", name: "read_attachment", arguments: JSON.stringify({ attachmentId: savedMany.attachmentId, startLine: 1, maxLines: 100 }) }];
    appendAssistantToolCalls(pageSession, 1, 1, pageCalls1);
    await runToolBatch(pageSession, registry, approvals, { turn: 1, step: 1 }, pageCalls1, signal);
    const page1 = JSON.parse(getLastToolResultText(pageSession).text);
    assert.equal(page1.isText, true);
    assert.equal(page1.truncated, true);
    assert.ok(page1.returnedEndLine < 100, `期望 returnedEndLine < 100，实际为 ${page1.returnedEndLine}`);
    const page1Lines = (page1.content as string).split("\n");
    assert.equal(page1Lines.length, page1.returnedEndLine - page1.returnedStartLine + 1);
    assert.equal(page1Lines.at(-1), manyLines[page1.returnedEndLine - 1]);

    // 翻页从 returnedEndLine + 1 开始，无缝衔接不丢行
    const nextStart = page1.returnedEndLine + 1;
    const pageCalls2 = [{ id: "cp2", name: "read_attachment", arguments: JSON.stringify({ attachmentId: savedMany.attachmentId, startLine: nextStart, maxLines: 5 }) }];
    appendAssistantToolCalls(pageSession, 1, 2, pageCalls2);
    await runToolBatch(pageSession, registry, approvals, { turn: 1, step: 2 }, pageCalls2, signal);
    const page2 = JSON.parse(getLastToolResultText(pageSession).text);
    assert.equal(page2.returnedStartLine, nextStart);
    assert.equal((page2.content as string).split("\n")[0], manyLines[nextStart - 1]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
