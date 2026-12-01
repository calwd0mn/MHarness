import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEvent } from "./events.ts";
import {
  exportSessionJsonl,
  exportSessionJsonlLines,
  formatSessionJsonlEvent,
  formatSessionJsonlHeader,
  importSessionJsonl,
  parseSessionJsonl,
} from "./jsonl.ts";
import { MemorySessionPersistence } from "./memory-persistence.ts";
import type { SessionHandle } from "./persistence.ts";
import { Session, type SessionHeader } from "./session.ts";

function buildForkedRichSession(): Session {
  const parentHeader: SessionHeader = { sessionId: "parent-1", createdAt: 1_000 };
  const parent = new Session(parentHeader);
  parent.append({ type: "turn/start", time: 1_001, data: { turn: 1 } });
  parent.append({
    type: "user/message",
    time: 1_002,
    surfaceOp: "append",
    data: {
      id: "u-1",
      role: "user",
      source: { kind: "user" },
      turn: 1,
      requestId: "req-1",
      content: [{ type: "text", text: "read the file" }],
    },
  });
  parent.append({ type: "step/start", time: 1_003, data: { turn: 1, step: 1 } });
  parent.append({
    type: "assistant/message",
    time: 1_004,
    surfaceOp: "append",
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "a-1",
        role: "assistant",
        source: { provider: "openai", model: "gpt-4o" },
        content: [{ type: "tool-call", id: "call-1", name: "read_file", arguments: "{\"path\":\"a.txt\"}" }],
      },
      finishReason: { kind: "tool_calls" },
      stream: [],
      includeInModelContext: true,
    },
  });
  const call1 = parent.append({
    type: "tool/call",
    time: 1_005,
    data: { turn: 1, step: 1, callId: "call-1", name: "read_file", arguments: "{\"path\":\"a.txt\"}" },
  });
  parent.append({
    type: "tool/result",
    time: 1_006,
    surfaceOp: "append",
    sourceEventSeqs: [call1.seq],
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "tr-1",
        role: "user",
        source: { kind: "tool", callId: "call-1" },
        content: [{
          type: "tool-result",
          toolCallId: "call-1",
          isError: false,
          content: [{ type: "text", text: "parent file body" }],
        }],
      },
    },
  });
  parent.append({ type: "step/end", time: 1_007, data: { turn: 1, step: 1 } });
  parent.append({ type: "turn/end", time: 1_008, data: { turn: 1, reason: { kind: "completed" } } });

  const childHeader: SessionHeader = {
    sessionId: "child-1",
    createdAt: 2_000,
    isSeeded: true,
    parentSession: "parent-1",
  };
  const child = new Session(childHeader, {
    seed: { kind: "fork", events: parent.snapshot().events },
  });

  child.append({ type: "turn/start", time: 2_001, data: { turn: 2 } });
  child.append({
    type: "user/message",
    time: 2_002,
    surfaceOp: "append",
    data: {
      id: "u-2",
      role: "user",
      source: { kind: "user" },
      turn: 2,
      requestId: "req-2",
      content: [{ type: "text", text: "read second file" }],
    },
  });
  child.append({ type: "step/start", time: 2_003, data: { turn: 2, step: 1 } });
  child.append({
    type: "assistant/message",
    time: 2_004,
    surfaceOp: "append",
    data: {
      turn: 2,
      step: 1,
      message: {
        id: "a-2",
        role: "assistant",
        source: { provider: "openai", model: "gpt-4o" },
        content: [{ type: "tool-call", id: "call-2", name: "read_file", arguments: "{\"path\":\"b.txt\"}" }],
      },
      finishReason: { kind: "tool_calls" },
      stream: [],
      includeInModelContext: true,
    },
  });
  const call2 = child.append({
    type: "tool/call",
    time: 2_005,
    data: { turn: 2, step: 1, callId: "call-2", name: "read_file", arguments: "{\"path\":\"b.txt\"}" },
  });
  const tr2 = child.append({
    type: "tool/result",
    time: 2_006,
    surfaceOp: "append",
    sourceEventSeqs: [call2.seq],
    data: {
      turn: 2,
      step: 1,
      message: {
        id: "tr-2",
        role: "user",
        source: { kind: "tool", callId: "call-2" },
        content: [{
          type: "tool-result",
          toolCallId: "call-2",
          isError: false,
          content: [{ type: "text", text: "very long output to prune" }],
        }],
      },
    },
  });

  // 成对 compaction/prune + 替换 tool/result
  child.appendBatch(() => [
    {
      type: "compaction/prune",
      time: 2_007,
      data: { shadowedSeq: tr2.seq, beforeTokens: 512 },
    },
    {
      type: "tool/result",
      time: 2_007,
      surfaceOp: { op: "replace", start: tr2.seq, end: tr2.seq },
      sourceEventSeqs: [tr2.seq],
      data: {
        ...tr2.data,
        message: {
          ...tr2.data.message,
          content: [{
            type: "tool-result",
            toolCallId: "call-2",
            isError: false,
            content: [{ type: "text", text: "[pruned]" }],
          }],
        },
      },
    },
  ]);

  // compaction/start + compaction/summary + compact user/message checkpoint + compaction/end
  child.append({
    type: "compaction/start",
    time: 2_008,
    data: { compactionId: "cmp-1", turn: 2 },
  });
  const surfaceBeforeSummary = child.deriveSurfaceNodes();
  // 替换继承前缀的 3 个 surface 节点：u-1 (seq 1), a-1 (seq 3), tr-1 (seq 5)
  const prefixToCompact = surfaceBeforeSummary.slice(0, 3);
  const startSeq = prefixToCompact[0]!.seq;
  const endSeq = prefixToCompact.at(-1)!.seq;
  const shadowedSeqs = prefixToCompact.map((node) => node.seq);

  child.appendBatch(() => [
    {
      type: "compaction/summary",
      time: 2_009,
      data: {
        compactionId: "cmp-1",
        summary: "Summary of turn 1",
        shadowedRange: { start: startSeq, end: endSeq },
        shadowedSeqs,
        route: { provider: "openai", model: "gpt-4o-mini" },
        usage: { inputTokens: 100, outputTokens: 20 },
      },
    },
    {
      type: "user/message",
      time: 2_009,
      surfaceOp: { op: "replace", start: startSeq, end: endSeq },
      sourceEventSeqs: shadowedSeqs,
      data: {
        id: "cmp-msg-1",
        role: "user",
        source: { kind: "compact", compactionId: "cmp-1" },
        content: [{ type: "text", text: "Summary of turn 1" }],
      },
    },
    {
      type: "compaction/end",
      time: 2_009,
      data: { compactionId: "cmp-1", turn: 2, status: "succeeded" },
    },
  ]);

  child.append({ type: "step/end", time: 2_010, data: { turn: 2, step: 1 } });
  child.append({ type: "turn/end", time: 2_011, data: { turn: 2, reason: { kind: "completed" } } });
  return child;
}

