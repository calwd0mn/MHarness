# frontend-ux-visual-refinement 第三批（3.1）纯惰性会话创建、侧栏真折叠与顶栏精简 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 每个行为先写测试并确认其因预期原因失败，再写最小实现转绿（`test-driven-development`）。

**Goal:** 落地纯惰性会话创建、侧栏严格隐藏空会话并展示渐进缓存标题/运行呼吸点/相对时间、侧栏真折叠释放列宽、移除顶栏「关闭会话」与「取消任务」并将 `turn/end` 全枚举映射为自然中文，同步更新全部受影响单测与真实浏览器目录验收脚本。

**Architecture:**
- **`view.ts`**：将 `lastTurn` 映射为真实协议 `turn/end` 全枚举（`completed / aborted / blocked / max-tokens / interrupted / error`）的自然中文文案（`已完成 / 已取消 / 已阻塞 / 已达上限 / 已中断 / 失败：<msg>`），运行中保持 `"正在处理"`。
- **`use-conversation.ts`**：
  - 保留完整 `directory.entries` 用于选择核对与恢复；侧栏可见列表严格过滤为 `visibleEntries = directory.entries.filter((entry) => !entry.blank)`，绝不主动捡取目录中的空会话。
  - 引入独立欢迎草稿槽位 `welcomeDraft`（与 `drafts[sessionId]` 互不覆盖），允许 `selected === null` 欢迎态直接输入。
  - 提供 `startNewSession()`：不发 `POST /api/sessions`。若当前已处于 `selected === null` 欢迎态，或当前选中刚由本页惰性创建且仍为空（`blank: true` 且位于 `ownBlankIds`）的会话，保持当前状态仅触发输入框聚焦（`focusToken` 递增）；若当前选中非空会话（或恢复的非自建空会话），调用 `setSelected(null)` 写 `{}` 并关闭 `/follow`，同时触发输入框聚焦。
  - 欢迎态 `send()`：`/compact` 不创建会话，直接提示 `"当前没有可压缩的会话，请先发送消息。"`；普通非空消息通过 `creatingRef` 互斥锁串行 `POST /api/sessions` → 失败保留 `welcomeDraft` 并提示 `"创建会话失败，请重试。"` → 在途切走（`selectionRevision.current !== revision`）不抢回选择、不发 `/messages`、保留 `welcomeDraft` → 成功且仍在欢迎意图下同步刷新 `selectedRef`/`confirmCreation`、清空 `welcomeDraft` 并立即调用 `sendToSession(sessionId, content)`（同步更新 `submissionsRef` 与本地标题缓存，`POST /messages` 未知/失败时留在新 `sessionId` 下复用原 `requestId` 重试）。
  - 接入 `titles.ts`：启动加载 `mharness.sessions.titles`，在发送自有消息与 `FollowController.onState` 观察到用户消息时渐进写入缓存（仅改变时写盘，不碰 `mharness.sessions.current`）。
- **`App.tsx` & `ConversationView.tsx` & `ConversationView.module.css`**：
  - `sidebarOpen` 状态提升至 `App.tsx`，收起时 `SessionNavigation` 返回 `null`，`.shell` 切换 `.shell-collapsed`（`grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr);`，桌面与移动端一致）彻底释放 256px 列宽并让唯一子元素 `.conversation` 铺满，同时在 `ConversationHeader` 保留「展开会话导航」按钮（`aria-expanded="false"`）。
  - 侧栏每条非空会话按钮带 `data-session-id={entry.sessionId}`，渲染 `resolveSessionTitle(titles, entry.sessionId)`、运行态 `<StateDot state="ongoing" label="运行中" />` 与紧凑相对时间 `formatRelativeTime(entry.updatedAt)`。
  - `ConversationHeader` 移除「关闭会话」与「取消任务」按钮，收窄高度；欢迎态静默时弱化，但只要存在 `compaction.label`、`compaction.activityLabel`、`selectionClearPending`、同步异常或 `!sidebarOpen` 时保持可见。
  - `Composer` 在 `selected === null` 欢迎态保持可编辑与可提交，监听 `focusToken` 自动聚焦 `<textarea>`。

