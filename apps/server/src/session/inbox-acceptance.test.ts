import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  createSessionResponseSchema,
  followFrameSchema,
  rawSessionHistorySchema,
  sessionDirectorySnapshotSchema,
  type FollowFrame,
} from "@mharness/session/contracts";
import type { SessionEvent } from "@mharness/session/server";
import { createModelTurnDriver } from "../agent/model-turn.ts";
import { createEventSessionApp } from "../app.ts";
import { createMockAdapter } from "../model/providers/mock.ts";
import { LlmRuntime } from "../model/runtime.ts";

const sessions = "/api/sessions";

function post(origin: string, path: string, body: object) {
  return fetch(origin + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Connection: "close" },
    body: JSON.stringify(body),
  });
}

function prompt(origin: string, path: string, requestId: string) {
  return post(origin, path + "/messages", {
    requestId,
    content: [{ type: "text", text: requestId }],
  });
}

async function createSession(origin: string) {
  const response = await post(origin, sessions, {});
  assert.equal(response.status, 201);
  return sessions + "/" + createSessionResponseSchema.parse(await response.json()).sessionId;
}

async function history(origin: string, path: string) {
  const response = await fetch(origin + path, { headers: { Connection: "close" } });
  assert.equal(response.status, 200);
  return rawSessionHistorySchema.parse(await response.json());
}

async function follow(t: TestContext, origin: string, path: string) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(origin + path + "/follow", {
    headers: { Connection: "close" },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
  });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  async function next(): Promise<FollowFrame | undefined> {
    while (true) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split("\n").find((line) => line.startsWith("data: "));
        if (data) return followFrameSchema.parse(JSON.parse(data.slice(6)));
        continue;
      }
      const part = await reader.read();
      if (part.done) return undefined;
      buffer += part.value;
    }
  }

  async function through(predicate: (frame: FollowFrame) => boolean) {
    const frames: FollowFrame[] = [];
    while (true) {
      const frame = await next();
      assert.ok(frame, "到达目标帧之前订阅已结束");
      frames.push(frame);
      if (predicate(frame)) return frames;
    }
  }

  return { next, through, close: () => reader.cancel() };
}

async function openApp(databasePath: string, calls: string[], preStep?: () => Promise<void>) {
  const runtime = new LlmRuntime({
    mock: createMockAdapter((request) => {
      calls.push(request.messages.findLast((message) => message.role === "user")?.text ?? "");
      return [
        { chunk: { type: "text", delta: "测试回答" } },
        { chunk: { type: "finish", reason: { kind: "stop" } } },
      ];
    }),
  });
  const app = await createEventSessionApp(databasePath, false, createModelTurnDriver({
    runtime,
    config: () => ({ provider: "mock", model: "test-model" }),
    systemPrompt: () => "测试助手",
    preStep,
  }));
  const origin = await app.listen({ port: 0, host: "127.0.0.1" });
  return { app, origin };
}

function failCommit(
  t: TestContext,
  databasePath: string,
  sessionId: string,
  shouldFail: (event: SessionEvent) => boolean,
  retire = false,
) {
  const exec = DatabaseSync.prototype.exec;
  const prepare = DatabaseSync.prototype.prepare;
  let rejectedWriter: DatabaseSync | undefined;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (this === rejectedWriter && retire && sql === "ROLLBACK") {
      throw new Error("模拟领取事务回滚失败");
    }
    if (!rejectedWriter && sql === "COMMIT" && this.isTransaction) {
      const database = prepare.call(this, "PRAGMA database_list").all().find((row) => row.name === "main");
      if (typeof database?.file === "string" && resolve(database.file) === resolve(databasePath)) {
        const events = prepare.call(this, "SELECT event_json FROM mh_events WHERE session_id = ?").all(sessionId);
        if (events.some((row) => shouldFail(JSON.parse(String(row.event_json)) as SessionEvent))) {
          rejectedWriter = this;
          throw new Error("模拟领取事务提交失败");
        }
      }
    }
    return exec.call(this, sql);
  });
}

