import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MemorySessionPersistence,
  MemorySessionProjectionStore,
  Session,
  type SessionPersistence,
  type SessionPersistenceSnapshot,
  type SessionProjectionRecord,
  type SessionProjectionStore,
  type SubagentSessionHeader,
} from "@mharness/session/server";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sessionDirectoryFrameSchema, sessionDirectorySnapshotSchema } from "@mharness/session/contracts";
import { ReActAgent } from "../agent/react-agent.ts";
import { openTestSqlite } from "../test-support/sqlite.ts";
import { SessionDirectory } from "./directory.ts";

test("目录快照排序并只在实际新增时推进版本，不再提供临时/撤回方法", () => {
  const directory = new SessionDirectory();
  assert.deepEqual(directory.snapshot(), { revision: 0, sessions: [] });
  assert.equal(directory.register(new Session({ sessionId: "b", createdAt: 1 })), true);
  directory.register(new Session({ sessionId: "a", createdAt: 1 }));
  directory.register(new Session({ sessionId: "c", createdAt: 2 }));
  assert.equal(directory.register(new Session({ sessionId: "a", createdAt: 9 })), false);
  assert.deepEqual(directory.snapshot().sessions.map((item) => item.sessionId), ["c", "a", "b"]);
  assert.equal(directory.snapshot().revision, 3);
  for (const removedMethod of ["confirm", "markUnknown", "remove", "isPending", "isUnknown"]) {
    assert.equal(removedMethod in directory, false, `${removedMethod} 应已移除`);
  }
});

test("完整初始日志决定空状态和单调活动时间", () => {
  const source = new Session({ sessionId: "parent", createdAt: 1 });
  source.append({ type: "turn/start", time: 2, data: { turn: 1 } });
  source.append({ type: "user/message", time: 5, surfaceOp: "append", data: { id: "u", role: "user", source: { kind: "user" }, turn: 1, requestId: "r", content: [] } });
  const child = new Session({ sessionId: "child", createdAt: 3, isSeeded: true, parentSession: "parent" }, { seed: { kind: "fork", events: source.snapshot().events } });
  const directory = new SessionDirectory([child]);
  assert.deepEqual(directory.snapshot(), { revision: 0, sessions: [{ sessionId: "child", createdAt: 3, updatedAt: 5, running: false, blank: false, parentSessionId: "parent" }] });
});

test("契约限制安全整数并严格区分变更、就绪和错误帧", () => {
  assert.equal(sessionDirectorySnapshotSchema.safeParse({ revision: Number.MAX_SAFE_INTEGER + 1, sessions: [] }).success, false);
  assert.equal(sessionDirectoryFrameSchema.safeParse({ type: "api-session/ready", revision: 0 }).success, false);
  assert.equal(sessionDirectoryFrameSchema.safeParse({ type: "api-session/error", sessionId: "s", message: "错误" }).success, true);
  assert.equal(sessionDirectoryFrameSchema.safeParse({ type: "api-session/updated", sessionId: "s", revision: 1, blank: false, seq: -1 }).success, false);
  assert.equal(sessionDirectoryFrameSchema.safeParse({ type: "api-session/removed", sessionId: "s", revision: 1, reason: "creation-failed" }).success, false);
});