**Tech Stack:** React 19、TypeScript 5.9（strict + verbatimModuleSyntax）、Vite 7、Vitest 5 + jsdom 31、Node 24 `--test`、Playwright Core（Chromium 验收脚本）。

**范围与边界**
- 本批仅覆盖 `tasks.md` 的 `3.1`（含更新并运行浏览器目录验收脚本）；不改 `ToolCard` 内部结构（`4.1`）、不抽离 `ApprovalDock`（`4.2`）、不改 `AssistantMarkdown` 或 `FollowController` 流式合帧（`5.1` / `5.2`）。
- 工作区仍有 6 个未暂存无关改动与 2 个已暂存旧计划；每次提交必须显式指定 `-- <paths>`。

---

### Task 1（3.1a）: `lastTurn` 自然中文全枚举映射

**Files:** Modify `apps/web/src/session/view.ts`、`apps/web/src/session/view.test.js`。

- [ ] **Step 1: 写失败测试** — 在 `apps/web/src/session/view.test.js` 追加 `lastTurn` 全枚举测试

覆盖 `turn/start` → `"正在处理"`，以及 `turn/end` 的 6 种 `reason.kind`：
- `completed` → `"已完成"`
- `aborted` → `"已取消"`
- `blocked` → `"已阻塞"`
- `max-tokens` → `"已达上限"`
- `interrupted` → `"已中断"`
- `error`（`message: "模型失败"`）→ `"失败：模型失败"`

- [ ] **Step 2: 运行确认失败**

Run: `node --test apps/web/src/session/view.test.js`
Expected: FAIL（当前返回 `"本轮结束：completed"` / `"本轮失败：模型失败"`）。

- [ ] **Step 3: 更新 `lastTurn` 实现** — `apps/web/src/session/view.ts`（注意：保持 `messages()` 中的 `"本轮失败：..."` 不变，仅修改 `lastTurn()`）

```ts
const turnEndLabels = {
  completed: "已完成",
  aborted: "已取消",
  blocked: "已阻塞",
  "max-tokens": "已达上限",
  interrupted: "已中断",
} as const;

/** 从最新轮次事件派生当前自然中文状态。 */
export function lastTurn(
  records: readonly RawSessionEventFrame[],
): string | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const event = records[i].event;
    if (event.type === "turn/end") {
      return event.data.reason.kind === "error"
        ? `失败：${event.data.reason.error.message}`
        : turnEndLabels[event.data.reason.kind];
    }
    if (event.type === "turn/start") return "正在处理";
  }
}
```

- [ ] **Step 4: 转绿 + 类型检查**

Run: `node --test apps/web/src/session/view.test.js; pnpm --filter @mharness/web typecheck`
Expected: 全部通过，`tsc` 退出码 0。

- [ ] **Step 5: 提交**

```powershell
$paths = "apps/web/src/session/view.ts","apps/web/src/session/view.test.js"
git add $paths; git commit -m "feat(web): map all turn/end reasons to natural Chinese labels (3.1)" -- $paths
```

---

### Task 2（3.1b）: `useConversation` 纯惰性创建、标题缓存与非空侧栏投影

**Files:** Modify `apps/web/src/session/use-conversation.ts`。