test("包含分支继承、工具修剪与摘要替换的会话 JSONL 无损往返", async () => {
  const original = buildForkedRichSession();
  const originalEvents = original.snapshot().events;

  const source = new MemorySessionPersistence();
  const writeHandle = await source.create(original.header, {
    inheritedEventCount: original.inheritedEventCount,
  });
  await writeHandle.append(originalEvents);
  await writeHandle.close();

  const readHandle = await source.open(original.header.sessionId, "read");
  assert.ok(readHandle);
  const jsonl = await exportSessionJsonl(readHandle);
  await readHandle.close();

  assert.ok(jsonl.endsWith("\n"));
  const lines = jsonl.slice(0, -1).split("\n");
  assert.equal(lines.length, 1 + originalEvents.length);
  assert.deepEqual(JSON.parse(lines[0]!), {
    type: "session/header",
    version: 1,
    header: original.header,
    inheritedEventCount: original.inheritedEventCount,
  });

  const target = new MemorySessionPersistence();
  const importedStat = await importSessionJsonl(target, jsonl);
  assert.deepEqual(importedStat.header, original.header);
  assert.equal(importedStat.inheritedEventCount, original.inheritedEventCount);
  assert.equal(importedStat.eventCount, originalEvents.length);

  const importedHandle = await target.open(original.header.sessionId, "read");
  assert.ok(importedHandle);
  const importedEvents = await importedHandle.read();
  await importedHandle.close();

  assert.deepEqual(importedEvents, originalEvents);

  const reconstructed = new Session(importedStat.header, {
    seed: {
      kind: "restore",
      events: importedEvents,
      inheritedEventCount: importedStat.inheritedEventCount,
    },
  });
  assert.deepEqual(reconstructed.header, original.header);
  assert.equal(reconstructed.inheritedEventCount, original.inheritedEventCount);
  assert.deepEqual(reconstructed.deriveSurfaceNodes(), original.deriveSurfaceNodes());
});