test("恢复组合 persistence.list 与 projectionStore.list 而不打开事件日志", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-restore-directory-"));
  const db = await openTestSqlite(join(dir, "events.sqlite"));
  t.after(async () => { await db.close(); await rm(dir, { recursive: true, force: true }); });
  const uncommitted = await db.persistence.create({ sessionId: "pending", createdAt: 1 });
  const blank = await db.persistence.create({ sessionId: "blank", createdAt: 2 });
  await blank.flush(); await blank.close();
  await db.projectionStore.put({
    sessionId: "blank",
    eventCount: 0,
    inheritedEventCount: 0,
    metadata: { blank: true, lastPromptAt: null },
  });
  const active = await db.persistence.create({ sessionId: "active", createdAt: 3 });
  await active.append([
    { type: "turn/start", seq: 0, time: 4, data: { turn: 1 } },
    { type: "user/message", seq: 1, time: 9, surfaceOp: "append", data: { id: "u", role: "user", source: { kind: "user" }, turn: 1, requestId: "r", content: [] } },
  ]);
  await active.close();
  // active 没有 projection 记录，应安全降级为 blank: false, updatedAt: createdAt
  t.mock.method(db.persistence, "open", async () => { throw new Error("不应读取日志"); });
  const directory = await SessionDirectory.restore(db.persistence, db.projectionStore);
  assert.deepEqual(directory.snapshot(), {
    revision: 0,
    sessions: [
      { sessionId: "active", createdAt: 3, updatedAt: 3, running: false, blank: false },
      { sessionId: "blank", createdAt: 2, updatedAt: 2, running: false, blank: true },
    ],
  });
  await uncommitted.close();
});

test("在线目录投影随接受事件增量更新", () => {
  const session = new Session({ sessionId: "projection", createdAt: 1 });
  assert.deepEqual(session.listMetadata, { blank: true, lastPromptAt: null });
  session.append({ type: "turn/start", time: 2, data: { turn: 1 } });
  session.append({ type: "user/message", time: 5, surfaceOp: "append", data: { id: "u", role: "user", source: { kind: "user" }, turn: 1, requestId: "r", content: [] } });
  assert.deepEqual(session.listMetadata, { blank: false, lastPromptAt: 5 });
});

test("清单读取期间发布分支后重读以覆盖注册版本", async () => {
  const directory = new SessionDirectory();
  const projections = new MemorySessionProjectionStore();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  const branch = new Session({ sessionId: "branch", createdAt: 1, isSeeded: true, parentSession: "parent" }, { seed: { kind: "fork", events: [] } });
  let calls = 0;
  const persistence: Pick<SessionPersistence, "list"> = {
    list: async () => {
      if (++calls === 1) { entered(); await gate; return []; }
      return [{ header: branch.header, inheritedEventCount: 0, eventCount: 1, revision: "1:0" }];
    },
  };
  const query = directory.query(persistence, projections, () => ({ session: branch, state: "idle" }));
  await reached;
  directory.register(branch);
  release();
  const result = await query;
  assert.equal(calls, 2);
  assert.equal(result.revision, 1);
  assert.equal(result.sessions[0]?.sessionId, "branch");
});

test("批次追加保留已有目录投影并推进活动时间", () => {
  const session = new Session({ sessionId: "batch", createdAt: 1 });
  session.append({ type: "turn/start", time: 2, data: { turn: 1 } });
  session.append({ type: "user/message", time: 9, surfaceOp: "append", data: { id: "u", role: "user", source: { kind: "user" }, turn: 1, requestId: "r", content: [] } });
  session.appendBatch(() => [{ type: "turn/end", time: 10, data: { turn: 1, reason: { kind: "completed" } } }]);
  assert.deepEqual(session.listMetadata, { blank: false, lastPromptAt: 9 });
});

test("分支缺少 session/end-seed 或普通会话继承数非零时投影安全降级", async () => {
  const snapshots: SessionPersistenceSnapshot[] = [
    { header: { sessionId: "bad-fork", createdAt: 10, isSeeded: true, parentSession: "p" }, inheritedEventCount: 2, eventCount: 2, revision: "1:2" },
    { header: { sessionId: "bad-plain", createdAt: 20 }, inheritedEventCount: 1, eventCount: 2, revision: "1:2" },
  ];
  const projections = new MemorySessionProjectionStore();
  await projections.put({ sessionId: "bad-fork", inheritedEventCount: 2, eventCount: 2, metadata: { blank: true, lastPromptAt: 99 } });
  await projections.put({ sessionId: "bad-plain", inheritedEventCount: 1, eventCount: 2, metadata: { blank: true, lastPromptAt: 99 } });
  const directory = await SessionDirectory.restore({ list: async () => snapshots }, projections);
  assert.deepEqual(directory.snapshot(), {
    revision: 0,
    sessions: [
      { sessionId: "bad-plain", createdAt: 20, updatedAt: 20, running: false, blank: false },
      { sessionId: "bad-fork", createdAt: 10, updatedAt: 10, running: false, blank: false, parentSessionId: "p" },
    ],
  });
});

