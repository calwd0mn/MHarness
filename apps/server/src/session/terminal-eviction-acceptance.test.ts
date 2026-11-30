import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import {
  SqliteSessionDatabase,
  SqliteSessionPersistence,
  SqliteSessionProjectionStore,
} from "@mharness/session-sqlite";
import { followFrameSchema, type FollowFrame } from "@mharness/session/contracts";
import type { SessionEvent } from "@mharness/session/server";
import { AgentManager } from "../agent/manager.ts";
import { createModelTurnDriver, type StepHookContext } from "../agent/model-turn.ts";
import type { TurnCompactionOperations } from "../agent/turn-compaction.ts";
import { SessionCommandController } from "../commands.ts";
import { createMockAdapter } from "../model/providers/mock.ts";
import { LlmRuntime } from "../model/runtime.ts";
import { ColdFollowCache } from "./cold-follow-cache.ts";
import { SessionDirectory } from "./directory.ts";
import { registerSessionRoutes } from "./routes.ts";

interface SseStreamReader {
  nextFrame(timeoutMs?: number): Promise<FollowFrame | undefined>;
  readUntilEnd(timeoutMs?: number): Promise<FollowFrame[]>;
  close(): void;
}

async function openSseStream(url: string): Promise<SseStreamReader> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { Accept: "text/event-stream" },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const queue: FollowFrame[] = [];
  let ended = false;

  const pump = async (): Promise<void> => {
    while (queue.length === 0 && !ended) {
      const { value, done } = await reader.read();
      if (done) {
        ended = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      while (true) {
        const split = buffer.indexOf("\n\n");
        if (split < 0) break;
        const block = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        for (const line of block.split("\n")) {
          if (line.startsWith("data: ")) {
            queue.push(followFrameSchema.parse(JSON.parse(line.slice(6))));
          }
        }
      }
    }
  };

  const withTimeout = <T>(promise: Promise<T>, timeoutMs: number): Promise<T> =>
    Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`SSE 等待超时 (${timeoutMs}ms)`)), timeoutMs);
        timer.unref();
      }),
    ]);

  const nextFrame = async (timeoutMs = 5_000): Promise<FollowFrame | undefined> => {
    if (queue.length > 0) return queue.shift();
    await withTimeout(pump(), timeoutMs);
    return queue.shift();
  };

  return {
    nextFrame,
    async readUntilEnd(timeoutMs = 5_000): Promise<FollowFrame[]> {
      const collected: FollowFrame[] = [];
      while (true) {
        const frame = await nextFrame(timeoutMs);
        if (!frame) break;
        collected.push(frame);
      }
      return collected;
    },
    close() {
      controller.abort();
      void reader.cancel().catch(() => {});
    },
  };
}

/**
 * 拦截指定 SQLite 数据库中特定事件类型的写事务 COMMIT，抛出 SQLITE_IOERR 触发写事务回滚，
 * 只读连接保持正常可用。
 */
function injectSqliteCommitFault(
  t: TestContext,
  dbPath: string,
  shouldFail: (events: readonly SessionEvent[]) => boolean,
) {
  const execute = DatabaseSync.prototype.exec;
  const prepare = DatabaseSync.prototype.prepare;
  let active = true;
  let failedCount = 0;
  const committedEventTypes: string[] = [];
  const txBaseSeq = new WeakMap<DatabaseSync, Map<string, number>>();

  const sameDatabase = (db: DatabaseSync): boolean => {
    const row = prepare.call(db, "PRAGMA database_list").all().find((entry) => entry.name === "main");
    return typeof row?.file === "string" && resolve(row.file) === resolve(dbPath);
  };

  const execMock = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "BEGIN IMMEDIATE" && sameDatabase(this)) {
      const map = new Map<string, number>();
      const rows = prepare.call(this, "SELECT session_id, MAX(seq) AS max_seq FROM mh_events GROUP BY session_id").all();
      for (const row of rows) {
        map.set(String(row.session_id), Number(row.max_seq));
      }
      txBaseSeq.set(this, map);
    }
    if (sql === "COMMIT" && this.isTransaction && sameDatabase(this)) {
      const baseMap = txBaseSeq.get(this) ?? new Map<string, number>();
      const rows = prepare.call(this, "SELECT session_id, seq, event_json FROM mh_events ORDER BY session_id, seq").all();
      const newEvents: SessionEvent[] = [];
      for (const row of rows) {
        const sid = String(row.session_id);
        const seq = Number(row.seq);
        const prevMax = baseMap.get(sid) ?? -1;
        if (seq > prevMax) {
          newEvents.push(JSON.parse(String(row.event_json)) as SessionEvent);
        }
      }
      if (active && newEvents.length > 0 && shouldFail(newEvents)) {
        failedCount++;
        const err = Object.assign(new Error("simulated sqlite commit fault"), { code: "SQLITE_IOERR" });
        throw err;
      }
      for (const ev of newEvents) committedEventTypes.push(ev.type);
    }
    return execute.call(this, sql);
  });

  return {
    get failedCount() { return failedCount; },
    get committedEventTypes() { return [...committedEventTypes]; },
    disable() { active = false; },
    restore() { active = false; execMock.mock.restore(); },
  };
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 15));
  }
  throw new Error(`等待条件超时 (${timeoutMs}ms)`);
}

