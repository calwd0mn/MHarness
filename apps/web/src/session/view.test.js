import { test } from "node:test";
import assert from "node:assert/strict";
import { messages, lastTurn } from "./view.ts";

test("新轮次开始后仍展示此前轮次失败", () => {
  const records = [
    { type: "event", event: { type: "turn/end", seq: 0, data: { turn: 1, reason: { kind: "error", error: { code: "UNKNOWN", message: "失败" } } } } },
    { type: "event", event: { type: "turn/start", seq: 1, data: { turn: 2 } } },
  ];
  assert.equal(messages({ records, settledNodeIds: {} })[0].text, "本轮失败：失败");
  assert.equal(lastTurn(records), "正在处理");
});

test("命令结果空白时显示默认终态，非空结果保留原文", async () => {
  const { commandCards } = await import("./view.ts");
  const records = ["success", "error", "success"].flatMap((kind, index) => [
    { type: "event", event: { seq: index * 2, type: "command/run", data: { commandId: String(index), name: "compact", source: { kind: "user" } } } },
    { type: "event", event: { seq: index * 2 + 1, type: "command/done", data: { commandId: String(index), kind, text: index === 2 ? " 原文 " : " \t " } } },
  ]);
  assert.deepEqual(commandCards({ records, inheritedEventCount: 0, status: "ready" }).map(card => card.result), ["已完成", "执行失败", " 原文 "]);
});

test("共享命令卡保留交错结果与继承缺失终态", async () => {
  const { commandCards } = await import("./view.ts");
  const event = (seq, type, data) => ({ type: "event", event: { seq, time: seq, type, data } });
  const records = [
    event(0, "command/run", { commandId: "a", name: "compact", source: { kind: "user" } }),
    event(1, "command/run", { commandId: "b", name: "compact", source: { kind: "user" } }),
    event(2, "compaction/summary", { sourceCommandId: "a", summary: "摘要" }),
    event(3, "compaction/end", { sourceCommandId: "a", status: "succeeded" }),
    event(4, "command/done", { commandId: "b", kind: "error", text: "忙碌" }),
    event(5, "command/run", { commandId: "c", name: "compact", source: { kind: "user" } }),
  ];
  const cards = commandCards({ records, inheritedEventCount: 6, status: "ready" });
  assert.deepEqual(cards.map(({ id, order, result, summary }) => ({ id, order, result, summary })), [
    { id: "a", order: 0, result: "已压缩", summary: "摘要" },
    { id: "b", order: 1, result: "忙碌", summary: undefined },
    { id: "c", order: 5, result: "结果未记录", summary: undefined },
  ]);
  records.push(event(6, "compaction/end", { sourceCommandId: "b", status: "failed" }));
  assert.equal(commandCards({ records, inheritedEventCount: 6, status: "ready" })[1].result, "忙碌");
});

test("hasActiveTurn 仅识别自有事件中未闭合的 turn/start，忽略继承前缀", async () => {
  const { hasActiveTurn } = await import("./view.ts");
  const start = (seq, turn = 1) => ({ type: "event", event: { seq, time: seq, type: "turn/start", data: { turn } } });
  const end = (seq, turn = 1) => ({ type: "event", event: { seq, time: seq, type: "turn/end", data: { turn, reason: { kind: "completed" } } } });

  assert.equal(hasActiveTurn([]), false);
  assert.equal(hasActiveTurn([start(0)]), true);
  assert.equal(hasActiveTurn([start(0), end(1)]), false);
  assert.equal(hasActiveTurn([start(0), end(1), start(2, 2)]), true);
  // fork 继承前缀中未闭合的 turn/start 不应判定为活动 Turn
  assert.equal(hasActiveTurn([start(0)], 1), false);
  assert.equal(hasActiveTurn([start(0), start(1, 2)], 1), true);
});

