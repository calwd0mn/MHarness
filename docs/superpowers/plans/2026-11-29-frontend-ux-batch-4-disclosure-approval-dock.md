# frontend-ux-visual-refinement 第四批（4.1 → 4.2）紧凑披露行与底部审批瀑布流面板 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 每个行为先写测试并确认其因预期原因失败，再写最小实现转绿（`test-driven-development`）。

**Goal:** 先将工具调用（`ToolCard`）、推理块与共享命令卡统一接入 24px `DisclosureRow` 并落地 `IN / OUT` 双栏卡片与「协议详情」次级折叠（`4.1`），再将活跃待审批从 `ToolCard` 抽离为输入框正上方的 `ApprovalDock` `1 / N` 瀑布流停靠面板（`4.2`），确保取消按钮始终可达、HTTP 先于 SSE 确认时工具行完整承接状态。

**Architecture:**
- **纯逻辑派生（`apps/web/src/session/tools.ts`）**：零 JSX/CSS 依赖、Node 24 strip-only TS 兼容，新增 `formatToolSummary`、`formatToolInput`、`formatToolOutput`、`resolveToolDisplayStatus`、`selectPendingApprovals` 与 `latestReasoningLine`，全部经 `node --test` 单测验证。
- **`4.1` 紧凑披露行接入**：
  - `ToolCard` 接入 `DisclosureRow`：折叠态展示 `[工具图标] 工具名 · 状态 · 参数/错误首行摘要`；展开态主区域为圆角代码底色 `IN / OUT` 双栏限高（`150px`）独立滚动卡片；底部为次级 `<details>`「协议详情」完整保留 `rawArguments`、`validatedArgs`、`version` 与 `result`（含 `error.code` 与 `meta`）。在 `4.1` 提交内暂保留 `<Approval>` 挂载（位于披露行外侧以确保折叠态也可交互），待 `4.2` 迁移至 `ApprovalDock` 后移除，保证每个提交节点全量测试全绿。
  - 推理块接入 `DisclosureRow`：流式阶段摘要跟随最新非空思考行并带 `state="ongoing"`，结算后摘要取首行并可展开全文。
  - 共享命令卡接入 `DisclosureRow`：单行展示 `/{name}{args}` 与结果状态；存在 `summary` 或多行结果时可展开，否则渲染为不可展开的静态行。
- **`4.2` 底部审批停靠面板（`ApprovalDock`）**：
  - 挂载在 `App.tsx` 中 `<MessageStream />` 下方、`<Composer />` 正上方，保持下方输入框与圆形正方形取消按钮始终可达。
  - 使用 `selectPendingApprovals` 按序提取当前会话所有活跃待审批项（有 `approval/asked`、无 `decision`、无 `result`、未因 `turn/end` 失效且本地请求未达 `confirmed / closed`），每次展示队首项；总数 `N > 1` 时顶部琥珀色状态条显示 `1 / N`。
  - 保留 `useApprovals` 请求锁、`unknown` 仅允许重试原决定、以及容器自身聚焦（`event.target === event.currentTarget` 且非 IME 组合）时的 `Enter`（单次允许）/ `Escape`（拒绝）快捷键边界。
  - 从 `ToolCard` 移除 `<Approval>`；当 HTTP 答复先于 SSE 确认将某项移出 `ApprovalDock` 时，消息流中对应 `ToolCard` 完整显示 `已允许 · 等待结果 / 已拒绝 / 审批已失效 / 审批不存在 / 审批已结束`。

**Tech Stack:** React 19、TypeScript 5.9（strict + verbatimModuleSyntax）、Vite 7、Vitest 5 + jsdom 31、Node 24 `--test`。

**范围与边界**
- 本批仅覆盖 `tasks.md` 的 `4.1`、`4.2`；不安装 `remark-gfm`、不改 `AssistantMarkdown`（`5.1`）、不改 `FollowController` 流式合帧与滚动账本（`5.2`）。
- 工作区仍有 6 个未暂存无关改动与 2 个已暂存旧计划；每次提交必须显式指定 `-- <paths>`。

---

### Task 1（4.1a）: 工具摘要、双栏格式化、HTTP 审批状态映射、命令卡语义状态与待审批筛选纯函数

**Files:** Modify `apps/web/src/session/tools.ts`、`apps/web/src/session/view.ts`、`apps/web/src/session/view.test.js`；Create `apps/web/src/session/tools.test.js`。

- [ ] **Step 1: 写失败测试** — `apps/web/src/session/tools.test.js` 与 `apps/web/src/session/view.test.js`