function isTurnEnd(frame: FollowFrame): boolean {
  return frame.type === "event" && frame.event.type === "turn/end";
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolveGate) => { release = resolveGate; });
  return { promise, release };
}

test("入队回滚不会发布 Inbox、占用请求编号或透出存储错误", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-inbox-admission-"));
  const databasePath = join(dir, "inbox.sqlite");
  const calls: string[] = [];
  const { app, origin } = await openApp(databasePath, calls);
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const path = await createSession(origin);
  const live = await follow(t, origin, path);
  const baseline = await live.next();
  assert.equal(baseline?.type, "snapshot");
  assert.equal(baseline.cursor, -1);

  failCommit(t, databasePath, path.slice(sessions.length + 1),
    (event) => event.type === "agent/inbox/spliced" && event.data.kind === "enqueue");
  const failed = await prompt(origin, path, "retry");
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { code: "prompt_internal_error" });
  assert.equal((await history(origin, path)).cursor, baseline.cursor);
  assert.deepEqual(calls, []);

  const accepted = await prompt(origin, path, "retry");
  assert.equal(accepted.status, 202);
  await accepted.text();
  const delivered = await live.through(isTurnEnd);
  const enqueues = delivered.flatMap((frame) => frame.type === "event" &&
    frame.event.type === "agent/inbox/spliced" && frame.event.data.kind === "enqueue" ? [frame.event] : []);
  assert.equal(enqueues.length, 1);
  assert.equal(enqueues[0]?.seq, 0);
  assert.deepEqual(calls, ["retry"]);
  await live.close();
});

for (const retire of [false, true]) {
  test(`首次领取故障${retire ? "退役共享连接" : "确认回滚"}后保留 Inbox，等待新入队`, { timeout: 15_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mharness-inbox-"));
    const databasePath = join(dir, "inbox.sqlite");
    const calls: string[] = [];
    const initial = await openApp(databasePath, calls);
    let currentApp = initial.app;
    t.after(async () => {
      await currentApp.close();
      await rm(dir, { recursive: true, force: true });
    });
    const path = await createSession(initial.origin);
    const sessionId = path.slice(sessions.length + 1);
    const live = await follow(t, initial.origin, path);
    assert.equal((await live.next())?.type, "snapshot");

    failCommit(t, databasePath, sessionId, (event) => event.type === "turn/start", retire);

    const accepted = await prompt(initial.origin, path, "old");
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { accepted: true });
    const failedFrames = await live.through((frame) => frame.type === "agent/error");
    assert.deepEqual(failedFrames.map((frame) => frame.type === "event" ? frame.event.type : frame.type), [
      "agent/inbox/spliced",
      "agent/error",
    ]);
    assert.deepEqual(failedFrames.at(-1), {
      type: "agent/error",
      turn: null,
      message: "消息已排队，但启动执行失败",
    });
    assert.deepEqual(calls, []);
    const parked = await history(initial.origin, path);
    assert.deepEqual(parked.records.map(({ event }) => event.type), ["agent/inbox/spliced"]);
    const directory = sessionDirectorySnapshotSchema.parse(await (await fetch(initial.origin + sessions, {
      headers: { Connection: "close" },
    })).json());
    assert.equal(directory.sessions.find((entry) => entry.sessionId === sessionId)?.blank, false);

    let origin = initial.origin;
    let active = live;
    if (retire) {
      assert.equal(await live.next(), undefined);
      const otherWrite = await prompt(origin, path, "refused");
      assert.ok(otherWrite.status >= 500);
      await otherWrite.text();
      assert.deepEqual(await history(origin, path), parked);

      await initial.app.close();
      const reopened = await openApp(databasePath, calls);
      currentApp = reopened.app;
      origin = reopened.origin;
      active = await follow(t, origin, path);
      const snapshot = await active.next();
      assert.equal(snapshot?.type, "snapshot");
      assert.deepEqual(snapshot.records, parked.records);
    }

    const duplicate = await prompt(origin, path, "old");
    assert.equal(duplicate.status, 202);
    await duplicate.text();
    assert.deepEqual(await history(origin, path), parked);
    assert.deepEqual(calls, []);

    const wake = await prompt(origin, path, "new");
    assert.equal(wake.status, 202);
    await wake.text();
    const resumed = [
      ...await active.through(isTurnEnd),
      ...await active.through(isTurnEnd),
    ];
    assert.equal(resumed.filter((frame) => frame.type === "agent/error").length, 0);
    assert.deepEqual(calls, ["old", "new"]);
    const final = await history(origin, path);
    assert.deepEqual(final.records.flatMap(({ event }) =>
      event.type === "user/message" && event.data.source.kind === "user" && "requestId" in event.data
        ? [event.data.requestId] : []), ["old", "new"]);
    await active.close();
  });
}