test("非法投影记录均安全降级为 blank=false 且 updatedAt=createdAt，不影响有效会话且不推进版本", async () => {
  const snapshots: SessionPersistenceSnapshot[] = [
    { header: { sessionId: "valid-blank", createdAt: 10 }, inheritedEventCount: 0, eventCount: 0, revision: "0:0" },
    { header: { sessionId: "valid-active", createdAt: 11 }, inheritedEventCount: 0, eventCount: 2, revision: "2:0" },
    { header: { sessionId: "overflow-prompt", createdAt: 12 }, inheritedEventCount: 0, eventCount: 2, revision: "2:0" },
    { header: { sessionId: "negative-prompt", createdAt: 13 }, inheritedEventCount: 0, eventCount: 2, revision: "2:0" },
    { header: { sessionId: "zero-with-prompt", createdAt: 14 }, inheritedEventCount: 0, eventCount: 0, revision: "0:0" },
    { header: { sessionId: "inherited-gt-count", createdAt: 15 }, inheritedEventCount: 0, eventCount: 1, revision: "1:0" },
    { header: { sessionId: "stale-count", createdAt: 16 }, inheritedEventCount: 0, eventCount: 2, revision: "2:0" },
    { header: { sessionId: "branch-bad-inherited", createdAt: 17, isSeeded: true, parentSession: "valid-active" }, inheritedEventCount: Number.NaN, eventCount: 2, revision: "2:0" },
  ];
  const badMap = new Map<string, SessionProjectionRecord>([
    ["valid-blank", { sessionId: "valid-blank", eventCount: 0, inheritedEventCount: 0, metadata: { blank: true, lastPromptAt: null } }],
    ["valid-active", { sessionId: "valid-active", eventCount: 2, inheritedEventCount: 0, metadata: { blank: false, lastPromptAt: 99 } }],
    ["overflow-prompt", { sessionId: "overflow-prompt", eventCount: 2, inheritedEventCount: 0, metadata: { blank: false, lastPromptAt: Number.MAX_SAFE_INTEGER + 1 } }],
    ["negative-prompt", { sessionId: "negative-prompt", eventCount: 2, inheritedEventCount: 0, metadata: { blank: false, lastPromptAt: -1 } }],
    ["zero-with-prompt", { sessionId: "zero-with-prompt", eventCount: 0, inheritedEventCount: 0, metadata: { blank: true, lastPromptAt: 50 } }],
    ["inherited-gt-count", { sessionId: "inherited-gt-count", eventCount: 1, inheritedEventCount: 2, metadata: { blank: true, lastPromptAt: null } }],
    ["stale-count", { sessionId: "stale-count", eventCount: 0, inheritedEventCount: 0, metadata: { blank: true, lastPromptAt: null } }],
    ["branch-bad-inherited", { sessionId: "branch-bad-inherited", eventCount: 2, inheritedEventCount: 1, metadata: { blank: true, lastPromptAt: null } }],
  ]);
  const persistence: Pick<SessionPersistence, "list"> = { list: async () => snapshots };
  const projectionStore: Pick<SessionProjectionStore, "list"> = { list: async () => badMap };

  const directory = await SessionDirectory.restore(persistence, projectionStore);
  assert.equal(directory.snapshot().revision, 0);
  const byId = new Map(directory.snapshot().sessions.map((s) => [s.sessionId, s]));
  assert.deepEqual(byId.get("valid-blank"), { sessionId: "valid-blank", createdAt: 10, updatedAt: 10, running: false, blank: true });
  assert.deepEqual(byId.get("valid-active"), { sessionId: "valid-active", createdAt: 11, updatedAt: 99, running: false, blank: false });
  for (const id of ["overflow-prompt", "negative-prompt", "zero-with-prompt", "inherited-gt-count", "stale-count"]) {
    const expectedCreatedAt = snapshots.find((s) => s.header.sessionId === id)!.header.createdAt;
    assert.deepEqual(byId.get(id), { sessionId: id, createdAt: expectedCreatedAt, updatedAt: expectedCreatedAt, running: false, blank: false }, `${id} 应降级`);
  }
  assert.deepEqual(byId.get("branch-bad-inherited"), {
    sessionId: "branch-bad-inherited", createdAt: 17, updatedAt: 17, running: false, blank: false, parentSessionId: "valid-active",
  });

  const queried = await directory.query(persistence, projectionStore, () => undefined);
  assert.equal(queried.revision, 0);
  assert.deepEqual(queried.sessions, directory.snapshot().sessions);
});