interface TestHarnessOptions {
  readonly preStep?: (context: StepHookContext, operations: TurnCompactionOperations) => Promise<void>;
  readonly modelReply?: (text: string) => string;
}

async function createAcceptanceHarness(t: TestContext, options: TestHarnessOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "mharness-term-evict-"));
  const dbPath = join(dir, "events.sqlite");
  const database = await SqliteSessionDatabase.open(dbPath);
  const persistence = new SqliteSessionPersistence(database);
  const projectionStore = new SqliteSessionProjectionStore(database);
  const runtime = new LlmRuntime({
    mock: {
      ...createMockAdapter((request) => {
        const text = request.messages.findLast((message) => message.role === "user")?.text ?? "";
        const reply = options.modelReply ? options.modelReply(text) : `回复：${text}`;
        return [
          { chunk: { type: "text", delta: reply } },
          { chunk: { type: "finish", reason: { kind: "stop" } } },
        ];
      }),
      modelBudgets: { "test-model": { contextWindow: 100_000, defaultOutputTokens: 2_000 } },
    },
  });
  const driver = createModelTurnDriver({
    runtime,
    config: () => ({ provider: "mock", model: "test-model" }),
    systemPrompt: () => "你是测试助手。",
    ...(options.preStep ? { preStep: options.preStep } : {}),
  });
  const agents = new AgentManager(persistence, driver, { projectionStore });
  const directory = await SessionDirectory.restore(persistence, projectionStore);
  agents.onLoaded((agent) => directory.observeAgent(agent));
  agents.onSessionCreated((session) => directory.register(session));
  const commands = new SessionCommandController(agents, () => {
    const businessModel = runtime.prepare({ provider: "mock", model: "test-model" }, { recordable: true });
    return { runtime, businessModel, businessTools: [], retainTokens: 0 };
  });
  const coldFollowCache = new ColdFollowCache();
  const app = Fastify({ logger: false });
  registerSessionRoutes(app, "/api/sessions", persistence, commands, agents, () => directory, {
    projectionStore,
    coldFollowCache,
  });
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

  t.after(async () => {
    await app.close();
    await agents.close();
    await persistence.close();
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });

  return { app, baseUrl, dbPath, persistence, agents, directory, commands };
}