test("isSessionTurnRunning 精确判定运行态且在断线/跨会话/继承/重启孤儿态不死锁", async () => {
  const { isSessionTurnRunning } = await import("./view.ts");
  const start = (seq, turn = 1) => ({ type: "event", event: { seq, time: seq, type: "turn/start", data: { turn } } });
  const readyIdle = { sessionId: "s1", status: "ready", records: [], inheritedEventCount: 0 };
  const readyActive = { sessionId: "s1", status: "ready", records: [start(0)], inheritedEventCount: 0 };

  // selected === null 恒返回 false
  assert.equal(isSessionTurnRunning({ selected: null, directoryRunning: true, state: readyActive, isCompacting: true, submissionStatus: "accepted", confirmedRecord: false }), false);

  // directoryRunning === true 返回 true
  assert.equal(isSessionTurnRunning({ selected: "s1", directoryRunning: true, state: readyIdle, isCompacting: false }), true);

  // ready + 自有未闭合 turn/start 返回 true
  assert.equal(isSessionTurnRunning({ selected: "s1", directoryRunning: false, state: readyActive, isCompacting: false }), true);
  // 继承前缀未闭合 turn/start 返回 false
  assert.equal(isSessionTurnRunning({ selected: "s1", directoryRunning: false, state: { ...readyActive, inheritedEventCount: 1 }, isCompacting: false }), false);
  // failed / syncing / sessionId 不匹配 返回 false
  assert.equal(isSessionTurnRunning({ selected: "s1", directoryRunning: false, state: { ...readyActive, status: "failed" }, isCompacting: false }), false);
  assert.equal(isSessionTurnRunning({ selected: "s1", directoryRunning: false, state: { ...readyActive, status: "syncing" }, isCompacting: false }), false);
  assert.equal(isSessionTurnRunning({ selected: "s2", directoryRunning: false, state: readyActive, isCompacting: false }), false);

  // isCompacting === true 返回 true
  assert.equal(isSessionTurnRunning({ selected: "s1", directoryRunning: false, state: readyIdle, isCompacting: true }), true);

  // submissionStatus === "accepted" && !confirmedRecord：正常等待同步（directoryRunning 尚未更新或 syncing）返回 true
  assert.equal(isSessionTurnRunning({ selected: "s1", directoryRunning: undefined, state: readyIdle, isCompacting: false, submissionStatus: "accepted", confirmedRecord: false }), true);
  assert.equal(isSessionTurnRunning({ selected: "s1", directoryRunning: false, state: { ...readyIdle, status: "syncing" }, isCompacting: false, submissionStatus: "accepted", confirmedRecord: false }), true);
  // 重启孤儿态（ready 无活动 Turn 且 directoryRunning === false）返回 false
  assert.equal(isSessionTurnRunning({ selected: "s1", directoryRunning: false, state: readyIdle, isCompacting: false, submissionStatus: "accepted", confirmedRecord: false }), false);
  // 断线失败态（failed 且 directoryRunning === false）返回 false
  assert.equal(isSessionTurnRunning({ selected: "s1", directoryRunning: false, state: { ...readyIdle, status: "failed" }, isCompacting: false, submissionStatus: "accepted", confirmedRecord: false }), false);
  // confirmedRecord 为 true 时不再由 accepted 支撑运行态
  assert.equal(isSessionTurnRunning({ selected: "s1", directoryRunning: undefined, state: readyIdle, isCompacting: false, submissionStatus: "accepted", confirmedRecord: true }), false);
});

test("lastTurn 将 turn/start 与全部 turn/end reason.kind 映射为自然中文", () => {
  const endRecord = (reason) => [{ type: "event", event: { seq: 1, time: 1, type: "turn/end", data: { turn: 1, reason } } }];
  assert.equal(lastTurn([{ type: "event", event: { seq: 0, time: 0, type: "turn/start", data: { turn: 1 } } }]), "正在处理");
  assert.equal(lastTurn(endRecord({ kind: "completed" })), "已完成");
  assert.equal(lastTurn(endRecord({ kind: "aborted" })), "已取消");
  assert.equal(lastTurn(endRecord({ kind: "blocked" })), "已阻塞");
  assert.equal(lastTurn(endRecord({ kind: "max-tokens" })), "已达上限");
  assert.equal(lastTurn(endRecord({ kind: "interrupted" })), "已中断");
  assert.equal(lastTurn(endRecord({ kind: "error", error: { code: "UNKNOWN", message: "模型失败" } })), "失败：模型失败");
});

test("commandCards 为每个命令卡派生准确的语义状态 state", async () => {
  const { commandCards } = await import("./view.ts");
  const event = (seq, type, data) => ({ type: "event", event: { seq, time: seq, type, data } });
  const records = [
    event(0, "command/run", { commandId: "inh", name: "compact", source: { kind: "user" } }),
    event(1, "command/run", { commandId: "ok-custom", name: "compact", source: { kind: "user" } }),
    event(2, "command/done", { commandId: "ok-custom", kind: "success", text: "自定义成功文案" }),
    event(3, "command/run", { commandId: "err-cmd", name: "compact", source: { kind: "user" } }),
    event(4, "command/done", { commandId: "err-cmd", kind: "error", text: "忙碌" }),
    event(5, "command/run", { commandId: "cmp-ok", name: "compact", source: { kind: "user" } }),
    event(6, "compaction/end", { sourceCommandId: "cmp-ok", status: "succeeded" }),
    event(7, "command/run", { commandId: "cmp-fail", name: "compact", source: { kind: "user" } }),
    event(8, "compaction/end", { sourceCommandId: "cmp-fail", status: "failed" }),
    event(9, "command/run", { commandId: "cmp-cancel", name: "compact", source: { kind: "user" } }),
    event(10, "compaction/end", { sourceCommandId: "cmp-cancel", status: "cancelled" }),
    event(11, "command/run", { commandId: "running", name: "compact", source: { kind: "user" } }),
  ];

  const readyCards = commandCards({ records, inheritedEventCount: 1, status: "ready" });
  assert.deepEqual(
    readyCards.map((c) => [c.id, c.state]),
    [
      ["inh", "warning"],
      ["ok-custom", "done"],
      ["err-cmd", "error"],
      ["cmp-ok", "done"],
      ["cmp-fail", "error"],
      ["cmp-cancel", "warning"],
      ["running", "ongoing"],
    ],
  );

  const failedSyncCards = commandCards({ records: [event(0, "command/run", { commandId: "x", name: "compact", source: { kind: "user" } })], inheritedEventCount: 0, status: "failed" });
  assert.equal(failedSyncCards[0].state, "warning");
});

