# frontend-ux-visual-refinement 第二批（2.1 + 2.2）会话标题缓存与 Composer 合一按钮 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 每个行为先写测试并确认其因预期原因失败，再写最小实现转绿（`test-driven-development`）。

**Goal:** 交付纯 TypeScript（零 JSX/CSS 导入）的会话标题渐进缓存与相对时间模块（`2.1`），并重构 `Composer` 与无死锁运行态判定（`2.2`：自动增高无拖拽手柄、`Enter` 提交 / `Shift+Enter` 换行 / IME 守卫、右下角圆形纯图标「发送 / 停止」合一按钮、`409 agent_busy` 内联取消兜底、升级测试按钮查询辅助）。

**Architecture:**
- `2.1` 落在 `apps/web/src/session/titles.ts`，零 JSX/CSS 依赖且仅使用 Node 24 strip-only 兼容的 TypeScript 语法（无参数属性、无 enum），由 `node --test src/session/*.test.js` 直接运行。本批交付模块与单测，在 `3.1` 接入侧栏与顶栏。
- `2.2` 将无死锁运行态判定拆为纯函数 `hasActiveTurn` / `isSessionTurnRunning`（放在 `apps/web/src/session/view.ts`），`useCompaction` 显式导出有界布尔值 `isCompacting`，`useConversation` 组合导出 `isTurnRunning` 并允许 `send(event?: FormEvent)` 无事件调用；`Composer` 复用第一批的 `useImeGuard`，实现自动伸缩、键盘守卫与圆形纯图标主按钮，并预留 `canQueueWhenRunning` / `onQueue` Props；`MessageStream` 在收到 `409 agent_busy` 且 `!isTurnRunning` 时在忙碌提示旁提供内联「取消任务」兜底。顶栏既有「取消任务」与「关闭会话」暂保留至 `3.1` 切换。

**Tech Stack:** React 19、TypeScript 5.9（strict + verbatimModuleSyntax）、Vite 7、Vitest 5 + jsdom 31、Node 24 `--test`。

**范围与边界**
- 本批仅覆盖 `tasks.md` 的 `2.1`、`2.2`；不移除顶栏「关闭会话」/「取消任务」、不改惰性新建或侧栏折叠（留给 `3.1`）。
- 起始提交：`8139560`（分支 `feat/frontend-ux-visual-refinement`，承接第一批 `b590302..8139560`）。
- 工作区仍有与本变更无关的 6 个未暂存改动与 2 个已暂存旧计划；每次提交必须显式指定 `-- <paths>`，严禁 `git add -A` 或不带路径提交。

---

### Task 1（2.1）: 纯 TS 会话标题缓存与相对时间模块

**Files:** Create `apps/web/src/session/titles.ts`、`apps/web/src/session/titles.test.js`。

- [ ] **Step 1: 写失败测试** — `apps/web/src/session/titles.test.js`

```js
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
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test apps/web/src/session/titles.test.js`
Expected: FAIL，`ERR_MODULE_NOT_FOUND`（`titles.ts` 尚不存在）。

- [ ] **Step 3: 实现 `apps/web/src/session/titles.ts`**