test("空会话 JSONL 无损往返（仅首行 header）", async () => {
  const header: SessionHeader = { sessionId: "empty-1", createdAt: 5_000 };
  const source = new MemorySessionPersistence();
  const writeHandle = await source.create(header);
  await writeHandle.flush();
  await writeHandle.close();

  const readHandle = await source.open(header.sessionId, "read");
  assert.ok(readHandle);
  const jsonl = await exportSessionJsonl(readHandle);
  await readHandle.close();

  assert.equal(jsonl, formatSessionJsonlHeader(header, 0));

  const target = new MemorySessionPersistence();
  const snapshot = await importSessionJsonl(target, jsonl);
  assert.deepEqual(snapshot.header, header);
  assert.equal(snapshot.inheritedEventCount, 0);
  assert.equal(snapshot.eventCount, 0);

  const importedHandle = await target.open(header.sessionId, "read");
  assert.ok(importedHandle);
  assert.deepEqual(await importedHandle.read(), []);
  await importedHandle.close();
});

test("exportSessionJsonlLines 支持 totalEvents 分批读取（含尾批）与省略 totalEvents 的整段切片流式输出", async () => {
  const header: SessionHeader = { sessionId: "stream-1", createdAt: 6_000 };
  const session = new Session(header);
  session.append({ type: "turn/start", time: 6_001, data: { turn: 1 } });
  session.append({
    type: "user/message",
    time: 6_002,
    surfaceOp: "append",
    data: {
      id: "u-s1",
      role: "user",
      source: { kind: "user" },
      turn: 1,
      requestId: "req-s1",
      content: [{ type: "text", text: "hi" }],
    },
  });
  session.append({ type: "step/start", time: 6_003, data: { turn: 1, step: 1 } });
  session.append({ type: "step/end", time: 6_004, data: { turn: 1, step: 1 } });
  session.append({ type: "turn/end", time: 6_005, data: { turn: 1, reason: { kind: "completed" } } });

  const persistence = new MemorySessionPersistence();
  const w = await persistence.create(header);
  await w.append(session.snapshot().events);
  await w.close();

  const readHandle = await persistence.open(header.sessionId, "read");
  assert.ok(readHandle);

  // 记录 read 调用参数以验证分批行为
  const readCallsWithTotal: Array<{ offset: number | undefined; length: number | undefined }> = [];
  const spyHandleWithTotal: SessionHandle = {
    id: readHandle.id,
    header: readHandle.header,
    access: readHandle.access,
    inheritedEventCount: readHandle.inheritedEventCount,
    bind: readHandle.bind.bind(readHandle),
    append: readHandle.append.bind(readHandle),
    flush: readHandle.flush.bind(readHandle),
    close: readHandle.close.bind(readHandle),
    read(offset, length) {
      readCallsWithTotal.push({ offset, length });
      return readHandle.read(offset, length);
    },
  };

  const chunksWithTotal: string[] = [];
  for await (const line of exportSessionJsonlLines(spyHandleWithTotal, {
    totalEvents: 5,
    batchSize: 2,
  })) {
    chunksWithTotal.push(line);
  }
  assert.deepEqual(readCallsWithTotal, [
    { offset: 0, length: 2 },
    { offset: 2, length: 2 },
    { offset: 4, length: 1 },
  ]);
  assert.equal(chunksWithTotal.length, 6);

  // 省略 totalEvents：一次整段读取并按 batchSize 切片让出
  const readCallsWithoutTotal: Array<{ offset: number | undefined; length: number | undefined }> = [];
  const spyHandleWithoutTotal: SessionHandle = {
    ...spyHandleWithTotal,
    read(offset, length) {
      readCallsWithoutTotal.push({ offset, length });
      return readHandle.read(offset, length);
    },
  };

  const chunksWithoutTotal: string[] = [];
  for await (const line of exportSessionJsonlLines(spyHandleWithoutTotal, { batchSize: 2 })) {
    chunksWithoutTotal.push(line);
  }
  assert.deepEqual(readCallsWithoutTotal, [{ offset: undefined, length: undefined }]);
  assert.deepEqual(chunksWithoutTotal, chunksWithTotal);

  // parseSessionJsonl 也接受 AsyncIterable<string>
  const parsedFromStream = await parseSessionJsonl(exportSessionJsonlLines(readHandle, { batchSize: 2 }));
  assert.deepEqual(parsedFromStream.header, header);
  assert.equal(parsedFromStream.inheritedEventCount, 0);
  assert.deepEqual(parsedFromStream.events, session.snapshot().events);

  await readHandle.close();
});