- [ ] **Step 1: 实现 `useConversation` 升级**
  1. 导入 `loadTitles`, `mergeTitle`, `saveTitle`, `deriveTitleFromRecords`, `type SessionTitleMap`, `type TitleSource` 自 `./titles.ts`。
  2. 状态与引用：
     - `const [titles, setTitles] = useState<SessionTitleMap>(() => loadTitles(browserStorage()));`
     - `const titlesRef = useRef(titles); titlesRef.current = titles;`
     - `const [welcomeDraft, setWelcomeDraft] = useState("");`
     - `const welcomeDraftRef = useRef(welcomeDraft); welcomeDraftRef.current = welcomeDraft;`
     - `const [focusToken, setFocusToken] = useState(0);`
     - `const creatingRef = useRef(false);`
     - `const ownBlankIds = useRef(new Set<string>());`
  3. 标题记录辅助：
     ```ts
     function recordTitle(sessionId: string, rawText: string, source: TitleSource) {
       const { changed } = mergeTitle(titlesRef.current, sessionId, rawText, source);
       if (!changed) return;
       const next = saveTitle(browserStorage(), sessionId, rawText, source);
       titlesRef.current = next;
       setTitles(next);
     }
     ```
     在 `FollowController.onState` 中，若 `next.sessionId && next.records.length > 0`，调用 `deriveTitleFromRecords(next.records, next.inheritedEventCount)`，非空时调用 `recordTitle(next.sessionId, derived.title, derived.source)`。
  4. 侧栏严格非空投影：
     - `const visibleEntries = directory.entries.filter((entry) => !entry.blank);`
     - `const sessions = visibleEntries.map((entry) => entry.sessionId);`
     - 当 `DirectoryController.onState` 收到某个 `entry.blank === false` 时，从 `ownBlankIds.current` 移除该 `entry.sessionId`。
  5. 草稿读写与 `notice` 清理：
     - `const text = selected !== null ? (drafts[selected] ?? "") : welcomeDraft;`
     - 维护 `draftsRef` 同步指向最新 `drafts`；`setText(value)`：
       - `selected === null` 时同步更新 `welcomeDraftRef.current` 并 `setWelcomeDraft`；
       - `selected !== null` 时同步更新 `draftsRef.current = { ...draftsRef.current, [selected]: next }`、`setDrafts` 并递增 `draftRevisions.current[selected]`。
     - **移除 `useEffect(() => { setNotice(""); }, [selected])`**，改为在 `setSelected`（选中值实际变化时）与 `startNewSession` 中显式 `setNotice("")`，避免惰性创建成功后紧接的 `POST /messages` 快速返回 `409` 时提示被 `selected` effect 误清空。
  6. `startNewSession()`（替代原 `createSession` 给「新建会话」按钮调用）：
     ```ts
     function startNewSession() {
       const current = directoryRef.current;
       setNotice("");
       setFocusToken((value) => value + 1);
       if (current.selected === null) return;
       const entry = current.entries.find((item) => item.sessionId === current.selected);
       if (entry?.blank && ownBlankIds.current.has(current.selected)) return;
       setSelected(null);
     }
     ```
  7. 拆分 `sendToSession(id: string, content: string)` 与惰性 `send(event?: FormEvent)`：
     - `send(event?: FormEvent)`:
       - `event?.preventDefault();`
       - `const id = selectedRef.current;`
       - `const content = id !== null ? (draftsRef.current[id] ?? "") : welcomeDraftRef.current;`（用 `draftsRef` 同步读取最新草稿避免闭包滞后）
       - `if (!content.trim()) return;`
       - 若 `id === null`（欢迎态）：
         - 若 `content.trim() === "/compact"`：`setNotice("当前没有可压缩的会话，请先发送消息。"); return;`
         - 若 `creatingRef.current`：return；
         - `const revision = selectionRevision.current;`
         - `creatingRef.current = true; setCreating(true); setNotice("");`
         - `try {` `POST /api/sessions` → 解析 `sessionId` → 若 `!mounted.current` 返回 → `ownBlankIds.current.add(sessionId)` → 若 `selectionRevision.current !== revision`（用户在创建在途切走了）：调用 `confirmCreation(sessionId, revision)` 登记目录但不切换选择、不发 `/messages`、保留 `welcomeDraft` 并返回 → 否则（仍在欢迎态意图下）：
           1. `confirmCreation(sessionId, revision)`（同步更新 `directoryRef`、写 `{ sessionId }`、`protectedIds`）
           2. `selectedRef.current = sessionId;`
           3. `welcomeDraftRef.current = ""; setWelcomeDraft("");`
           4. `creatingRef.current = false; setCreating(false);`
           5. `await sendToSession(sessionId, content);`
         - `} catch {`
           - 若 `mounted.current && selectionRevision.current === revision`：`setNotice("创建会话失败，请重试。");`（保留 `welcomeDraft` 不清空）
         - `} finally {`
           - 若 `mounted.current && creatingRef.current`：`creatingRef.current = false; setCreating(false);`
         - `}`
         - return；
       - 若 `id !== null`：
         - 若 `content.trim() === "/compact"`：走既有 `compaction.submit(id)` 逻辑；
         - 否则 `await sendToSession(id, content);`。
     - `sendToSession(id: string, content: string)`：
       - `const item = makeSubmission(submissionsRef.current[id], content, () => crypto.randomUUID());`
       - 同步更新 `submissionsRef.current = { ...submissionsRef.current, [id]: item }; setSubmissions((previous) => ({ ...previous, [id]: item }));`
       - 同步清空 `draftsRef.current = { ...draftsRef.current, [id]: "" }; setDrafts(...)`、发 `POST /api/sessions/:id/messages`，在 `response.ok` 且 `promptResponseSchema.parse(...)` 确认受理后再调用 `recordTitle(id, content, "first-message")`（叠加 `FollowController.onState` 观察 `user/message` 兜底，避免 409 或网络失败的草稿永久锁定首条标题），保留既有 `409` / `202` / `uncertain` 全部语义。
  8. 返回值新增：`visibleEntries`, `titles`, `focusToken`, `startNewSession`（保留 `sessions`、`creating` 等既有字段）。