```ts
import type { RawSessionEventFrame } from "@mharness/session/contracts";

/** 本地会话标题缓存使用的 localStorage 键。 */
export const TITLES_STORAGE_KEY = "mharness.sessions.titles";

/** 标题来源及优先级：inherited-message < first-message < summary。 */
export type TitleSource = "inherited-message" | "first-message" | "summary";

export interface SessionTitleEntry {
  title: string;
  source: TitleSource;
  updatedAt: number;
}

export type SessionTitleMap = Record<string, SessionTitleEntry>;
export type TitleStorage = Pick<Storage, "getItem" | "setItem">;

const SOURCE_PRIORITY: Record<TitleSource, number> = {
  "inherited-message": 1,
  "first-message": 2,
  summary: 3,
};

function isTitleSource(value: unknown): value is TitleSource {
  return value === "inherited-message" || value === "first-message" || value === "summary";
}

/** 压缩连续空白并按 Unicode 码点截取前 maxCodePoints 个字符；全空白返回 null。 */
export function extractTitleSnippet(raw: string, maxCodePoints = 24): string | null {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  const chars = Array.from(normalized);
  return chars.length <= maxCodePoints ? normalized : chars.slice(0, maxCodePoints).join("");
}

/** 无本地缓存的冷历史非空会话稳定回退名称。 */
export function fallbackSessionTitle(sessionId: string): string {
  return `会话 · ${sessionId.slice(0, 6)}`;
}

/** 从存储读取已缓存的会话标题表；存储异常或数据损坏时降级为空对象。 */
export function loadTitles(storage: TitleStorage | undefined): SessionTitleMap {
  try {
    if (!storage) return {};
    const raw = storage.getItem(TITLES_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: SessionTitleMap = {};
    for (const [id, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const { title, source, updatedAt } = entry as Record<string, unknown>;
      if (typeof title !== "string" || !title.trim() || !isTitleSource(source) || typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) continue;
      result[id] = { title, source, updatedAt };
    }
    return result;
  } catch {
    return {};
  }
}

/** 按优先级合并单条标题；较低优先级或同优先级同标题不覆盖。 */
export function mergeTitle(
  map: SessionTitleMap,
  sessionId: string,
  rawText: string,
  source: TitleSource,
  updatedAt = Date.now(),
): { map: SessionTitleMap; changed: boolean } {
  const title = extractTitleSnippet(rawText);
  if (!title) return { map, changed: false };
  const existing = map[sessionId];
  if (existing) {
    const existingPriority = SOURCE_PRIORITY[existing.source];
    const nextPriority = SOURCE_PRIORITY[source];
    if (existingPriority > nextPriority) return { map, changed: false };
    // 非 summary 的同优先级标题（inherited-message / first-message）只保留首条，避免后续消息覆盖。
    if (existingPriority === nextPriority && source !== "summary") return { map, changed: false };
    if (existingPriority === nextPriority && existing.title === title) return { map, changed: false };
  }
  return {
    map: { ...map, [sessionId]: { title, source, updatedAt } },
    changed: true,
  };
}

/** 读取、按优先级合并并尽力回写标题缓存；存储写入失败时仍返回内存合并结果。 */
export function saveTitle(
  storage: TitleStorage | undefined,
  sessionId: string,
  rawText: string,
  source: TitleSource,
  updatedAt = Date.now(),
): SessionTitleMap {
  const current = loadTitles(storage);
  const { map, changed } = mergeTitle(current, sessionId, rawText, source, updatedAt);
  if (changed && storage) {
    try {
      storage.setItem(TITLES_STORAGE_KEY, JSON.stringify(map));
    } catch {
      /* 存储配额或权限异常时保留内存结果，不阻断页面。 */
    }
  }
  return map;
}

/** 从同步事件记录提取会话标题：优先自有真实用户消息，分支无自有消息时降级继承前缀。 */
export function deriveTitleFromRecords(
  records: readonly RawSessionEventFrame[],
  inheritedEventCount: number,
): { title: string; source: "first-message" | "inherited-message" } | null {
  let inherited: string | null = null;
  for (const { event } of records) {
    if (event.type !== "user/message" || event.data.source.kind !== "user" || event.surfaceOp !== "append") continue;
    const text = event.data.content.map((block) => block.text).join("");
    const snippet = extractTitleSnippet(text);
    if (!snippet) continue;
    if (event.seq >= inheritedEventCount) return { title: snippet, source: "first-message" };
    if (inherited === null) inherited = snippet;
  }
  return inherited ? { title: inherited, source: "inherited-message" } : null;
}

/** 解析会话显示标题：命中本地缓存返回摘要，否则回退短 ID 稳定名称。 */
export function resolveSessionTitle(map: SessionTitleMap, sessionId: string): string {
  return map[sessionId]?.title ?? fallbackSessionTitle(sessionId);
}

/** 格式化紧凑中文相对时间，用于侧栏会话活动时间展示。 */
export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || !Number.isFinite(nowMs)) return "";
  const diff = Math.max(0, nowMs - timestampMs);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const target = new Date(timestampMs);
  const now = new Date(nowMs);
  if (target.getFullYear() === now.getFullYear()) return `${target.getMonth() + 1}月${target.getDate()}日`;
  return `${target.getFullYear()}/${target.getMonth() + 1}/${target.getDate()}`;
}
```

