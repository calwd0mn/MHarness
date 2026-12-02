import { test } from "node:test";
import assert from "node:assert/strict";
import * as titles from "./titles.ts";

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    values,
  };
}

const userEvent = (seq, text, extra = {}) => ({
  type: "event",
  event: {
    seq,
    time: seq + 1,
    type: "user/message",
    surfaceOp: "append",
    data: { id: `u-${seq}`, role: "user", source: { kind: "user" }, turn: 1, requestId: `r-${seq}`, content: [{ type: "text", text }] },
    ...extra,
  },
});

test("extractTitleSnippet 压缩空白并按 Unicode 码点截取前 24 个字符", () => {
  assert.equal(titles.extractTitleSnippet("   \n\t  "), null);
  assert.equal(titles.extractTitleSnippet("  第一行\n\n  第二行\t内容  "), "第一行 第二行 内容");
  // 25 个码点（含代理对 emoji），截取 24 个码点不劈裂代理对
  const emoji25 = "🚀".repeat(25);
  assert.equal(Array.from(titles.extractTitleSnippet(emoji25)).length, 24);
  assert.equal(titles.extractTitleSnippet(emoji25), "🚀".repeat(24));
});

test("标题优先级：inherited-message < first-message < summary，自有消息覆盖分支继承标题", () => {
  const store = memoryStorage();
  titles.saveTitle(store, "child-1", "父会话的继承消息", "inherited-message", 100);
  assert.equal(titles.resolveSessionTitle(titles.loadTitles(store), "child-1"), "父会话的继承消息");

  // 自有首条消息覆盖继承标题
  titles.saveTitle(store, "child-1", "子会话自己的第一条消息", "first-message", 200);
  assert.equal(titles.resolveSessionTitle(titles.loadTitles(store), "child-1"), "子会话自己的第一条消息");

  // 后续自有消息不覆盖已有的 first-message 标题，较低优先级也不能回覆盖
  titles.saveTitle(store, "child-1", "子会话的第二条消息", "first-message", 250);
  assert.equal(titles.resolveSessionTitle(titles.loadTitles(store), "child-1"), "子会话自己的第一条消息");
  titles.saveTitle(store, "child-1", "迟到的继承消息", "inherited-message", 300);
  assert.equal(titles.resolveSessionTitle(titles.loadTitles(store), "child-1"), "子会话自己的第一条消息");

  // summary 覆盖 first-message 且允许刷新，之后 first-message 不能覆盖 summary
  titles.saveTitle(store, "child-1", "AI 摘要标题", "summary", 400);
  assert.equal(titles.resolveSessionTitle(titles.loadTitles(store), "child-1"), "AI 摘要标题");
  titles.saveTitle(store, "child-1", "更新后的摘要标题", "summary", 450);
  assert.equal(titles.resolveSessionTitle(titles.loadTitles(store), "child-1"), "更新后的摘要标题");
  titles.saveTitle(store, "child-1", "另一条消息", "first-message", 500);
  assert.equal(titles.resolveSessionTitle(titles.loadTitles(store), "child-1"), "更新后的摘要标题");
});

test("deriveTitleFromRecords 优先提取自有真实用户消息，分支无自有消息时降级继承前缀", () => {
  const inheritedOnly = [userEvent(0, "父会话问题"), userEvent(1, "父会话追问")];
  assert.deepEqual(titles.deriveTitleFromRecords(inheritedOnly, 2), {
    title: "父会话问题",
    source: "inherited-message",
  });

  const withOwn = [...inheritedOnly, userEvent(2, "   "), userEvent(3, "子会话首条自有问题")];
  assert.deepEqual(titles.deriveTitleFromRecords(withOwn, 2), {
    title: "子会话首条自有问题",
    source: "first-message",
  });

  // 忽略非 append 或非 user source 的记录
  const nonUser = [{
    type: "event",
    event: { seq: 0, time: 1, type: "user/message", surfaceOp: "replace", data: { id: "u", role: "user", source: { kind: "user" }, turn: 1, requestId: "r", content: [{ type: "text", text: "忽略" }] } },
  }];
  assert.equal(titles.deriveTitleFromRecords(nonUser, 0), null);
});

test("冷历史非空会话回退为短 ID 稳定名称，目录重排不跳号", () => {
  const map = titles.loadTitles(memoryStorage());
  const ids = ["abcdef123456", "987654fedcba"];
  const before = ids.map((id) => [id, titles.resolveSessionTitle(map, id)]);
  const reordered = [...ids].reverse().map((id) => [id, titles.resolveSessionTitle(map, id)]);
  assert.deepEqual(before, [
    ["abcdef123456", "会话 · abcdef"],
    ["987654fedcba", "会话 · 987654"],
  ]);
  assert.deepEqual(reordered, [...before].reverse());
});