test("场景 1：turn/end 提交失败自动驱逐、断开既有 follow、冷重连配平并在存储恢复后自愈续写", async (t) => {
  const { baseUrl, dbPath, persistence, agents } = await createAcceptanceHarness(t);

  const created = await fetch(`${baseUrl}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(created.status, 201);
  const { sessionId } = await created.json() as { sessionId: string };

  const follow1 = await openSseStream(`${baseUrl}/api/sessions/${sessionId}/follow`);
  t.after(() => follow1.close());
  const initialSnapshot = await follow1.nextFrame();
  assert.equal(initialSnapshot?.type, "snapshot");

  // 注入 turn/end 写事务故障（只读连接正常）。
  const fault = injectSqliteCommitFault(t, dbPath, (events) =>
    events.some((event) => event.type === "turn/end"),
  );
  t.after(() => fault.restore());

  const msg1 = await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "req-1", content: [{ type: "text", text: "第一轮" }] }),
  });
  assert.equal(msg1.status, 202);

  // 既有 follow 必须收到 agent/error 且不伪造 turn/end，随后服务端主动结束 SSE 流。
  const frames1 = await follow1.readUntilEnd();
  assert.ok(
    frames1.some((frame) => frame.type === "agent/error" && frame.turn === 1),
    "既有 follow 应收到 turn=1 的 agent/error",
  );
  assert.equal(
    frames1.some((frame) => frame.type === "event" && frame.event.type === "turn/end"),
    false,
    "内存与 follow 不得伪造未落盘的 turn/end",
  );

  // 自动驱逐后 agents.get 变为 undefined，写句柄已释放，目录 running 变为 false。
  await waitForCondition(() => agents.get(sessionId) === undefined);
  const dirRes = await fetch(`${baseUrl}/api/sessions`);
  assert.equal(dirRes.status, 200);
  const dirJson = await dirRes.json() as { sessions: Array<{ sessionId: string; running: boolean }> };
  const dirEntry = dirJson.sessions.find((item) => item.sessionId === sessionId);
  assert.equal(dirEntry?.running, false);

  // 确认数据库未写入 turn/end，且写句柄确实已释放（可独立 open write 验证后再关）。
  const verifyWrite = await persistence.open(sessionId, "write");
  assert.ok(verifyWrite);
  const persistedBeforeHeal = await verifyWrite.read();
  await verifyWrite.close();
  assert.equal(persistedBeforeHeal.some((event) => event.type === "turn/end"), false);

  // 客户端重连 follow，应命中 ColdFollowCache 拿到确定性 turn/end (interrupted)（不写库）。
  const follow2 = await openSseStream(`${baseUrl}/api/sessions/${sessionId}/follow`);
  t.after(() => follow2.close());
  const coldSnapshot = await follow2.nextFrame();
  assert.equal(coldSnapshot?.type, "snapshot");
  const lastColdRecord = coldSnapshot.records.at(-1);
  assert.equal(lastColdRecord?.type, "event");
  assert.equal(lastColdRecord.event.type, "turn/end");
  assert.deepEqual(lastColdRecord.event.data, { turn: 1, reason: { kind: "interrupted" } });
  const coldCursor = coldSnapshot.cursor;

  // 恢复 SQLite 写入，发送 Turn 2，自动执行 recoverInterruptedSession 并无缝推送 Turn 2 事件。
  fault.disable();
  const msg2 = await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "req-2", content: [{ type: "text", text: "第二轮" }] }),
  });
  assert.equal(msg2.status, 202);

  const turn2Events: SessionEvent[] = [];
  while (true) {
    const frame = await follow2.nextFrame();
    assert.ok(frame, "Turn 2 期间 follow2 不应意外断开");
    if (frame.type === "event") {
      assert.ok(frame.event.seq > coldCursor, `应幂等跳过 <= ${coldCursor} 的事件，但收到 seq=${frame.event.seq}`);
      turn2Events.push(frame.event);
      if (frame.event.type === "turn/end" && frame.event.data.turn === 2) break;
    }
  }
  assert.equal(turn2Events[0]?.type, "agent/inbox/spliced");
  assert.deepEqual(turn2Events[1]?.data, { turn: 2 });
  assert.equal(turn2Events[1]?.type, "turn/start");
  assert.equal(turn2Events.at(-1)?.type, "turn/end");
  assert.deepEqual(turn2Events.at(-1)?.data, { turn: 2, reason: { kind: "completed" } });
});

test("场景 2：step/end 瞬时提交失败时不误写 turn/end，自动驱逐并由冷配平与自愈闭合", async (t) => {
  const { baseUrl, dbPath, persistence, agents } = await createAcceptanceHarness(t);

  const created = await fetch(`${baseUrl}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const { sessionId } = await created.json() as { sessionId: string };

  const follow1 = await openSseStream(`${baseUrl}/api/sessions/${sessionId}/follow`);
  t.after(() => follow1.close());
  await follow1.nextFrame();

  // 仅拦截 step/end（瞬时故障：若外层 finally 尝试提交 turn/end，写事务本会成功，从而暴露缺陷）。
  const fault = injectSqliteCommitFault(t, dbPath, (events) =>
    events.some((event) => event.type === "step/end"),
  );
  t.after(() => fault.restore());

  const msg1 = await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "req-step-1", content: [{ type: "text", text: "触发 step/end 故障" }] }),
  });
  assert.equal(msg1.status, 202);

  const frames1 = await follow1.readUntilEnd();
  assert.ok(frames1.some((frame) => frame.type === "agent/error" && frame.turn === 1));
  assert.equal(
    frames1.some((frame) => frame.type === "event" && (frame.event.type === "step/end" || frame.event.type === "turn/end")),
    false,
    "step/end 失败后不得再提交或发布 turn/end",
  );

  await waitForCondition(() => agents.get(sessionId) === undefined);

  // 数据库中不得存在 turn/end（防止 step/start -> turn/end 损坏日志）。
  const readHandle = await persistence.open(sessionId, "read");
  assert.ok(readHandle);
  const persisted = await readHandle.read();
  await readHandle.close();
  assert.equal(persisted.some((event) => event.type === "step/end"), false);
  assert.equal(persisted.some((event) => event.type === "turn/end"), false);

  // 重连 follow 命中 ColdFollowCache，按 step/end -> turn/end (interrupted) 确定性配平。
  const follow2 = await openSseStream(`${baseUrl}/api/sessions/${sessionId}/follow`);
  t.after(() => follow2.close());
  const coldSnapshot = await follow2.nextFrame();
  assert.equal(coldSnapshot?.type, "snapshot");
  const tailTypes = coldSnapshot.records.slice(-2).map((record) => record.event.type);
  assert.deepEqual(tailTypes, ["step/end", "turn/end"]);
  const lastTurnEnd = coldSnapshot.records.at(-1)?.event;
  assert.equal(lastTurnEnd?.type, "turn/end");
  assert.deepEqual(lastTurnEnd.data, { turn: 1, reason: { kind: "interrupted" } });

  // 存储恢复后按需加载自愈并正常完成 Turn 2。
  fault.disable();
  const msg2 = await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "req-step-2", content: [{ type: "text", text: "恢复后第二轮" }] }),
  });
  assert.equal(msg2.status, 202);

  while (true) {
    const frame = await follow2.nextFrame();
    assert.ok(frame);
    if (frame.type === "event" && frame.event.type === "turn/end" && frame.event.data.turn === 2) {
      assert.deepEqual(frame.event.data, { turn: 2, reason: { kind: "completed" } });
      break;
    }
  }
});