---

### Task 3（3.1c）: 侧栏真折叠、渐进标题行、顶栏精简与欢迎态 Composer

**Files:** Modify `apps/web/src/App.tsx`、`apps/web/src/features/conversation/ConversationView.tsx`、`apps/web/src/features/conversation/ConversationView.module.css`。

- [ ] **Step 1: 更新 `App.tsx`**
  - 维护 `const [sidebarOpen, setSidebarOpen] = useState(true);`
  - `<main className={sidebarOpen ? "shell " + styles.shell : "shell shell-collapsed " + styles.shell + " " + styles["shell-collapsed"]}>`
  - 向 `SessionNavigation` 传入 `open={sidebarOpen} onToggle={() => setSidebarOpen((v) => !v)}`
  - 向 `ConversationHeader` 传入 `sidebarOpen={sidebarOpen} onOpenSidebar={() => setSidebarOpen(true)}`

- [ ] **Step 2: 更新 `ConversationView.tsx`**
  1. `SessionNavigation`：
     - 当 `!open` 时返回 `null`（释放网格列宽，展开入口在 `ConversationHeader`）。
     - 「新建会话」按钮调用 `startNewSession()`，不再因 `creating` 禁用切回欢迎态（仅在欢迎态创建在途中可保持无副作用）。
     - 「收起会话导航」按钮 `aria-expanded={open}` 点击调用 `onToggle()`。
     - `<nav className={"session-list " + styles["session-list"]} aria-label="会话">` 遍历 `visibleEntries`：
       - `<Button key={entry.sessionId} data-session-id={entry.sessionId} className={selected === entry.sessionId ? "selected " + styles.selected : ""} aria-current={selected === entry.sessionId ? "page" : undefined} onClick={() => setSelected(entry.sessionId)}>`
       - 渲染标题行（`<span className={styles["session-title"]}>{resolveSessionTitle(titles, entry.sessionId)}</span>` + `{entry.running && <StateDot state="ongoing" label="运行中" />}`）和紧凑相对时间（`<small className={styles["session-time"]}>{formatRelativeTime(entry.updatedAt)}</small>`）。
  2. `ConversationHeader`：
     - **移除「关闭会话」与「取消任务」按钮**。
     - 当 `!sidebarOpen` 时渲染 `<Button className={"sidebar-toggle " + styles["sidebar-toggle"]} aria-expanded={false} onClick={onOpenSidebar}>展开会话导航</Button>`。
     - 当 `selected !== null` 时展示标题 `resolveSessionTitle(titles, selected)` 与状态行（`正在同步` / `lastTurn(state.records) ?? "已连接"` / `同步失败`）。
     - 当 `selected === null` 时：若存在 `selectionClearPending` / `compaction.label` / `compaction.activityLabel` / `!sidebarOpen`，保持顶栏渲染对应状态与展开按钮；否则渲染精简弱化顶栏（不显示冗余「创建会话后即可发送消息」提示）。
  3. `MessageStream` 欢迎文案：
     - `selected === null` 欢迎态文案更新为：`<h3>开始一个会话</h3><p>在下方直接输入消息，即可开始新对话。</p>`。
  4. `Composer`：
     - 新增可选 `focusToken?: number` Prop，当 `focusToken > 0` 时调用 `textareaRef.current?.focus()`。
     - `<textarea>` 移除 `disabled={!selected}`（欢迎态直接可编辑，仅在 `creating` 期间防重复提交）。
     - `canSubmit = Boolean(text.trim() && !creating && submission?.status !== "sending")`（不再要求 `selected !== null`）。

