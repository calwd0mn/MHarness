import assert from "node:assert/strict";
import { test } from "node:test";
import { Session } from "@mharness/session/server";
import type { AgentManager } from "../agent/manager.ts";
import { ReActAgent } from "../agent/react-agent.ts";
import { followSession } from "./follow.ts";

function emptyManager(): Pick<AgentManager, "get" | "onLoaded"> {
  return { get: () => undefined, onLoaded: () => () => {} };
}

function observedAgent(session: Session): ReActAgent {
  return new ReActAgent(session, async () => {}, {
    id: session.header.sessionId,
    header: session.header,
    access: "write",
    inheritedEventCount: 0,
    bind: () => {},
    read: async () => session.snapshot().events,
    append: async () => {},
    flush: async () => {},
    close: async () => {},
  });
}

test("快照读取失败只交付一个终止帧并释放观察", async () => {
  let released = false;
  const manager = { ...emptyManager(), onLoaded: () => () => { released = true; } };
  const frames = [];
  for await (const frame of followSession(manager, async () => { throw new Error("private"); }, "s", new AbortController().signal)) {
    frames.push(frame);
  }
  assert.equal(frames.length, 1);
  assert.match(frames[0] ?? "", /"type":"error"/);
  assert.doesNotMatch(frames[0] ?? "", /private/);
  assert.equal(released, true);
});

test("持久快照等待期间首次加载的内存前缀原子接管观察", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const agent = observedAgent(session);
  let loaded: ((value: ReActAgent) => void) | undefined;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const manager = { get: () => undefined, onLoaded: (listener: (value: ReActAgent) => void) => { loaded = listener; return () => {}; } };
  const signal = new AbortController();
  const stream = followSession(manager, async () => {
    await gate;
    return { sessionId: "s", inheritedEventCount: 0, cursor: -1, records: [] };
  }, "s", signal.signal);
  try {
    const first = stream.next();
    assert.ok(loaded);
    loaded(agent);
    session.append({ type: "turn/start", data: { turn: 1 } });
    release?.();
    const snapshot = await first;
    assert.match(snapshot.value ?? "", /"cursor":0/);
    assert.match(snapshot.value ?? "", /"type":"turn\/start"/);
    session.append({ type: "step/start", data: { turn: 1, step: 1 } });
    assert.match((await stream.next()).value ?? "", /"seq":1/);
  } finally {
    signal.abort();
    await stream.return(undefined);
    await agent.stop();
  }
});

test("来源事件缺号时在异常事件前终止发送", async () => {
  const agent = observedAgent(new Session({ sessionId: "s", createdAt: 1 }));
  let publish: Parameters<ReActAgent["onObservation"]>[0] | undefined;
  let released = false;
  agent.onObservation = (listener) => {
    publish = listener;
    return () => { released = true; };
  };
  const stream = followSession({ get: () => agent, onLoaded: () => () => {} }, async () => undefined, "s", new AbortController().signal);
  await stream.next();
  assert.ok(publish);
  publish({ type: "event", event: { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } } });
  const failure = await stream.next();
  assert.match(failure.value ?? "", /"expectedSeq":0,"actualSeq":1/);
  assert.doesNotMatch(failure.value ?? "", /"type":"turn\/start"/);
  assert.equal((await stream.next()).done, true);
  assert.equal(released, true);
  await agent.stop();
});

test("慢消费者的待发送窗口超限后以终止错误要求重新同步", async () => {
  const agent = observedAgent(new Session({ sessionId: "s", createdAt: 1 }));
  let publish: Parameters<ReActAgent["onObservation"]>[0] | undefined;
  agent.onObservation = (listener) => { publish = listener; return () => {}; };
  const stream = followSession({ get: () => agent, onLoaded: () => () => {} }, async () => undefined, "s", new AbortController().signal);
  await stream.next();
  assert.ok(publish);
  publish({ type: "assistant-stream", frame: {
    type: "chunk", attemptId: "a", revision: 1, index: 0, time: 1,
    chunk: { type: "text-delta", index: 0, text: "x".repeat(1_048_576) },
  } });
  const result = await stream.next();
  assert.match(result.value ?? "", /"type":"error"/);
  assert.doesNotMatch(result.value ?? "", /"type":"chunk"/);
  assert.equal((await stream.next()).done, true);
  await agent.stop();
});