test("projectionStore.list 抛错时 restore 和 query 均安全降级且不推进版本", async (t) => {
  t.mock.method(console, "error", () => {});
  const persistence: Pick<SessionPersistence, "list"> = {
    list: async () => [{ header: { sessionId: "s1", createdAt: 42 }, inheritedEventCount: 0, eventCount: 0, revision: "0:0" }],
  };
  const failingProjectionStore: Pick<SessionProjectionStore, "list"> = {
    list: async () => { throw new Error("projection unavailable"); },
  };
  const directory = await SessionDirectory.restore(persistence, failingProjectionStore);
  assert.deepEqual(directory.snapshot(), {
    revision: 0,
    sessions: [{ sessionId: "s1", createdAt: 42, updatedAt: 42, running: false, blank: false }],
  });
  const queried = await directory.query(persistence, failingProjectionStore, () => undefined);
  assert.deepEqual(queried, directory.snapshot());
});

test("业务监听新增按版本交付并隔离摘要", () => {
  const directory = new SessionDirectory();
  const frames: unknown[] = []; const added: unknown[] = [];
  const observedBlank: boolean[] = [];
  directory.on("api-session/added", (summary) => { added.push({ ...summary }); Reflect.set(summary, "blank", false); });
  directory.onObservation((frame) => { frames.push(structuredClone(frame)); if (frame.type === "api-session/added") Reflect.set(frame.summary, "blank", false); });
  directory.onObservation((frame) => { if (frame.type === "api-session/added") observedBlank.push(frame.summary.blank); });
  const session = new Session({ sessionId: "new", createdAt: 1 });
  assert.equal(directory.register(session), true);
  assert.equal(directory.register(session), false);
  assert.equal(directory.snapshot().sessions[0]?.blank, true);
  assert.equal(directory.snapshot().revision, 1);
  directory.register(new Session({ sessionId: "other", createdAt: 2 }));
  assert.deepEqual(observedBlank, [true, true]);
  assert.deepEqual(added, [
    { sessionId: "new", createdAt: 1, updatedAt: 1, running: false, blank: true },
    { sessionId: "other", createdAt: 2, updatedAt: 2, running: false, blank: true },
  ]);
  assert.deepEqual(frames, [
    { type: "api-session/added", revision: 1, summary: added[0] },
    { type: "api-session/added", revision: 2, summary: added[1] },
  ]);
});

test("业务监听同步重入保持完整帧顺序", () => {
  const directory = new SessionDirectory(); const revisions: number[] = [];
  directory.on("api-session/added", (summary) => { if (summary.sessionId === "a") directory.register(new Session({ sessionId: "b", createdAt: 2 })); });
  directory.onObservation((frame) => { if ("revision" in frame) revisions.push(frame.revision); });
  directory.register(new Session({ sessionId: "a", createdAt: 1 }));
  assert.deepEqual(revisions, [1, 2]);
});