覆盖：
1. `resolveToolDisplayStatus`：
   - HTTP 确认先于 SSE 时完整映射：`allowed-once` → `{ label: "已允许 · 等待结果", state: "ongoing" }`、`rejected` → `{ label: "已拒绝", state: "error" }`、`inactive` → `{ label: "审批已失效", state: "warning" }`、`missing` → `{ label: "审批不存在", state: "error" }`、`decided` 且 `outcome` 为 `"cancelled" | "unavailable"` → `{ label: "审批已结束", state: "warning" }`、`closed` → `{ label: "审批已失效", state: "warning" }`。
   - 权威事件到达后优先权威状态：`result` 成功 → `{ label: "成功", state: "done" }`、失败/超时/已取消/未开始 → `state: "error"`（保持 `APPROVAL_REJECTED` 仍为 `"失败"` 以兼容既有 `mcp-turn-acceptance`）、结果未确认/审批已失效 → `state: "warning"`、`decision: "allowed-once"` 无结果 → `{ label: "已允许 · 等待结果", state: "ongoing" }`、`decision: "rejected"` 无结果 → `{ label: "已拒绝", state: "error" }`、`decision: "cancelled" | "unavailable"` 无结果 → `{ label: "审批已结束", state: "warning" }`。
   - 基础 `tool.status`（无 `result` / `decision` / HTTP 确认）：`"准备调用" | "已校验" | "等待结果"` → `"ongoing"`、`"等待审批"` → `"warning"`、`"审批已失效"` → `"warning"`。
2. `formatToolSummary`：
   - 失败/错误结果优先取错误首行（`error.message` / `error.code` / 错误文本首行）；
   - 否则从 `validatedArgs`（或可解析的 `rawArguments` 对象）提取关键 `key=value` 单行摘要，无法解析时回退截断单行 `rawArguments`。
3. `formatToolInput` & `formatToolOutput`：
   - `formatToolInput` 优先格式化 `validatedArgs`，否则尝试美化 `rawArguments` JSON，非 JSON 保留原文；
   - `formatToolOutput` 提取文本块内容，未知内容块以 JSON 字符串安全呈现，错误结果无文本时回退错误码与说明。
4. `selectPendingApprovals`：
   - `sessionId === null` 返回 `[]`；
   - 仅返回未决且本地请求未达 `confirmed` / `closed` 的工具项（`pending` / `unknown` 仍留队），保持原顺序；不同 Step 复用同一 `callId` 独立保留；`turn/end` 失效项出队。
5. `latestReasoningLine`：
   - 流式（`streaming = true`）取最后一行非空文本；结算（`streaming = false`）取首行非空文本；纯空白返回 `""`。
6. `view.ts` `commandCards`（在 `view.test.js` 补测）：
   - 为 `CommandCard` 新增 `state: "ongoing" | "done" | "warning" | "error"` 字段，基于 `command/done` 的 `kind`（`success` → `"done"`，其余 → `"error"`）与 `compaction/end` 状态准确派生，避免带自定义文案的成功命令被误判为 `"warning"`。

- [ ] **Step 2: 运行确认失败**

Run: `node --test apps/web/src/session/tools.test.js apps/web/src/session/view.test.js`
Expected: FAIL（新增导出与 `CommandCard.state` 尚不存在）。

- [ ] **Step 3: 实现 `apps/web/src/session/tools.ts` 新增纯函数与 `view.ts` `CommandCard.state`**

注意：纯 TypeScript（仅使用零 React/DOM 依赖的 `ApprovalRequestSnapshot` 结构兼容类型，确保 `node --test` 兼容）。

- [ ] **Step 4: 转绿 + 类型检查**

Run: `node --test apps/web/src/session/*.test.js && pnpm --filter @mharness/web typecheck`
Expected: 全部通过，`tsc` 退出码 0。

- [ ] **Step 5: 提交**

```powershell
$paths = "apps/web/src/session/tools.ts","apps/web/src/session/tools.test.js","apps/web/src/session/view.ts","apps/web/src/session/view.test.js"
git add $paths; git commit -m "feat(web): add tool summary, IO formatting, approval status mapping, and command state (4.1)" -- $paths
```

---

### Task 2（4.1b）: `ToolCard`、推理块与共享命令卡统一接入 `DisclosureRow`