test("草稿优先读取预计算 text/reasoning，兼容仅含 chunks 的旧结构", () => {
  const draft = { attemptId: "d", turn: 1, step: 1, nextIndex: 2, nodeId: "d", chunks: [{ type: "text", delta: "旧" }, { type: "reasoning", delta: "旧想" }] };
  const precomputed = messages({ records: [], settledNodeIds: {}, draft: { ...draft, text: "新文本", reasoning: "新推理" } });
  assert.equal(precomputed.at(-1).text, "新文本");
  assert.equal(precomputed.at(-1).reasoning, "新推理");
  const legacy = messages({ records: [], settledNodeIds: {}, draft });
  assert.equal(legacy.at(-1).text, "旧");
  assert.equal(legacy.at(-1).reasoning, "旧想");
});

test("activeTurnInfo 只返回自有未闭合 Turn 的编号与时间", async () => {
  const { activeTurnInfo } = await import("./view.ts");
  const event = (seq, type, data, time = seq + 1) => ({ type: "event", event: { seq, time, type, data } });
  assert.equal(activeTurnInfo([], 0), undefined);
  const open = [event(0, "turn/start", { turn: 1 }, 111), event(1, "step/start", { turn: 1, step: 1 })];
  assert.deepEqual(activeTurnInfo(open, 0), { turn: 1, time: 111 });
  assert.equal(activeTurnInfo(open, 2), undefined, "继承前缀中的 Turn 不视为自有");
  const closed = [...open, event(2, "turn/end", { turn: 1, reason: { kind: "completed" } })];
  assert.equal(activeTurnInfo(closed, 0), undefined);
  const next = [...closed, event(3, "turn/start", { turn: 2 }, 444)];
  assert.deepEqual(activeTurnInfo(next, 0), { turn: 2, time: 444 });
});

test("resolveTurnStartEpochMs 仅沿用真实近期毫秒时间戳，合成或超前过期时间回退到观察时间", async () => {
  const { resolveTurnStartEpochMs } = await import("./view.ts");
  const now = 1_700_000_100_000;
  const observed = 1_700_000_090_000;
  assert.equal(resolveTurnStartEpochMs(1_700_000_000_000, observed, now), 1_700_000_000_000);
  assert.equal(resolveTurnStartEpochMs(1, observed, now), observed);
  assert.equal(resolveTurnStartEpochMs(2, observed, now), observed);
  assert.equal(resolveTurnStartEpochMs(undefined, observed, now), observed);
  assert.equal(resolveTurnStartEpochMs(Number.NaN, observed, now), observed);
  assert.equal(resolveTurnStartEpochMs(now + 60_001, observed, now), observed, "明显超前");
  assert.equal(resolveTurnStartEpochMs(now + 60_000, observed, now), now + 60_000);
  assert.equal(resolveTurnStartEpochMs(now - 86_400_001, observed, now), observed, "超过一天视为过期");
  assert.equal(resolveTurnStartEpochMs(now - 86_400_000, observed, now), now - 86_400_000);
});

test("formatElapsedDuration 输出自然中文耗时", async () => {
  const { formatElapsedDuration } = await import("./view.ts");
  assert.equal(formatElapsedDuration(15_000), "15 秒");
  assert.equal(formatElapsedDuration(15_999), "15 秒");
  assert.equal(formatElapsedDuration(65_000), "1 分 5 秒");
  assert.equal(formatElapsedDuration(120_000), "2 分 0 秒");
});

test("messages 在 user/message 上保留图片与通用文件附件块", () => {
  const imgBlock = {
    type: "image",
    attachment: {
      attachmentId: `sha256:${"a".repeat(64)}`,
      mediaType: "image/png",
      bytes: 1200,
      width: 100,
      height: 80,
      name: "shot.png",
    },
  };
  const fileBlock = {
    type: "file",
    attachment: {
      attachmentId: `sha256:${"b".repeat(64)}`,
      name: "notes.txt",
      bytes: 256,
      mediaType: "text/plain",
    },
  };
  const records = [
    {
      type: "event",
      event: {
        seq: 0,
        time: 1,
        type: "user/message",
        surfaceOp: "append",
        data: {
          id: "u-0",
          role: "user",
          source: { kind: "user" },
          turn: 1,
          requestId: "r-0",
          content: [imgBlock, fileBlock],
        },
      },
    },
  ];
  const list = messages({ records, settledNodeIds: {} });
  assert.equal(list.length, 1);
  assert.equal(list[0].text, "");
  assert.deepEqual(list[0].attachments, [imgBlock, fileBlock]);
});