- [ ] **Step 4: 转绿 + 类型检查**

Run: `node --test apps/web/src/session/titles.test.js; pnpm --filter @mharness/web typecheck`
Expected: 6 passed；`tsc` 退出码 0。

- [ ] **Step 5: 提交**

```powershell
$paths = "apps/web/src/session/titles.ts","apps/web/src/session/titles.test.js"
git add $paths; git commit -m "feat(web): add pure session title cache and relative time module (2.1)" -- $paths
```

---

### Task 2（2.2a）: `useCompaction` 有界 `isCompacting` 与无死锁 `isTurnRunning`

**Files:** Modify `apps/web/src/session/view.ts`、`apps/web/src/session/view.test.js`、`apps/web/src/session/use-compaction.ts`、`apps/web/src/session/use-conversation.ts`。

- [ ] **Step 1: 写失败测试** — 在 `apps/web/src/session/view.test.js` 追加 `hasActiveTurn` 与 `isSessionTurnRunning` 单测

在 `apps/web/src/session/view.test.js` 末尾新增用例，验证：
1. `hasActiveTurn`：未闭合自有 `turn/start` 返回 `true`，随后有 `turn/end` 返回 `false`，空记录返回 `false`，继承前缀（`event.seq < inheritedEventCount`）中未闭合的 `turn/start` 返回 `false`（防止 fork 子会话死锁）。
2. `isSessionTurnRunning`：
   - `selected === null` 恒返回 `false`。
   - `directoryRunning === true` 返回 `true`。
   - `state.sessionId === selected && state.status === "ready"` 且有未闭合自有 `turn/start` 返回 `true`；若未闭合 `turn/start` 位于继承前缀（`seq < inheritedEventCount`）或 `state.status === "failed"` / `"syncing"` 或 `state.sessionId !== selected` 时返回 `false`（不死锁）。
   - `isCompacting === true` 返回 `true`。
   - `submissionStatus === "accepted" && !confirmedRecord`：正常等待同步时返回 `true`；若处于「`state.sessionId === selected && state.status === "ready"` 无活动 Turn 且 `directoryRunning === false`」的重启孤儿态，或处于「`state.sessionId === selected && state.status === "failed"` 且 `directoryRunning === false`」的断线失败态，返回 `false`（不死锁）。

- [ ] **Step 2: 运行确认失败**

Run: `node --test apps/web/src/session/view.test.js`
Expected: FAIL，`hasActiveTurn` / `isSessionTurnRunning` 未导出。

- [ ] **Step 3: 实现纯函数与 Hook 接线**
  1. 在 `apps/web/src/session/view.ts` 导出 `hasActiveTurn(records, inheritedEventCount)` 与 `isSessionTurnRunning(params)`：