**Files:**
- Modify `apps/web/src/features/conversation/ToolCard.tsx`、`ToolCard.module.css`
- Create `apps/web/src/features/conversation/ToolCard.test.tsx`
- Modify `apps/web/src/features/conversation/ConversationView.tsx`、`ConversationView.module.css`
- Modify `apps/web/src/tools-live.test.jsx`、`apps/web/src/app.test.jsx`、`apps/web/src/mcp-turn-acceptance.test.jsx`（按需更新原 `<details>` 选择器）

- [ ] **Step 1: 写失败测试** — `apps/web/src/features/conversation/ToolCard.test.tsx`

覆盖：
1. 默认折叠为 24px `DisclosureRow`，头部展示工具名、状态语义（`StateDot`）与关键参数/错误首行摘要。
2. 点击展开后显示 `IN` / `OUT` 双栏卡片（格式化输入参数与可读输出/错误文本），底部提供次级 `<details>`「协议详情」保留 `原始参数`、`工具版本`、`已校验参数` 与 `meta` / `错误码`。
3. HTTP 审批确认先于 SSE 时，工具行摘要完整展示 `已允许 · 等待结果`、`已拒绝`、`审批已失效`、`审批不存在`。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @mharness/web exec vitest run ToolCard`
Expected: FAIL（旧 `ToolCard` 仍为原生 `<details>`，无 `DisclosureRow`、`IN`/`OUT`、`协议详情` 与完整状态映射）。

- [ ] **Step 3: 重构 `ToolCard.tsx` / `ToolCard.module.css` 与 `ConversationView.tsx` 推理块/命令卡**
  1. `ToolCard.tsx`：
     - 使用 `<DisclosureRow icon={<ToolIcon />} label={tool.name} summary={summary} state={display.state} className={"tool-card " + styles.card}>`（不传重复的 `stateLabel={display.label}`，`StateDot` 读语义类别，可见 `summary` 展示 `display.label` 与摘要，避免屏幕阅读器双份重复朗读）。
     - `summary` 组合状态与单行摘要（`summaryText ? `${display.label} · ${summaryText}` : display.label`）。
     - 展开区：
       - `.ioGrid`（两栏 `IN` / `OUT` 卡片，窄屏单栏堆叠，每栏 `max-height: 150px; overflow: auto; background: var(--mh-code-surface); border-radius: var(--mh-radius-compact)`；当 `tool.result === undefined` 时 `OUT` 栏显示 `"等待输出"` 占位保持双栏结构稳定）；
       - 次级 `<details className={styles.protocol}><summary>协议详情</summary><dl>...</dl></details>`，包含 `原始参数`、`工具版本`、`已校验参数`、`结果`（完整 JSON 含 `error.code` 与 `meta`）。
     - 在 `4.1` 暂保留 `{tool.approval && <Approval ... />}` 在 `ToolCard` 根节点内（与 `DisclosureRow` 同级，确保折叠态审批按钮可达；过渡态保留必要审批详情供 `approval-live.test.jsx` 验证，待 `4.2` 迁移至 `ApprovalDock` 后立即删除）。
  2. `ConversationView.tsx`：
     - **推理块**：
       ```tsx
       {message.reasoning && (
         <DisclosureRow
           icon={<ReasoningIcon />}
           label="推理"
           summary={latestReasoningLine(message.reasoning, message.note === "正在生成")}
           state={message.note === "正在生成" ? "ongoing" : undefined}
           className={"reasoning-row " + styles["reasoning-row"]}
         >
           <p className={styles["reasoning-body"]}>{message.reasoning}</p>
         </DisclosureRow>
       )}
       ```
     - **共享命令卡**：
       - 外层保留 `<article key={...} className="command-card">`（兼容 `app.test.jsx` 中 `sharedCards` 按 `article` 检索命令卡的断言！），内部渲染 `<DisclosureRow icon={<CommandIcon />} label={entry.card.args ? `/${entry.card.name}${entry.card.args}` : `/${entry.card.name}`} summary={entry.card.result} state={entry.card.state} className="command-row">`。
       - 当存在 `entry.card.summary` 或 `entry.card.result.includes("\n")` 时传入展开面板内容（保留 `AssistantMarkdown` 渲染摘要），否则 `children` 为 `undefined`（静态单行披露行）。
  3. 同步更新因 `DisclosureRow` 折叠态按需卸载 `children` 而受影响的既有测试：
     - `tools-live.test.jsx`：更新为查 `.tool-card button[aria-expanded]` 与 `.reasoning-row button[aria-expanded]`，点击展开 `ToolCard`（及展开次级「协议详情」）后再断言 `IN / OUT`、`已校验参数`、`INVALID_INPUT`、`BUSINESS`、`展示`、`TOOL_NOT_STARTED`、`'{"n":99}'`；
     - `app.test.jsx`：共享命令卡断言展开 `button[aria-expanded]` 后再验证 `摘要一` / `即时摘要` / `继承摘要`，工具结果测试（`:930, :934`）展开工具行后再断言 `"工具结果"`；
     - `mcp-turn-acceptance.test.jsx`：工具行断言兼容 `DisclosureRow` 结构，展开工具行（及「协议详情」）后再断言 `error.code` 与详情。

- [ ] **Step 4: 转绿 + 全量验证（确保 4.1 提交节点全量测试真实全绿）**

Run: `pnpm --filter @mharness/web typecheck && pnpm --filter @mharness/web test`
Expected: `node --test` 与 Vitest 全部测试文件全绿，`tsc` 退出码 0。

- [ ] **Step 5: 提交（标记 `4.1` 完成）**

```powershell
$paths = "apps/web/src/features/conversation/ToolCard.tsx","apps/web/src/features/conversation/ToolCard.module.css","apps/web/src/features/conversation/ToolCard.test.tsx","apps/web/src/features/conversation/ConversationView.tsx","apps/web/src/features/conversation/ConversationView.module.css","apps/web/src/tools-live.test.jsx","apps/web/src/app.test.jsx","apps/web/src/mcp-turn-acceptance.test.jsx"
git add $paths; git commit -m "feat(web): unify ToolCard, reasoning, and command cards on DisclosureRow (4.1)" -- $paths
```

---

### Task 3（4.2）: 底部审批瀑布流停靠面板 `ApprovalDock` 与从 `ToolCard` 抽离

**Files:**
- Create `apps/web/src/features/conversation/ApprovalDock.tsx`、`ApprovalDock.module.css`、`ApprovalDock.test.tsx`
- Modify `apps/web/src/features/conversation/ToolCard.tsx`（移除内嵌 `<Approval>`）
- Modify `apps/web/src/App.tsx`（在 `<MessageStream />` 与 `<Composer />` 之间挂载 `<ApprovalDock />`）
- Modify `apps/web/src/approval-live.test.jsx`、`apps/web/src/approval-cancel-live.test.jsx`、`apps/web/src/app.test.jsx`、`apps/web/src/mcp-turn-acceptance.test.jsx`
- Modify `openspec/changes/frontend-ux-visual-refinement/tasks.md`（勾选 `4.1`、`4.2`）

- [ ] **Step 1: 写失败测试** — `apps/web/src/features/conversation/ApprovalDock.test.tsx`

覆盖：
1. 无活跃待审批时不渲染任何节点（`innerHTML === ""`）。
2. 单项待审批直接展示琥珀警示条、工具名、版本、审批原因、已校验参数预览，以及「拒绝」和「单次允许」按钮（不显示 `1 / N` 计数）。
3. 多并发待审批瀑布流（2 个未决 `approval/asked`）：
   - 初始展示第 1 项并标明 `1 / 2`；
   - 第 1 项 HTTP 确认后自动移出停靠面板并切换展示第 2 项（计数隐藏）；
   - 第 2 项也确认/关闭后整个停靠面板收起。
4. 保留 `useApprovals` 请求锁边界：`pending` 禁用双按钮；`unknown`（`outcome: "allowed-once"`）仅允许重试「单次允许」并禁用「拒绝」。
5. 键盘快捷键边界：仅当面板容器自身聚焦（`event.target === event.currentTarget`）且非 IME 组合时，`Enter` 触发 `allowed-once`、`Escape` 触发 `rejected`；聚焦内部按钮按 `Enter` 不重复触发。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @mharness/web exec vitest run ApprovalDock`
Expected: FAIL，`Failed to resolve import "./ApprovalDock.tsx"`。