test("冷快照在 yield initial 暂停期间触发 onLoaded 时无缝补放构造期后缀且不重复", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 }, {
    seed: {
      kind: "restore",
      inheritedEventCount: 0,
      events: [
        { type: "turn/start", seq: 0, time: 10, data: { turn: 1 } },
        { type: "turn/end", seq: 1, time: 10, data: { turn: 1, reason: { kind: "interrupted" } } },
      ],
    },
  });
  const agent = observedAgent(session);
  let onLoadedListener: ((value: ReActAgent) => void) | undefined;
  const manager = {
    get: () => undefined,
    onLoaded: (listener: (value: ReActAgent) => void) => {
      onLoadedListener = listener;
      return () => {};
    },
  };
  const signal = new AbortController();
  // 模拟冷快照只读到 seq=0（尚未包含 seq=1 的确定性收尾）
  const stream = followSession(manager, async () => ({
    sessionId: "s",
    inheritedEventCount: 0,
    cursor: 0,
    records: [{ type: "event", event: { type: "turn/start", seq: 0, time: 10, data: { turn: 1 } } }],
  }), "s", signal.signal);
  try {
    // 消费首帧后生成器暂停在 `yield initial`
    const first = await stream.next();
    assert.match(first.value ?? "", /"cursor":0/);
    assert.ok(onLoadedListener);
    // 在生成器停留在 `yield initial` 期间触发加载并紧接着追加新 Turn 事件
    onLoadedListener(agent);
    session.append({ type: "turn/start", data: { turn: 2 } });

    const second = await stream.next();
    assert.match(second.value ?? "", /"seq":1/);
    assert.match(second.value ?? "", /"type":"turn\/end"/);

    const third = await stream.next();
    assert.match(third.value ?? "", /"seq":2/);
    assert.match(third.value ?? "", /"type":"turn\/start"/);
  } finally {
    signal.abort();
    await stream.return(undefined);
    await agent.stop();
  }
});

test("冷快照已包含确定性收尾时 onLoaded 幂等跳过不高于 cursor 的事件并无缝衔接新 Turn", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 }, {
    seed: {
      kind: "restore",
      inheritedEventCount: 0,
      events: [
        { type: "turn/start", seq: 0, time: 10, data: { turn: 1 } },
        { type: "turn/end", seq: 1, time: 10, data: { turn: 1, reason: { kind: "interrupted" } } },
      ],
    },
  });
  const agent = observedAgent(session);
  let onLoadedListener: ((value: ReActAgent) => void) | undefined;
  const manager = {
    get: () => undefined,
    onLoaded: (listener: (value: ReActAgent) => void) => {
      onLoadedListener = listener;
      return () => {};
    },
  };
  const signal = new AbortController();
  const stream = followSession(manager, async () => ({
    sessionId: "s",
    inheritedEventCount: 0,
    cursor: 1,
    records: [
      { type: "event", event: { type: "turn/start", seq: 0, time: 10, data: { turn: 1 } } },
      { type: "event", event: { type: "turn/end", seq: 1, time: 10, data: { turn: 1, reason: { kind: "interrupted" } } } },
    ],
  }), "s", signal.signal);
  try {
    const first = await stream.next();
    assert.match(first.value ?? "", /"cursor":1/);
    const waiting = stream.next();
    // 稍后触发 onLoaded 并追加 seq=2
    await Promise.resolve();
    assert.ok(onLoadedListener);
    onLoadedListener(agent);
    session.append({ type: "turn/start", data: { turn: 2 } });

    const next = await waiting;
    assert.match(next.value ?? "", /"seq":2/);
    assert.match(next.value ?? "", /"type":"turn\/start"/);
  } finally {
    signal.abort();
    await stream.return(undefined);
    await agent.stop();
  }
});