- [ ] **Step 3: 更新 `ConversationView.module.css`**
  - 新增 `.shell-collapsed { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }`（因 `SessionNavigation` 在收起态返回 `null`，`<main>` 下仅有 `.conversation` 一个子元素，单列单行铺满可彻底释放 256px 列宽且不致主区坍缩为 0px），并在 `@media (max-width: 700px)` 内同样显式声明 `.shell-collapsed { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }`。
  - 侧栏行样式 `.session-row-top { display: flex; align-items: center; gap: 6px; min-width: 0; }`、`.session-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`、`.session-time { display: block; color: var(--mh-text-muted); font-size: 11px; line-height: 16px; }`。
  - `.conversation-header` 收窄为 `min-height: 52px; padding: 10px 24px;`。

- [ ] **Step 4: 类型检查**

Run: `pnpm --filter @mharness/web typecheck`
Expected: 退出码 0。

---

### Task 4（3.1d）: 同步更新全部受影响单测与新增惰性创建回归测试

**Files:** Modify `apps/web/src/session-selection.test.jsx`、`apps/web/src/directory-sync.test.jsx`、`apps/web/src/dev-fixture.test.jsx`、`apps/web/src/app.test.jsx`、`apps/web/src/tools-live.test.jsx`、`apps/web/src/conclude-turn-live.test.jsx`、`apps/web/src/mcp-turn-acceptance.test.jsx`、`apps/web/src/features/conversation/Composer.test.tsx`。