test("活动 Turn 期间普通消息可持久排队，重连和重发复用已提交受理", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-inbox-active-"));
  const databasePath = join(dir, "inbox.sqlite");
  const holds = gate();
  const entered = gate();
  const calls: string[] = [];
  const { app, origin } = await openApp(databasePath, calls, async () => {
    entered.release();
    await holds.promise;
  });
  t.after(async () => {
    holds.release();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const path = await createSession(origin);
  const first = await prompt(origin, path, "first");
  assert.equal(first.status, 202);
  await first.text();
  await entered.promise;

  const pending = await prompt(origin, path, "pending");
  assert.equal(pending.status, 202);
  // 模拟请求方收不到响应正文，随后由重连和同编号重试恢复受理凭据。
  await pending.body?.cancel();
  const subscriber = await follow(t, origin, path);
  const snapshot = await subscriber.next();
  assert.equal(snapshot?.type, "snapshot");
  const enqueued = snapshot.records.at(-1)?.event;
  assert.ok(enqueued?.type === "agent/inbox/spliced" && enqueued.data.kind === "enqueue");
  assert.equal(enqueued.data.item.requestId, "pending");
  assert.equal(snapshot.records.filter(({ event }) => event.type === "turn/start").length, 1);
  const before = await history(origin, path);
  assert.deepEqual(snapshot.records, before.records);
  const duplicate = await prompt(origin, path, "pending");
  assert.equal(duplicate.status, 202);
  await duplicate.text();
  assert.deepEqual(await history(origin, path), before);

  failCommit(t, databasePath, path.slice(sessions.length + 1),
    (event) => event.type === "agent/inbox/spliced" && event.data.kind === "edit");
  const editPath = path + "/inbox/" + enqueued.data.item.id + "/actions";
  const edit = { operationId: "change-pending", action: "edit", text: "edited" };
  const failed = await post(origin, editPath, edit);
  assert.ok(failed.status >= 500);
  await failed.text();
  const afterFailure = await follow(t, origin, path);
  const failedSnapshot = await afterFailure.next();
  assert.equal(failedSnapshot?.type, "snapshot");
  assert.deepEqual(failedSnapshot.records, before.records);
  assert.equal(failedSnapshot.cursor, before.cursor);
  await afterFailure.close();

  const edited = await post(origin, editPath, edit);
  assert.equal(edited.status, 202);
  await edited.text();
  const updated = await subscriber.next();
  assert.ok(updated?.type === "event" && updated.event.type === "agent/inbox/spliced" &&
    updated.event.data.kind === "edit");
  assert.equal(updated.event.data.operationId, edit.operationId);
  assert.equal(updated.event.seq, before.cursor + 1);

  holds.release();
  await subscriber.through(isTurnEnd);
  await subscriber.through(isTurnEnd);
  assert.deepEqual(calls, ["first", "edited"]);
  await subscriber.close();
});

test("终态提交故障驱逐后，新运行对象不会兑现旧 Turn 登记的唤醒", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-inbox-fault-"));
  const databasePath = join(dir, "inbox.sqlite");
  const holds = gate();
  const entered = gate();
  const calls: string[] = [];
  const { app, origin } = await openApp(databasePath, calls, async () => {
    entered.release();
    await holds.promise;
  });
  t.after(async () => {
    holds.release();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const path = await createSession(origin);
  const live = await follow(t, origin, path);
  assert.equal((await live.next())?.type, "snapshot");
  const first = await prompt(origin, path, "cancelled");
  assert.equal(first.status, 202);
  await first.text();
  await entered.promise;

  const cancel = await post(origin, path + "/cancel", {});
  assert.equal(cancel.status, 202);
  await cancel.text();
  const queued = await prompt(origin, path, "parked");
  assert.equal(queued.status, 202);
  await queued.text();
  failCommit(t, databasePath, path.slice(sessions.length + 1),
    (event) => event.type === "turn/end" && event.data.turn === 1);
  holds.release();
  const frames = await live.through((frame) => frame.type === "agent/error");
  assert.deepEqual(frames.at(-1), { type: "agent/error", turn: 1, message: "本轮执行失败" });
  assert.equal(await live.next(), undefined);
  assert.deepEqual(calls, []);
  assert.equal((await history(origin, path)).records.some(({ event }) => event.type === "turn/end"), false);

  const cold = await follow(t, origin, path);
  const snapshot = await cold.next();
  assert.equal(snapshot?.type, "snapshot");
  const repaired = snapshot.records.at(-1)?.event;
  assert.ok(repaired?.type === "turn/end");
  assert.equal(repaired.data.reason.kind, "interrupted");
  const retry = await prompt(origin, path, "parked");
  assert.equal(retry.status, 202);
  await retry.text();
  assert.deepEqual(calls, []);
  assert.equal((await history(origin, path)).records.filter(({ event }) => event.type === "turn/start").length, 1);

  const wake = await prompt(origin, path, "wake");
  assert.equal(wake.status, 202);
  await wake.text();
  await cold.through(isTurnEnd);
  await cold.through(isTurnEnd);
  assert.deepEqual(calls, ["parked", "wake"]);
  await cold.close();
});

test("已引导但尚未领取的条目仍可编辑和移除", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mharness-inbox-steer-"));
  const holds = gate();
  const entered = gate();
  const calls: string[] = [];
  const { app, origin } = await openApp(join(dir, "inbox.sqlite"), calls, async () => {
    entered.release();
    await holds.promise;
  });
  t.after(async () => {
    holds.release();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const path = await createSession(origin);
  const first = await prompt(origin, path, "first");
  assert.equal(first.status, 202);
  await first.text();
  await entered.promise;
  for (const requestId of ["steered", "discarded"]) {
    const response = await prompt(origin, path, requestId);
    assert.equal(response.status, 202);
    await response.text();
  }

  const before = await history(origin, path);
  const items = before.records.flatMap(({ event }) =>
    event.type === "agent/inbox/spliced" && event.data.kind === "enqueue" ? [event.data.item] : []);
  const itemPath = (requestId: string) => {
    const item = items.find((entry) => entry.requestId === requestId);
    assert.ok(item);
    return path + "/inbox/" + item.id + "/actions";
  };
  for (const requestId of ["steered", "discarded"]) {
    const response = await post(origin, itemPath(requestId), { operationId: "steer-" + requestId, action: "steer" });
    assert.equal(response.status, 202);
    await response.text();
  }
  const edited = await post(origin, itemPath("steered"), { operationId: "edit", action: "edit", text: "edited" });
  assert.equal(edited.status, 202);
  await edited.text();
  const removed = await post(origin, itemPath("discarded"), { operationId: "remove", action: "remove" });
  assert.equal(removed.status, 202);
  await removed.text();

  const live = await follow(t, origin, path);
  assert.equal((await live.next())?.type, "snapshot");
  holds.release();
  await live.through(isTurnEnd);
  assert.deepEqual(calls, ["first", "edited"]);
  const final = await history(origin, path);
  assert.equal(final.records.filter(({ event }) => event.type === "turn/start").length, 1);
  await live.close();
});