test("场景 3：独立 /compact 的 compaction/end 提交失败时返回 500、自动驱逐、不发非法 agent/error 并可自愈", async (t) => {
  const { baseUrl, dbPath, persistence, agents } = await createAcceptanceHarness(t);

  const created = await fetch(`${baseUrl}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const { sessionId } = await created.json() as { sessionId: string };

  // 先完成一轮普通对话，制造可压缩的安全历史。
  const msg1 = await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "req-seed", content: [{ type: "text", text: "历史消息" }] }),
  });
  assert.equal(msg1.status, 202);
  await waitForCondition(() => {
    const agent = agents.get(sessionId);
    return agent !== undefined && !agent.busy;
  });

  const follow1 = await openSseStream(`${baseUrl}/api/sessions/${sessionId}/follow`);
  t.after(() => follow1.close());
  await follow1.nextFrame();

  // 拦截所有包含 compaction/end 的事务（包括成功批次与兜底失败 compaction/end）。
  const fault = injectSqliteCommitFault(t, dbPath, (events) =>
    events.some((event) => event.type === "compaction/end"),
  );
  t.after(() => fault.restore());

  const compactRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/compact`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ compactionId: randomUUID() }),
  });
  assert.equal(compactRes.status, 500);

  // 既有 follow 应主动结束，且不得发出非法 turn 的 agent/error，也不得伪造 compaction/end。
  const frames1 = await follow1.readUntilEnd();
  assert.equal(frames1.some((frame) => frame.type === "agent/error"), false);
  assert.equal(
    frames1.some((frame) => frame.type === "event" && frame.event.type === "compaction/end"),
    false,
  );

  // 运行对象已卸载且写句柄已释放。
  await waitForCondition(() => agents.get(sessionId) === undefined);
  const checkWrite = await persistence.open(sessionId, "write");
  assert.ok(checkWrite);
  const persisted = await checkWrite.read();
  await checkWrite.close();
  assert.ok(persisted.some((event) => event.type === "compaction/start"));
  assert.equal(persisted.some((event) => event.type === "compaction/end"), false);

  // 重连 follow 命中 ColdFollowCache 收到闭合的 compaction/end (interrupted) 与 command/done。
  const follow2 = await openSseStream(`${baseUrl}/api/sessions/${sessionId}/follow`);
  t.after(() => follow2.close());
  const coldSnapshot = await follow2.nextFrame();
  assert.equal(coldSnapshot?.type, "snapshot");
  const coldTail = coldSnapshot.records.slice(-2).map((record) => record.event);
  assert.equal(coldTail[0]?.type, "compaction/end");
  assert.equal(coldTail[0]?.data.status, "interrupted");
  assert.equal(coldTail[0]?.data.turn, null);
  assert.equal(coldTail[1]?.type, "command/done");

  // 存储恢复后按需加载自动收口未闭合压缩并恢复可用。
  fault.disable();
  const healedAgent = await agents.load(sessionId);
  const healedTail = healedAgent.session.snapshot().events.slice(-2);
  assert.equal(healedTail[0]?.type, "compaction/end");
  assert.equal(healedTail[0]?.data.status, "interrupted");
  assert.equal(healedTail[0]?.data.turn, null);
  assert.equal(healedTail[1]?.type, "command/done");
});