- [ ] **Step 3: 实现 `ApprovalDock.tsx`、`ApprovalDock.module.css` 并接线 `App.tsx` 与 `ToolCard.tsx`**
  1. `ApprovalDock.tsx`：
     - 接收 `{ tools, sessionId, enabled, approvals }`；
     - 用 `selectPendingApprovals(tools, sessionId, approvals.get)` 提取活跃队首项 `current = pending[0]`；空时返回 `null`。
     - 容器 `<section className={"approval-dock " + styles.dock} tabIndex={0} role="region" aria-label="审批详情" onKeyDown={keyboard}>`：
       - `keyboard` 守卫：`if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.target !== event.currentTarget) return;`（防止长按 `Enter`/`Escape` 在 `1 / N` 瀑布流连续误批下一项）。
       - 顶部琥珀色警示条：`<StateDot state="warning" label="等待审批" />`、`"等待审批"`、工具名与条件渲染版本（`{current.version && <span>{current.version}</span>}`，缺失时不渲染 `undefined`）、若 `pending.length > 1` 显示 `<span className={styles.counter}>{`1 / ${pending.length}`}</span>`。
       - 审批原因 `<p className={styles.reason}>审批原因：{approval.reason}</p>`。
       - 已校验参数预览（若 `current.validatedArgs !== undefined`）：`<pre className={styles.args}>{JSON.stringify(current.validatedArgs, null, 2)}</pre>`（限高可滚动）。
       - 状态提示 `<p role="status" className={styles.status}>{pendingReq ? "正在提交" : uncertain ? "结果未知，请重试相同决定" : enabled ? "等待审批" : "等待同步"}</p>`。
       - 操作按钮区：「拒绝」（次按钮）与「单次允许」（主按钮），复用相同 `submit(outcome)` 守卫。
  2. `App.tsx`：
     - 从 `conversation.state.sessionId === conversation.selected ? projectTools(conversation.state.records) : []` 派生当前会话工具列表，在 `<MessageStream />` 与 `<Composer />` 之间渲染：
       `<ApprovalDock tools={activeTools} sessionId={conversation.selected} enabled={conversation.state.sessionId === conversation.selected && conversation.state.status === "ready"} approvals={conversation.approvals} />`。
     - 下方 `<Composer />` 保持常驻渲染，确保运行态正方形「取消任务」按钮始终可达。
  3. `ToolCard.tsx`：
     - 移除 `<Approval />` 挂载（`Approval.tsx` 保留供 `app.test.jsx` 独立组件单测继续覆盖，不删除）。
  4. 更新受影响测试：
     - `approval-live.test.jsx` & `approval-cancel-live.test.jsx`：
       - `approval-live.test.jsx:129`：因同步 handler 立即产生 `tool/result` 使 `ApprovalDock` 收起且 `ToolCard` 直接收敛为 `"成功"`，将等待条件更新为 `executions === 1 && (container.textContent.includes("已允许") || container.textContent.includes("成功"))`；
       - `approval-live.test.jsx:151`：拒绝后 `APPROVAL_REJECTED` 立即收敛为 `"失败"`（保持与 `mcp-turn-acceptance.test.jsx` 语义一致），将等待条件更新为 `container.textContent.includes("已拒绝") || container.textContent.includes("失败")`；
       - 核对审批完成后 `[aria-label="审批详情"]` 停靠面板自动收起（`querySelector('[aria-label="审批详情"]')` 为 `null`），同时工具行显示对应权威状态，且取消按钮在审批期间始终可达。
     - `app.test.jsx`：补充 1 条集成回归测试验证多并发待审批 `1 / 2` 瀑布流、HTTP 先于 SSE 确认时底部切到第 2 项且第 1 项工具行显示 `已允许 · 等待结果`、且下方取消按钮始终可达。