test("损坏或非法 JSONL 全部拒绝且不在目标持久化后端留下半提交会话", async () => {
  const header: SessionHeader = { sessionId: "corrupt-1", createdAt: 7_000 };
  const s = new Session(header);
  const e0 = s.append({ type: "turn/start", time: 7_001, data: { turn: 1 } });
  const e1 = s.append({ type: "turn/end", time: 7_002, data: { turn: 1, reason: { kind: "completed" } } });

  const validHeaderLine = formatSessionJsonlHeader(header, 0);

  // 构造带工具结果的合法前缀，随后附加一个孤立的 compaction/prune（没有紧邻的 tool/result 替换）
  const pruneSession = new Session({ sessionId: "corrupt-prune", createdAt: 7_100 });
  pruneSession.append({ type: "turn/start", time: 7_101, data: { turn: 1 } });
  pruneSession.append({ type: "step/start", time: 7_102, data: { turn: 1, step: 1 } });
  pruneSession.append({
    type: "assistant/message",
    time: 7_103,
    surfaceOp: "append",
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "a-p1",
        role: "assistant",
        source: { provider: "openai", model: "gpt-4o" },
        content: [{ type: "tool-call", id: "c-p1", name: "read", arguments: "{}" }],
      },
      finishReason: { kind: "tool_calls" },
      stream: [],
      includeInModelContext: true,
    },
  });
  const cpCall = pruneSession.append({
    type: "tool/call",
    time: 7_104,
    data: { turn: 1, step: 1, callId: "c-p1", name: "read", arguments: "{}" },
  });
  const cpResult = pruneSession.append({
    type: "tool/result",
    time: 7_105,
    surfaceOp: "append",
    sourceEventSeqs: [cpCall.seq],
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "tr-p1",
        role: "user",
        source: { kind: "tool", callId: "c-p1" },
        content: [{
          type: "tool-result",
          toolCallId: "c-p1",
          isError: false,
          content: [{ type: "text", text: "out" }],
        }],
      },
    },
  });
  const orphanPruneEvent: SessionEvent = {
    seq: pruneSession.seq,
    time: 7_106,
    type: "compaction/prune",
    data: { shadowedSeq: cpResult.seq, beforeTokens: 100 },
  };
  const orphanPruneJsonl = [
    formatSessionJsonlHeader(pruneSession.header, 0),
    ...pruneSession.snapshot().events.map((event) => formatSessionJsonlEvent(event)),
    formatSessionJsonlEvent(orphanPruneEvent),
  ].join("");

  const cases: Array<{ name: string; input: string }> = [
    { name: "空内容（缺少首行头）", input: "" },
    { name: "首行非 session/header", input: formatSessionJsonlEvent(e0) },
    {
      name: "不支持的 version: 2",
      input: `${JSON.stringify({ type: "session/header", version: 2, header, inheritedEventCount: 0 })}\n`,
    },
    { name: "畸形 JSON", input: `${validHeaderLine}{not valid json}\n` },
    {
      name: "内部空行",
      input: `${validHeaderLine}\n${formatSessionJsonlEvent(e0)}`,
    },
    {
      name: "事件 seq 跳号",
      input: `${validHeaderLine}${formatSessionJsonlEvent(e0)}${JSON.stringify({ ...e1, seq: 2 })}\n`,
    },
    {
      name: "非分支会话 inheritedEventCount > 0",
      input: `${JSON.stringify({ type: "session/header", version: 1, header, inheritedEventCount: 1 })}\n`,
    },
    {
      name: "负数 inheritedEventCount",
      input: `${JSON.stringify({ type: "session/header", version: 1, header, inheritedEventCount: -1 })}\n`,
    },
    { name: "孤立 compaction/prune 违反 surface 重放", input: orphanPruneJsonl },
  ];

  for (const testCase of cases) {
    const target = new MemorySessionPersistence();
    await assert.rejects(
      importSessionJsonl(target, testCase.input),
      Error,
      `用例「${testCase.name}」应当拒绝导入`,
    );
    assert.deepEqual(
      await target.list(),
      [],
      `用例「${testCase.name}」拒绝后目标持久化不应留下任何会话`,
    );
  }
});