test("场景 4：Turn 内 preStep 压缩 compaction/end 提交失败时不在未闭合压缩上误写 turn/end，自动驱逐并确定性收口", async (t) => {
  let triggerPreStepCompaction = false;
  const { baseUrl, dbPath, persistence, agents } = await createAcceptanceHarness(t, {
    preStep: async (_context, operations) => {
      if (!triggerPreStepCompaction) return;
      triggerPreStepCompaction = false;
      await operations.summarize(0);
    },
  });

  const created = await fetch(`${baseUrl}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const { sessionId } = await created.json() as { sessionId: string };

  // Turn 1 建立可压缩历史。
  const msg1 = await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "req-t1", content: [{ type: "text", text: "第一轮历史" }] }),
  });
  assert.equal(msg1.status, 202);
  await waitForCondition(() => {
    const agent = agents.get(sessionId);
    return agent !== undefined && !agent.busy;
  });

  const follow1 = await openSseStream(`${baseUrl}/api/sessions/${sessionId}/follow`);
  t.after(() => follow1.close());
  await follow1.nextFrame();

  // 仅拦截 compaction/end（模拟瞬时故障：若外层 finally 尝试写 turn/end 本会成功）。
  const fault = injectSqliteCommitFault(t, dbPath, (events) =>
    events.some((event) => event.type === "compaction/end"),
  );
  t.after(() => fault.restore());

  triggerPreStepCompaction = true;
  const msg2 = await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: "req-t2", content: [{ type: "text", text: "第二轮触发轮内压缩" }] }),
  });
  assert.equal(msg2.status, 202);

  // 既有 follow 应收到 turn=2 的 agent/error 并主动结束，不发布 compaction/end 或 turn=2 的 turn/end。
  const frames1 = await follow1.readUntilEnd();
  assert.ok(frames1.some((frame) => frame.type === "agent/error" && frame.turn === 2));
  assert.equal(
    frames1.some((frame) => frame.type === "event" && frame.event.type === "compaction/end"),
    false,
  );
  assert.equal(
    frames1.some((frame) => frame.type === "event" && frame.event.type === "turn/end" && frame.event.data.turn === 2),
    false,
  );

  await waitForCondition(() => agents.get(sessionId) === undefined);

  // 数据库中不存在 turn=2 的 turn/end，且 compaction/start 未闭合。
  const readHandle = await persistence.open(sessionId, "read");
  assert.ok(readHandle);
  const persisted = await readHandle.read();
  await readHandle.close();
  assert.ok(persisted.some((event) => event.type === "compaction/start" && event.data.turn === 2));
  assert.equal(persisted.some((event) => event.type === "compaction/end"), false);
  assert.equal(persisted.some((event) => event.type === "turn/end" && event.data.turn === 2), false);

  // 重连 follow 命中冷配平，按 compaction/end(interrupted) -> turn/end(interrupted) 确定性收口。
  const follow2 = await openSseStream(`${baseUrl}/api/sessions/${sessionId}/follow`);
  t.after(() => follow2.close());
  const coldSnapshot = await follow2.nextFrame();
  assert.equal(coldSnapshot?.type, "snapshot");
  const tail = coldSnapshot.records.slice(-2).map((record) => record.event);
  assert.equal(tail[0]?.type, "compaction/end");
  assert.equal(tail[0]?.data.status, "interrupted");
  assert.equal(tail[0]?.data.turn, 2);
  assert.equal(tail[1]?.type, "turn/end");
  assert.deepEqual(tail[1]?.data, { turn: 2, reason: { kind: "interrupted" } });

  // 存储恢复后按需加载自愈为同一确定性结果。
  fault.disable();
  const healed = await agents.load(sessionId);
  const healedTail = healed.session.snapshot().events.slice(-2);
  assert.equal(healedTail[0]?.type, "compaction/end");
  assert.equal(healedTail[0]?.data.status, "interrupted");
  assert.equal(healedTail[1]?.type, "turn/end");
  assert.deepEqual(healedTail[1]?.data, { turn: 2, reason: { kind: "interrupted" } });
});