test("监听器抛错不阻止后续监听和目录版本", (t) => {
  const directory = new SessionDirectory(); const received: string[] = [];
  t.mock.method(console, "error", () => {});
  directory.on("api-session/added", () => { throw new Error("listener failure"); });
  directory.on("api-session/added", (summary) => received.push(summary.sessionId));
  directory.register(new Session({ sessionId: "safe", createdAt: 1 }));
  assert.deepEqual(received, ["safe"]); assert.equal(directory.snapshot().revision, 1);
});

test("业务监听参数类型随事件收窄", () => {
  const directory = new SessionDirectory();
  directory.on("api-session/updated", (id, blank, seq) => { const values: [string, false, number] = [id, blank, seq]; assert.equal(values.length, 3); });
  if (false) {
    // @ts-expect-error updated 的第二个参数固定为 false。
    directory.on("api-session/updated", (_id: string, _blank: true) => {});
    // @ts-expect-error removed 事件已移除。
    directory.on("api-session/removed", () => {});
    // @ts-expect-error 未定义的事件不可订阅。
    directory.on("api-session/unknown", () => {});
  }
});

test("SessionDirectory 全部 5 个入口均忽略 kind=subagent 子会话且不广播任何目录事件", async () => {
  const rootHeader = { sessionId: "root-dir-1", createdAt: 100 };
  const subHeader: SubagentSessionHeader = {
    sessionId: "sub-dir-1",
    createdAt: 200,
    kind: "subagent",
    parentSessionId: rootHeader.sessionId,
    parentCallId: "call-dir-1",
    agentProfile: "explore",
    title: "子会话不应出现在目录中",
    delegationDepth: 1,
  };

  // 1. constructor 过滤
  const rootSession = new Session(rootHeader);
  const subSession = new Session(subHeader);
  const fromCtor = new SessionDirectory([rootSession, subSession]);
  assert.deepEqual(fromCtor.snapshot().sessions.map((s) => s.sessionId), [rootHeader.sessionId]);

  // 2. register 过滤且不广播
  const directory = new SessionDirectory();
  const observedFrames: unknown[] = [];
  directory.onObservation((frame) => observedFrames.push(frame));
  assert.equal(directory.register(subSession), false);
  assert.deepEqual(directory.snapshot().sessions, []);
  assert.equal(directory.snapshot().revision, 0);
  assert.deepEqual(observedFrames, []);

  // 3. restore 过滤
  const persistence = new MemorySessionPersistence();
  const projections = new MemorySessionProjectionStore();
  const whRoot = await persistence.create(rootHeader);
  await whRoot.flush();
  await whRoot.close();
  const whSub = await persistence.create(subHeader);
  await whSub.flush();
  await whSub.close();

  const restored = await SessionDirectory.restore(persistence, projections);
  assert.deepEqual(restored.snapshot().sessions.map((s) => s.sessionId), [rootHeader.sessionId]);

  // 4. query 过滤
  const queried = await restored.query(persistence, projections, () => undefined);
  assert.deepEqual(queried.sessions.map((s) => s.sessionId), [rootHeader.sessionId]);

  // 5. observeAgent 过滤且不广播 status/updated/activity/error
  const liveSubHandle = await persistence.open(subHeader.sessionId, "write");
  assert.ok(liveSubHandle);
  const liveSubSession = new Session(subHeader);
  liveSubHandle.bind(liveSubSession);
  const subAgent = new ReActAgent(liveSubSession, async ({ session, turn }) => {
    await session.commit({ type: "turn/end", data: { turn, reason: { kind: "completed" } } });
  }, liveSubHandle);

  const liveFrames: unknown[] = [];
  restored.onObservation((frame) => liveFrames.push(frame));
  restored.observeAgent(subAgent);

  await subAgent.prompt({ requestId: "sub-req-1", content: [{ type: "text", text: "run sub" }] });
  await subAgent.waitForIdle();
  await subAgent.stop();
  await liveSubHandle.close();

  assert.deepEqual(liveFrames, []);
  assert.deepEqual(restored.snapshot().sessions.map((s) => s.sessionId), [rootHeader.sessionId]);
});