```ts
/** 判断自有事件末尾（seq >= inheritedEventCount）是否存在尚未被 turn/end 闭合的 turn/start。 */
export function hasActiveTurn(records: readonly RawSessionEventFrame[], inheritedEventCount = 0): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const event = records[i].event;
    if (event.seq < inheritedEventCount) return false;
    if (event.type === "turn/end") return false;
    if (event.type === "turn/start") return true;
  }
  return false;
}

/**
 * 精确无死锁判定当前选中会话是否处于运行态（含活动 Turn 与有界压缩）。
 * 断线失败、跨会话切换、fork 继承前缀或重启孤儿 accepted 态均不会锁死发送入口。
 */
export function isSessionTurnRunning(input: {
  selected: string | null;
  directoryRunning?: boolean;
  state: Pick<FollowState, "sessionId" | "status" | "records" | "inheritedEventCount">;
  isCompacting: boolean;
  submissionStatus?: string;
  confirmedRecord?: boolean;
}): boolean {
  if (input.selected === null) return false;
  if (input.directoryRunning === true) return true;
  const matched = input.state.sessionId === input.selected;
  const activeTurn = matched && input.state.status === "ready" && hasActiveTurn(input.state.records, input.state.inheritedEventCount);
  if (activeTurn) return true;
  if (input.isCompacting) return true;
  if (input.submissionStatus === "accepted" && !input.confirmedRecord) {
    const restartOrphan = matched && input.state.status === "ready" && !activeTurn && input.directoryRunning === false;
    const failedDisconnect = matched && input.state.status === "failed" && !input.directoryRunning;
    if (!restartOrphan && !failedDisconnect) return true;
  }
  return false;
}
```

  2. 在 `apps/web/src/session/use-compaction.ts` 计算并导出有界 `isCompacting`：
     - `const isCompacting = selected !== null && (status === "pending" || status === "running" || (activity?.status === "running" && !settledActivity));`
     - 在返回值对象中增加 `isCompacting`。
     - 说明：`pending` 受 5 秒超时定时器约束进入 `unknown`（`isCompacting` 变为 `false`）；`observed()` 在 `state.status !== "ready"` 时不返回 `"running"`，故断线不锁死。
  3. 在 `apps/web/src/session/use-conversation.ts`：
     - 将 `send(event?: FormEvent)` 改为 `event?.preventDefault()`（兼容表单提交与键盘直接触发）。
     - 查找 `currentEntry = directory.entries.find((entry) => entry.sessionId === selected)`。
     - 计算 `isTurnRunning = isSessionTurnRunning({ selected, directoryRunning: currentEntry?.running, state, isCompacting: compaction.isCompacting, submissionStatus: submission?.status, confirmedRecord: Boolean(confirmedRecord) })`。
     - 在 `useConversation` 返回对象中导出 `isTurnRunning`。

- [ ] **Step 4: 转绿 + 类型检查**

Run: `node --test apps/web/src/session/view.test.js; pnpm --filter @mharness/web typecheck`
Expected: 全部通过，`tsc` 退出码 0。

- [ ] **Step 5: 提交**

```powershell
$paths = "apps/web/src/session/view.ts","apps/web/src/session/view.test.js","apps/web/src/session/use-compaction.ts","apps/web/src/session/use-conversation.ts"
git add $paths; git commit -m "feat(web): export bounded isCompacting and deadlock-free isTurnRunning (2.2)" -- $paths
```

---

### Task 3（2.2b）: 重构 `Composer`、忙碌内联取消兜底与测试查询升级

**Files:**
- Create `apps/web/src/features/conversation/Composer.test.tsx`
- Modify `apps/web/src/features/conversation/ConversationView.tsx`
- Modify `apps/web/src/features/conversation/ConversationView.module.css`
- Modify `apps/web/src/app.test.jsx`、`apps/web/src/approval-cancel-live.test.jsx`、`apps/web/src/mcp-turn-acceptance.test.jsx`

- [ ] **Step 1: 写失败测试** — `apps/web/src/features/conversation/Composer.test.tsx`