test("exportSessionJsonlLines 在首次 yield 前校验非法 batchSize 与 totalEvents，parseSessionJsonl 支持 CRLF 与跨行分片", async () => {
  const header: SessionHeader = { sessionId: "edge-jsonl", createdAt: 9_000 };
  const session = new Session(header);
  session.append({ type: "turn/start", time: 9_001, data: { turn: 1 } });
  session.append({ type: "turn/end", time: 9_002, data: { turn: 1, reason: { kind: "completed" } } });

  const persistence = new MemorySessionPersistence();
  const w = await persistence.create(header);
  await w.append(session.snapshot().events);
  await w.close();

  const readHandle = await persistence.open(header.sessionId, "read");
  assert.ok(readHandle);

  // 非法 totalEvents / batchSize 必须在首次 yield 之前直接拒绝（不吐出 header 行）
  for (const badOptions of [
    { totalEvents: -1 },
    { totalEvents: 1.5 },
    { totalEvents: Number.NaN },
    { batchSize: 0 },
    { batchSize: -2 },
  ]) {
    const yielded: string[] = [];
    await assert.rejects(async () => {
      for await (const line of exportSessionJsonlLines(readHandle, badOptions)) {
        yielded.push(line);
      }
    }, RangeError);
    assert.deepEqual(yielded, [], `非法参数 ${JSON.stringify(badOptions)} 不应先吐出首行`);
  }

  // CRLF 换行与跨行/跨 CRLF 的任意 AsyncIterable 分片可无损解析
  const lf = await exportSessionJsonl(readHandle);
  const crlf = lf.replace(/\n/g, "\r\n");
  async function* splitChunks(text: string): AsyncGenerator<string> {
    for (let i = 0; i < text.length; i += 7) {
      yield text.slice(i, i + 7);
    }
  }
  const parsed = await parseSessionJsonl(splitChunks(crlf));
  assert.deepEqual(parsed.header, header);
  assert.equal(parsed.inheritedEventCount, 0);
  assert.deepEqual(parsed.events, session.snapshot().events);

  await readHandle.close();
});

test("子会话头 JSONL 无损导出与解析往返，非法子会话头 JSONL 拒绝导入", async () => {
  const subagentHeader = {
    sessionId: "sub-jsonl-1",
    createdAt: 10_000,
    kind: "subagent",
    parentSessionId: "parent-jsonl-1",
    parentCallId: "call-jsonl-1",
    agentProfile: "explore",
    title: "检查 JSONL 子会话往返",
    delegationDepth: 1,
  } as SessionHeader;

  const session = new Session(subagentHeader);
  session.append({ type: "turn/start", time: 10_001, data: { turn: 1 } });
  session.append({ type: "turn/end", time: 10_002, data: { turn: 1, reason: { kind: "completed" } } });

  const source = new MemorySessionPersistence();
  const w = await source.create(subagentHeader);
  await w.append(session.snapshot().events);
  await w.close();

  const readHandle = await source.open(subagentHeader.sessionId, "read");
  assert.ok(readHandle);
  const jsonl = await exportSessionJsonl(readHandle);
  await readHandle.close();

  const target = new MemorySessionPersistence();
  const imported = await importSessionJsonl(target, jsonl);
  assert.deepEqual(imported.header, subagentHeader);
  assert.equal(imported.inheritedEventCount, 0);
  assert.equal(imported.eventCount, 2);

  // 非法子会话头（delegationDepth = 0）必须拒绝解析
  const badSubagentJsonl = `${JSON.stringify({
    type: "session/header",
    version: 1,
    header: { ...subagentHeader, delegationDepth: 0 },
    inheritedEventCount: 0,
  })}\n`;
  await assert.rejects(parseSessionJsonl(badSubagentJsonl));
});