- [ ] **Step 1: 更新 `session-selection.test.jsx` 与 `directory-sync.test.jsx` 与 `dev-fixture.test.jsx`**
  - 全部按纯惰性创建与「无关闭会话按钮」语义更新：
    - 点击「新建会话」从非空会话切回欢迎态（写 `{}`、关闭 `/follow`、零 `POST /api/sessions`）；
    - 在欢迎态输入文本并提交才触发 `POST /api/sessions` → `POST /messages`；
    - 侧栏按钮查询改为 `[data-session-id="..."]` 或 `nav button` 索引（兼容渐进标题与回退 `会话 · <6位>`）；
    - 验证侧栏严格隐藏所有 `blank: true` 会话（即使当前已选中空会话，也不在侧栏列出，直至收到 `blank: false`）；`directory-sync.test.jsx`（L74–76、L94、L183）与 `dev-fixture.test.jsx`（L43–54）中原通过 `nav button[aria-current="page"]` 断言 `blank: true` 空会话选中态的用例，改为断言 `.conversation-header`、`localStorage` 与 `/follow` 连接（并断言 `nav` 侧栏不含该空会话）；
    - 验证 `mharness.sessions.current` 在普通目录/消息更新时不回写（过滤 `setItem` 调用的 key === `"mharness.sessions.current"`），同时标题缓存正常写入 `mharness.sessions.titles`；
    - 新增单测覆盖：
      1. 点击「新建会话」零 `POST /api/sessions`，输入框获焦；
      2. 欢迎态输入 `/compact` 不创建会话并提示当前无可压缩会话；
      3. 欢迎态创建失败（500/503）保留欢迎草稿并提示 `"创建会话失败，请重试。"`；
      4. 欢迎态创建在途切走至其他历史会话，中止自动发 `/messages` 并保留欢迎草稿；
      5. 欢迎态创建成功但首条 `/messages` 网络未知，留在新 `sessionId` 下重试沿用原 `sessionId` 与原 `requestId` 且不重复建会话；
      6. 顶栏不存在「关闭会话」和「取消任务」按钮；
      7. 侧栏收起后 `.shell` 具备 `shell-collapsed` 类释放列宽，顶栏保留「展开会话导航」入口，点击恢复侧栏。

- [ ] **Step 2: 更新 `app.test.jsx`、`tools-live.test.jsx`、`conclude-turn-live.test.jsx`、`mcp-turn-acceptance.test.jsx`、`Composer.test.tsx`**
  - `app.test.jsx`：
    - 会话切换辅助改为按 `nav button[data-session-id="a"]` / `[data-session-id="b"]`（或升级 `button()` 辅助）查找；
    - 断言 `本轮结束：completed` → `已完成`，`本轮失败：` → `失败：`；
    - 原测试中通过点击「新建会话」直接建会话的用例，改为欢迎态输入首条消息触发惰性创建（或测试「新建会话」切回欢迎态）；
    - 验证侧栏折叠真释放列宽（`.shell-collapsed`）。
  - `tools-live.test.jsx`：`button.textContent.includes("会话 2")` → `nav button` 第 2 项或 `data-session-id`。
  - `conclude-turn-live.test.jsx`：`本轮结束：completed` → `已完成`。
  - `mcp-turn-acceptance.test.jsx`：`本轮结束：completed` → `已完成`、`本轮结束：aborted` → `已取消`、`本轮结束：blocked` → `已阻塞`、`本轮结束：max-tokens` → `已达上限`、`本轮结束：interrupted` → `已中断`、`本轮失败` → `失败：`。
  - `Composer.test.tsx`：补充欢迎态（`selected: null`）可直接编辑与提交，以及 `focusToken` 递增时自动聚焦 `<textarea>` 的单测。

- [ ] **Step 3: 运行全量测试与类型检查**

Run: `pnpm typecheck && pnpm --filter @mharness/web test && pnpm --filter @mharness/web build`
Expected: `node --test` 与 Vitest 15 个测试文件全绿，`typecheck` 与 `build` 退出码 0。

- [ ] **Step 4: 提交**

```powershell
$paths = "apps/web/src/App.tsx","apps/web/src/session/use-conversation.ts","apps/web/src/features/conversation/ConversationView.tsx","apps/web/src/features/conversation/ConversationView.module.css","apps/web/src/features/conversation/Composer.test.tsx","apps/web/src/session-selection.test.jsx","apps/web/src/directory-sync.test.jsx","apps/web/src/dev-fixture.test.jsx","apps/web/src/app.test.jsx","apps/web/src/tools-live.test.jsx","apps/web/src/conclude-turn-live.test.jsx","apps/web/src/mcp-turn-acceptance.test.jsx"
git add $paths; git commit -m "feat(web): lazy session creation, collapsible sidebar, cached titles, and simplified header (3.1)" -- $paths
```

---