覆盖：
1. 空闲态显示圆形纯图标发送按钮（`aria-label="发送"`），空白草稿禁用；`Shift+Enter` 不阻止默认行为不提交；普通 `Enter` 阻止默认行为并触发 `send`。
2. IME 组合保护：独立 `isComposing: true`、`compositionstart` 期间、`compositionend` 后 10ms 尾随窗口、`keyCode: 229`、`repeat: true` 均不触发提交；超过 10ms 后普通 `Enter` 正常提交；组合中切换 `selected` 后 `ime.reset()` 生效，新会话正常 `Enter` 提交。
3. 运行态（`isTurnRunning: true`）：主按钮切换为 `aria-label="取消任务"` 且保持可用；用户在输入框编写下一条草稿按 `Enter` 不触发提交也不清空草稿；点击主按钮调用 `cancel`。
4. 预留队列开关（`isTurnRunning: true, canQueueWhenRunning: true, onQueue`）：主按钮保持 `aria-label="发送"`，按 `Enter` 或点击按钮调用 `onQueue(text)` 而非 `send`/`cancel`。
5. 自动增高：草稿变化时 `<textarea>` 高度按 `Math.min(scrollHeight, 180)` 更新（如 `scrollHeight = 96` → `"96px"`，`scrollHeight = 320` → `"180px"`），且 `ConversationView.module.css` 中 `.composer textarea` 设置 `resize: none`。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @mharness/web exec vitest run Composer`
Expected: FAIL（现有 `Composer` 无 `aria-label="发送"`、无 `Enter` 提交、无运行态切换）。

- [ ] **Step 3: 重构 `Composer` 与 `MessageStream` 忙碌兜底**
  1. `apps/web/src/features/conversation/ConversationView.tsx`：
     - 引入 `useEffect`、`useImeGuard`。
     - `MessageStream` Props 增加 `"isTurnRunning" | "cancel"`；在 `submission.status === "busy"` 区块中，若 `!isTurnRunning`，在「重试此消息」旁额外渲染 `<Button onClick={() => void cancel()}>取消任务</Button>`。
     - `Composer` Props：
       ```tsx
       type ComposerProps = Pick<
         ReturnType<typeof useConversation>,
         "text" | "setText" | "selected" | "submission" | "send" | "cancel" | "creating" | "isTurnRunning"
       > & {
         /** 预留：后续后端权威 Inbox 接入后允许运行期间入队。 */
         canQueueWhenRunning?: boolean;
         onQueue?: (text: string) => void;
       };
       ```
     - `Composer` 实现：
       - `textareaRef = useRef<HTMLTextAreaElement>(null)`，`ime = useImeGuard()`。
       - `useEffect(() => { ime.reset(); }, [selected]);`
       - `useLayoutEffect`（依赖 `[text, selected]`）：读取 `textareaRef.current`，设置 `el.style.height = "auto"`；若 `el.scrollHeight > 0`，设 `el.style.height = `${Math.min(el.scrollHeight, 180)}px``。
       - `<textarea>` 必须绑定 `onCompositionStart={ime.onCompositionStart}`、`onCompositionEnd={ime.onCompositionEnd}`、`onKeyDown={onKeyDown}`。
       - `const showCancel = isTurnRunning && !canQueueWhenRunning;`
       - `const canSubmit = Boolean(selected && text.trim() && !creating && submission?.status !== "sending");`
       - `onSubmit(event)`：
         - `event.preventDefault();`
         - 若 `!canSubmit` 返回；
         - 若 `isTurnRunning && canQueueWhenRunning && onQueue`：`onQueue(text); return;`
         - 否则 `void send(event);`（说明：运行态下主按钮已切换为 `type="button"` 取消按钮且 `onKeyDown` 已拦截 `Enter`，真实用户不会误触 `form submit`；不拦截直接派发的 `submit` 事件以保留既有 `app.test.jsx` 中活动压缩期提交 `/compact` 验证服务端 400/409 拒绝的回归用例。）
       - `onKeyDown(event)`:
         - 若 `event.key !== "Enter" || event.shiftKey || ime.isImeEnter(event)` 返回；
         - `event.preventDefault();`
         - 若 `!ime.isCommitEnter(event)` 返回；
         - 若 `showCancel || !canSubmit` 返回；
         - 若 `isTurnRunning && canQueueWhenRunning && onQueue`：`onQueue(text); return;`
         - 否则 `void send();`
       - 主按钮：
         - `showCancel` 时：`<Button type="button" className={"composer-action " + styles["composer-action"]} aria-label="取消任务" title="取消任务" disabled={!selected} onClick={() => void cancel()}><StopIcon /></Button>`
         - 否则：`<Button type="submit" className={"composer-action " + styles["composer-action"]} aria-label="发送" title="发送" disabled={!canSubmit}><SendIcon /></Button>`
  2. `apps/web/src/features/conversation/ConversationView.module.css`：
     - `.composer textarea`：`min-height: 36px; max-height: 180px; overflow-y: auto; resize: none;`（移动端 `@media (max-width: 700px)` 同步设为 `min-height: 36px; max-height: 120px;` 与无拖拽手柄）。
     - `.composer-action`（及 `.composer button`）：改为 `width: 34px; height: 34px; min-width: 34px; min-height: 34px; padding: 0; border-radius: 50%; background: var(--mh-primary); color: var(--mh-on-primary);`，图标 `svg { display: block; width: 16px; height: 16px; }`。
  3. 升级测试按钮查找辅助以支持 `aria-label`：
     - `apps/web/src/app.test.jsx`：`const button = (text) => [...container.querySelectorAll("button")].find(item => item.textContent.includes(text) || item.getAttribute("aria-label")?.includes(text));`
     - `apps/web/src/approval-cancel-live.test.jsx`：匹配 `button.textContent === "取消任务" || button.getAttribute("aria-label") === "取消任务"`。
     - `apps/web/src/mcp-turn-acceptance.test.jsx`：匹配 `item.textContent === scenario.action || item.getAttribute("aria-label") === scenario.action`。
  4. 在 `apps/web/src/app.test.jsx` 新增 3 条集成回归单测（Batch 2 期间顶栏仍保留旧取消按钮，必须限定容器作用域查询，避免误命中顶栏按钮）：
     - 运行态下 `form.composer button[aria-label="取消任务"]` 出现，输入框提前写草稿按 `Enter` 不发消息不清空草稿，点击该主按钮向当前会话发起 `POST /cancel`。
     - follow 断线进入 `failed`（保留含未闭合 `turn/start` 的旧记录）时，`form.composer button[aria-label="发送"]` 恢复显示、不锁死在 `取消任务`。
     - 本地非运行态提交收到 `409` 时，在忙碌占位 `article.user` 内出现内联「取消任务」按钮且点击触发 `POST /cancel`。

- [ ] **Step 4: 转绿 + 类型检查**

Run: `pnpm --filter @mharness/web exec vitest run Composer app approval-cancel-live; pnpm --filter @mharness/web typecheck`
Expected: 全部通过，`tsc` 退出码 0。

- [ ] **Step 5: 提交**

```powershell
$paths = "apps/web/src/features/conversation/ConversationView.tsx","apps/web/src/features/conversation/ConversationView.module.css","apps/web/src/features/conversation/Composer.test.tsx","apps/web/src/app.test.jsx","apps/web/src/approval-cancel-live.test.jsx","apps/web/src/mcp-turn-acceptance.test.jsx"
git add $paths; git commit -m "feat(web): refactor Composer with auto-resize, IME guard, and unified action button (2.2)" -- $paths
```

---

### Task 4: 第二批收尾与 `tasks.md` 勾选

- [ ] **Step 1: 全量验证**

Run: `pnpm typecheck && pnpm --filter @mharness/web build && pnpm --filter @mharness/web test`
Expected: 全部通过，`node --test` 新增 `titles.test.js` 与 `view.test.js` 新用例全绿，Vitest 新增 `Composer.test.tsx` 与 `app.test.jsx` 新用例全绿。

- [ ] **Step 2: 勾选 `tasks.md` 的 `2.1`、`2.2` 并提交**

```powershell
git add -f docs/superpowers/plans/2026-11-29-frontend-ux-batch-2-titles-composer.md
git add openspec/changes/frontend-ux-visual-refinement/tasks.md
git commit -m "docs(openspec): add batch 2 plan and mark tasks 2.1 and 2.2 complete" -- docs/superpowers/plans/2026-11-29-frontend-ux-batch-2-titles-composer.md openspec/changes/frontend-ux-visual-refinement/tasks.md
```