test("容忍存储读写异常与损坏 JSON，过滤非法条目", () => {
  const broken = memoryStorage({ [titles.TITLES_STORAGE_KEY]: "{not-json" });
  assert.deepEqual(titles.loadTitles(broken), {});

  const partial = memoryStorage({
    [titles.TITLES_STORAGE_KEY]: JSON.stringify({
      ok: { title: "有效标题", source: "first-message", updatedAt: 10 },
      badSource: { title: "坏来源", source: "unknown", updatedAt: 10 },
      emptyTitle: { title: "  ", source: "first-message", updatedAt: 10 },
      badTime: { title: "坏时间", source: "summary", updatedAt: "nope" },
    }),
  });
  assert.deepEqual(titles.loadTitles(partial), {
    ok: { title: "有效标题", source: "first-message", updatedAt: 10 },
  });

  const throwing = {
    getItem() { throw new Error("denied"); },
    setItem() { throw new Error("quota"); },
  };
  assert.deepEqual(titles.loadTitles(throwing), {});
  assert.doesNotThrow(() => {
    const result = titles.saveTitle(throwing, "s1", "标题内容", "first-message", 10);
    assert.equal(result.s1.title, "标题内容");
  });
  assert.deepEqual(titles.loadTitles(undefined), {});
});

test("formatRelativeTime 输出紧凑中文相对时间并保护边界值", () => {
  const now = new Date(2026, 10, 29, 12, 0, 0).getTime();
  assert.equal(titles.formatRelativeTime(now, now), "刚刚");
  assert.equal(titles.formatRelativeTime(now + 5000, now), "刚刚");
  assert.equal(titles.formatRelativeTime(now - 59_000, now), "刚刚");
  assert.equal(titles.formatRelativeTime(now - 60_000, now), "1 分钟前");
  assert.equal(titles.formatRelativeTime(now - 45 * 60_000, now), "45 分钟前");
  assert.equal(titles.formatRelativeTime(now - 3 * 3_600_000, now), "3 小时前");
  assert.equal(titles.formatRelativeTime(now - 2 * 86_400_000, now), "2 天前");
  assert.equal(titles.formatRelativeTime(new Date(2026, 9, 15, 8, 0, 0).getTime(), now), "10月15日");
  assert.equal(titles.formatRelativeTime(new Date(2025, 11, 31, 8, 0, 0).getTime(), now), "2025/12/31");
  assert.equal(titles.formatRelativeTime(Number.NaN, now), "");
});

const enqueueEvent = (seq, id, text) => ({
  type: "event",
  event: {
    seq,
    time: seq + 1,
    type: "agent/inbox/spliced",
    data: {
      kind: "enqueue",
      item: { id, requestId: `req-${seq}`, content: [{ type: "text", text }] },
    },
  },
});

test("deriveTitleFromRecords 支持自有首条 enqueue 兜底，编辑与移除不改写，正式消息优先于入队", () => {
  // 继承的 enqueue 不应作为自有标题
  const inheritedEnqueue = [enqueueEvent(0, "inh-1", "父会话待发")];
  assert.equal(titles.deriveTitleFromRecords(inheritedEnqueue, 1), null);

  // 尚无自有正式消息时，取首条自有 enqueue；后续 edit/remove 不影响首条标题
  const ownQueued = [
    enqueueEvent(0, "inh-1", "父会话待发"),
    enqueueEvent(1, "own-1", "首条待发标题"),
    {
      type: "event",
      event: {
        seq: 2,
        time: 3,
        type: "agent/inbox/spliced",
        data: { kind: "edit", operationId: "op-1", itemId: "own-1", content: [{ type: "text", text: "编辑后的文本" }] },
      },
    },
    {
      type: "event",
      event: {
        seq: 3,
        time: 4,
        type: "agent/inbox/spliced",
        data: { kind: "remove", operationId: "op-2", itemId: "own-1" },
      },
    },
  ];
  assert.deepEqual(titles.deriveTitleFromRecords(ownQueued, 1), {
    title: "首条待发标题",
    source: "first-message",
  });

  // 同时存在自有正式用户消息与自有 enqueue 时，正式消息优先
  const both = [
    enqueueEvent(0, "own-1", "待发标题"),
    userEvent(1, "正式用户消息"),
  ];
  assert.deepEqual(titles.deriveTitleFromRecords(both, 0), {
    title: "正式用户消息",
    source: "first-message",
  });
});

test("deriveTitleFromRecords 对纯图片与纯文件首条自有消息或入队生成兜底标题", () => {
  const imgBlock = {
    type: "image",
    attachment: {
      attachmentId: `sha256:${"a".repeat(64)}`,
      mediaType: "image/png",
      bytes: 1200,
      width: 64,
      height: 64,
      name: "pic.png",
    },
  };
  const fileBlock = {
    type: "file",
    attachment: {
      attachmentId: `sha256:${"b".repeat(64)}`,
      name: "report.csv",
      bytes: 2048,
    },
  };

  const imageOnlyUser = [{
    type: "event",
    event: {
      seq: 0,
      time: 1,
      type: "user/message",
      surfaceOp: "append",
      data: { id: "u-img", role: "user", source: { kind: "user" }, turn: 1, requestId: "r-img", content: [imgBlock] },
    },
  }];
  assert.deepEqual(titles.deriveTitleFromRecords(imageOnlyUser, 0), {
    title: "[图片]",
    source: "first-message",
  });

  const fileOnlyEnqueue = [{
    type: "event",
    event: {
      seq: 0,
      time: 1,
      type: "agent/inbox/spliced",
      data: {
        kind: "enqueue",
        item: { id: "q-file", requestId: "r-file", content: [fileBlock] },
      },
    },
  }];
  assert.deepEqual(titles.deriveTitleFromRecords(fileOnlyEnqueue, 0), {
    title: "[文件] report.csv",
    source: "first-message",
  });
});