- [ ] **Step 4: 转绿 + 全量验证**

Run: `pnpm typecheck && pnpm --filter @mharness/web build && pnpm --filter @mharness/web test`
Expected: `node --test` 全通过（含新增 `tools.test.js`）、Vitest 全绿（含新增 `ToolCard.test.tsx`、`ApprovalDock.test.tsx`）、`typecheck` 与 `build` 退出码 0。

- [ ] **Step 5: 勾选 `tasks.md` 的 `4.1`、`4.2` 并提交**

```powershell
git add -f docs/superpowers/plans/2026-11-29-frontend-ux-batch-4-disclosure-approval-dock.md
$paths = "docs/superpowers/plans/2026-11-29-frontend-ux-batch-4-disclosure-approval-dock.md","apps/web/src/features/conversation/ApprovalDock.tsx","apps/web/src/features/conversation/ApprovalDock.module.css","apps/web/src/features/conversation/ApprovalDock.test.tsx","apps/web/src/features/conversation/ToolCard.tsx","apps/web/src/App.tsx","apps/web/src/approval-live.test.jsx","apps/web/src/approval-cancel-live.test.jsx","apps/web/src/app.test.jsx","apps/web/src/mcp-turn-acceptance.test.jsx","openspec/changes/frontend-ux-visual-refinement/tasks.md"
git add $paths; git commit -m "feat(web): extract bottom ApprovalDock waterfall panel and mark tasks 4.1-4.2 complete" -- $paths
```