test("onLoaded 补放构造期后缀超出待发送窗口上限时发出终止同步错误", async () => {
  const bigText = "x".repeat(1_048_576);
  const session = new Session({ sessionId: "s", createdAt: 1 }, {
    seed: {
      kind: "restore",
      inheritedEventCount: 0,
      events: [
        { type: "turn/start", seq: 0, time: 10, data: { turn: 1 } },
        {
          type: "user/message",
          seq: 1,
          time: 11,
          surfaceOp: "append",
          data: { id: "u1", role: "user", source: { kind: "user" }, turn: 1, requestId: "r1", content: [{ type: "text", text: bigText }] },
        },
      ],
    },
  });
  const agent = observedAgent(session);
  let onLoadedListener: ((value: ReActAgent) => void) | undefined;
  const manager = {
    get: () => undefined,
    onLoaded: (listener: (value: ReActAgent) => void) => {
      onLoadedListener = listener;
      return () => {};
    },
  };
  const signal = new AbortController();
  const stream = followSession(manager, async () => ({
    sessionId: "s",
    inheritedEventCount: 0,
    cursor: 0,
    records: [{ type: "event", event: { type: "turn/start", seq: 0, time: 10, data: { turn: 1 } } }],
  }), "s", signal.signal);
  try {
    await stream.next();
    const waiting = stream.next();
    await Promise.resolve();
    assert.ok(onLoadedListener);
    onLoadedListener(agent);

    const failure = await waiting;
    assert.match(failure.value ?? "", /"type":"error"/);
    assert.match(failure.value ?? "", /"code":"follow_sync_failed"/);
    assert.equal((await stream.next()).done, true);
  } finally {
    signal.abort();
    await stream.return(undefined);
    await agent.stop();
  }
});

test("在线 agent 发出 agent/error 后被 stop 时先交付缓冲帧再正常结束并释放监听", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const agent = observedAgent(session);
  let publish: Parameters<ReActAgent["onObservation"]>[0] | undefined;
  let obsReleased = false;
  let loadedReleased = false;
  let stopReleased = false;
  const origOnObservation = agent.onObservation.bind(agent);
  agent.onObservation = (listener) => {
    publish = listener;
    const off = origOnObservation(listener);
    return () => { obsReleased = true; off(); };
  };
  const origOnStopped = agent.onStopped.bind(agent);
  agent.onStopped = (listener) => {
    const off = origOnStopped(listener);
    return () => { stopReleased = true; off(); };
  };
  const manager = {
    get: () => agent,
    onLoaded: () => () => { loadedReleased = true; },
  };
  const signal = new AbortController();
  const stream = followSession(manager, async () => undefined, "s", signal.signal);
  try {
    const snapshot = await stream.next();
    assert.equal(snapshot.done, false);
    assert.match(snapshot.value ?? "", /"type":"snapshot"/);
    assert.ok(publish);

    // 模拟驱逐前先发出 agent/error，紧接着 agent.stop() 结束运行对象。
    publish({ type: "agent/error", turn: 1, message: "本轮执行失败" });
    await agent.stop();

    const errFrame = await stream.next();
    assert.equal(errFrame.done, false);
    assert.match(errFrame.value ?? "", /"type":"agent\/error"/);
    assert.match(errFrame.value ?? "", /"turn":1/);

    const ended = await Promise.race([
      stream.next(),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("followSession 未在 agent.stop() 后主动结束")), 1_000);
        timer.unref();
      }),
    ]);
    assert.equal(ended.done, true);
    assert.equal(obsReleased, true);
    assert.equal(stopReleased, true);
    assert.equal(loadedReleased, true);
  } finally {
    signal.abort();
    await stream.return(undefined);
    await agent.stop();
  }
});

test("连接到已停止的 agent 时交付首帧快照后立即正常结束并释放监听", async () => {
  const session = new Session({ sessionId: "s", createdAt: 1 });
  const agent = observedAgent(session);
  await agent.stop();
  assert.equal(agent.stopped, true);
  let loadedReleased = false;
  let obsReleased = false;
  const origOnObservation = agent.onObservation.bind(agent);
  agent.onObservation = (listener) => {
    const off = origOnObservation(listener);
    return () => { obsReleased = true; off(); };
  };
  const manager = {
    get: () => agent,
    onLoaded: () => () => { loadedReleased = true; },
  };
  const signal = new AbortController();
  const stream = followSession(manager, async () => undefined, "s", signal.signal);
  try {
    const snapshot = await stream.next();
    assert.equal(snapshot.done, false);
    assert.match(snapshot.value ?? "", /"type":"snapshot"/);

    const ended = await Promise.race([
      stream.next(),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("followSession 未在已停止 agent 快照后主动结束")), 1_000);
        timer.unref();
      }),
    ]);
    assert.equal(ended.done, true);
    assert.equal(obsReleased, true);
    assert.equal(loadedReleased, true);
  } finally {
    signal.abort();
    await stream.return(undefined);
  }
});