### Task 5（3.1e）: 更新并运行真实浏览器目录验收脚本 + 勾选 `tasks.md`

**Files:** Modify `apps/web/scripts/session-directory-browser-acceptance.mjs`、`openspec/changes/frontend-ux-visual-refinement/tasks.md`。

- [ ] **Step 1: 更新 `apps/web/scripts/session-directory-browser-acceptance.mjs`**
  - 行定位辅助 `row(page, id)` 改为 `page.locator('nav button[data-session-id="' + id + '"]')`；首行 ID 读取 `getAttribute('data-session-id')`（替代原 `nav button small` 的原始 UUID，因 `<small>` 现展示相对时间）。
  - 区分非空会话侧栏选中判定（`nav button[aria-current="page"]` 的 `data-session-id`）与空会话选中判定（空会话侧栏严格隐藏 `row(page, y).count() === 0`，改通过 `.conversation-header` 标题包含 `会话 · <id前6位>` / 状态 `已连接` + `/follow` 快照 + `localStorage` 确认）。
  - 适配纯惰性创建与空会话/500/`streaming` 场景：
    1. **空会话过滤、三种刷新、无痕与首次 Turn**：用后端 API `POST /api/sessions` 造空会话 `y` 并通过共享提示恢复（或窗口 B 在欢迎态发首条消息前通过 API 造空会话 `y` 供 B 恢复选中），验证两窗侧栏均隐藏 `y`（`row(a, y).count() === 0` 且 `row(b, y).count() === 0`），A 刷新恢复 `y` 后收到空 `follow` 快照且侧栏仍隐藏 `y`；随后从非空会话点击「新建会话」验证零 `POST /api/sessions`、切回欢迎态且共享提示写为 `{}`（替代原「关闭会话」按钮）；向 `y` 发首条消息触发 `blank: false` 后两窗侧栏立即显现 `y`。
    2. **UI 纯惰性新建与首次头提交 500 失败**：在 B 点击「新建会话」切回欢迎态（零 `POST`，共享提示写为 `{}`），设置 `holdNextCreation = true`，在欢迎态输入文本并提交触发 `POST /api/sessions` 500，验证提示 `"创建会话失败，请重试。"`、欢迎草稿保留、目录无污染且 B 仍在欢迎态；随后清除故障并在欢迎态再次提交，验证串行 `POST /api/sessions`（201）+ `POST /messages`（202）完成惰性新建。
    3. **目录断线补齐与 `streaming` 双窗草稿恢复**：断线补齐期间 B 在欢迎态惰性新建并发送消息 `missed`；`streaming` 场景先通过 API `POST /api/sessions` 创建空会话 `streaming` 并让 A/B 恢复打开其 `/follow` 快照，再设置 `holdNextModel = true` 由 B 发送消息，其余流式恢复、断线重连与去重断言保持不变，状态文案 `本轮结束：completed` 更新为 `已完成`。

- [ ] **Step 2: 运行真实浏览器目录验收脚本**

Run: `node --experimental-transform-types apps/web/scripts/session-directory-browser-acceptance.mjs "D:\Cdocument\desktop\QZH\usehook-exporter\node_modules\playwright-core"`
Expected: 退出码 0，输出 `PASS {}`。

- [ ] **Step 3: 勾选 `tasks.md` 的 `3.1` 并提交**

```powershell
git add -f docs/superpowers/plans/2026-11-29-frontend-ux-batch-3-lazy-session-sidebar.md
git add apps/web/scripts/session-directory-browser-acceptance.mjs openspec/changes/frontend-ux-visual-refinement/tasks.md
git commit -m "test(web): update browser directory acceptance for lazy creation and mark task 3.1 complete" -- docs/superpowers/plans/2026-11-29-frontend-ux-batch-3-lazy-session-sidebar.md apps/web/scripts/session-directory-browser-acceptance.mjs openspec/changes/frontend-ux-visual-refinement/tasks.md
```
