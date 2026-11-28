# frontend-ux-visual-refinement 第一批（1.1 → 1.2）视觉原语与受控待发队列 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 每个行为先写测试并确认其因预期原因失败，再写最小实现转绿（`test-driven-development`）。

**Goal:** 让 Web 测试入口同时执行 `.test.jsx` / `.test.tsx` 与纯逻辑测试，交付状态语义色、`StateDot`、24px `DisclosureRow` 与受控 `QueueDock`，并在夹具 `?scenario=queue` 中可操作。

**Architecture:** 视觉原语放在 `apps/web/src/components/ui/`，以 CSS Module + 全局语义类名（沿用 `"name " + styles.name` 约定）实现；悬停箭头、减少动态效果等可测行为由组件状态驱动（而非只靠 CSS），使 jsdom 可验证。`QueueDock` 为纯受控组件，只回报 `onEdit / onRemove / onSendNow` 意图，不接入 `useConversation`（真实队列留给后续 `Inbox` 变更）。IME 回车守卫抽为 `useImeGuard`，供本批 `QueueDock` 与 `2.2` Composer 复用。

**Tech Stack:** React 19、TypeScript 5.9（strict）、Vite 7、Vitest 5 + jsdom 31（无 Testing Library，沿用 `react-dom/client` + `act`）、Node `--test`。

**范围与边界**

- 本批仅覆盖 `tasks.md` 的 `1.1`、`1.2`；不改 `useConversation`、`ConversationView`、`ToolCard`（`DisclosureRow` 在 `4.1` 才接入）。
- 起始提交：`b590302db08a0b0889a969d3becf7799f7421dea`；分支：`feat/frontend-ux-visual-refinement`（已从 `feat/session-persistence-refactor` 切出）。
- 工作区已有与本变更无关的改动（`.agents/skills/openspec-update-change/SKILL.md`、`.gitignore`、`AGENTS.md`、`README.md`、`apps/server/package.json`、`openspec/config.yaml` 未暂存；`docs/superpowers/plans/2026-11-17-deepseek-provider.md`、`2026-11-21-compaction-d-shared-command-cards.md` 已暂存）。**所有提交必须使用 `git commit -m ... -- <路径>` 只提交本任务路径**，不得 `git add -A` 或无路径提交。
- 基线（2026-11-29 03:12）：`pnpm --filter @mharness/web test` 全绿，Vitest `10 files / 164 tests passed`（只收集 `.test.jsx`）。
- 浏览器验收环境：`playwright-core@1.60.0` 可用路径 `D:\Cdocument\desktop\QZH\usehook-exporter\node_modules\playwright-core`（备选 `C:\Windows\Temp\mharness-browser-tools-6tjefakhju2\node_modules\.pnpm\playwright-core@1.60.0\node_modules\playwright-core`），`%LOCALAPPDATA%\ms-playwright` 已有 `chromium-1223` / `chromium_headless_shell-1223`。

## File Structure

| 路径 | 动作 | 职责 |
|---|---|---|
| `apps/web/package.json` | Modify | `test` 脚本追加 `.test.tsx` 过滤 |
| `apps/web/src/theme.css` | Modify | 新增状态语义色；系统深色块改为 `:root:not([data-theme="light"])`；新增 `:root[data-theme="dark"]` |
| `apps/web/src/theme.test.tsx` | Create | 解析 `theme.css`，校验语义色存在、两份深色块逐项一致、浅色属性可压过系统深色 |
| `apps/web/src/testing/dom.ts` | Create | `.test.tsx` 共享的挂载、点击、键盘、输入辅助（非测试文件，不被 Vitest 收集） |
| `apps/web/src/components/ui/StateDot.tsx` + `.module.css` | Create | 四态状态点（形状 + 颜色 + 视觉隐藏文本） |
| `apps/web/src/components/ui/use-prefers-reduced-motion.ts` | Create | `matchMedia` 订阅减少动态效果偏好（无 `matchMedia` 时为 `false`） |
| `apps/web/src/components/ui/DisclosureRow.tsx` + `.module.css` | Create | 24px 披露行：图标/箭头切换、键盘展开、运行扫光与降级 |
| `apps/web/src/components/ui/DisclosureRow.test.tsx` | Create | `StateDot` 与 `DisclosureRow` 组件测试 |
| `apps/web/src/components/ui/use-ime-guard.ts` | Create | IME 安全回车判定（`isComposing`、`keyCode 229`、`compositionend` 后 10ms、`repeat`） |
| `apps/web/src/features/conversation/QueueDock.tsx` + `.module.css` | Create | 受控待发队列 |
| `apps/web/src/features/conversation/QueueDock.test.tsx` | Create | 队列全部交互测试 |
| `apps/web/src/fixtures/QueueScenario.tsx` + `.module.css` | Create | 夹具队列演示（本地 state 驱动 + 空/单条/多条预设 + 回调记录） |
| `apps/web/src/fixture.tsx` | Modify | 用 `data-theme` 替换硬编码颜色表；`?scenario=queue` 渲染 `QueueScenario` |
| `apps/web/src/fixture-queue.test.jsx` | Create | 夹具队列场景与显式主题测试 |
| `openspec/changes/frontend-ux-visual-refinement/tasks.md` | Modify | 勾选 `1.1`、`1.2` |

---

### Task 0: 提交变更输入与本计划

**Files:** `openspec/changes/frontend-ux-visual-refinement/**`（当前未跟踪）、本计划文件。

- [ ] **Step 1: 只提交这两组路径**

```powershell
git add openspec/changes/frontend-ux-visual-refinement docs/superpowers/plans/2026-11-29-frontend-ux-batch-1-visual-primitives.md
git commit -m "docs(openspec): add frontend-ux-visual-refinement change and batch 1 plan" -- openspec/changes/frontend-ux-visual-refinement docs/superpowers/plans/2026-11-29-frontend-ux-batch-1-visual-primitives.md
git status --short
```

Expected: 两份既有暂存计划（deepseek / compaction-d）仍显示为 `A `，6 个无关修改仍为 ` M`。

---

### Task 1（1.1a）: 测试入口覆盖 `.test.tsx` 与主题语义色

**Files:** Modify `apps/web/package.json`、`apps/web/src/theme.css`、`apps/web/src/fixture.tsx:26-31`；Create `apps/web/src/theme.test.tsx`。

- [ ] **Step 1: 写主题失败测试** — `apps/web/src/theme.test.tsx`

```tsx
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const css = readFileSync(new URL("./theme.css", import.meta.url), "utf8");
const semantic = ["--mh-ongoing", "--mh-success", "--mh-warning", "--mh-warning-surface", "--mh-danger-hover", "--mh-code-surface", "--mh-sweep"];

/** 返回首个 `selector {` 规则体；主题块内部不含嵌套花括号。 */
function body(selector: string) {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`theme.css 缺少 ${selector}`);
  const open = css.indexOf("{", start);
  return css.slice(open + 1, css.indexOf("}", open));
}
const variables = (text: string) => [...text.matchAll(/(--mh-[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()] as const);

test("浅色基线定义全部状态语义色", () => {
  const light = new Map(variables(body(":root")));
  for (const name of semantic) expect(light.has(name), name).toBe(true);
});

test("系统深色只在未显式选择浅色时生效，并覆盖全部状态语义色", () => {
  expect(css).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{/);
  const dark = body(':root:not([data-theme="light"])');
  expect(dark).toContain("color-scheme: dark");
  const names = new Set(variables(dark).map(([name]) => name));
  for (const name of semantic) expect(names.has(name), name).toBe(true);
});

test("显式深色与系统深色逐项一致，且只覆盖浅色基线已有变量", () => {
  const system = body(':root:not([data-theme="light"])');
  const explicit = body(':root[data-theme="dark"]');
  expect(explicit).toContain("color-scheme: dark");
  expect(variables(explicit)).toEqual(variables(system));
  const light = new Set(variables(body(":root")).map(([name]) => name));
  for (const [name] of variables(explicit)) expect(light.has(name), name).toBe(true);
});
```

- [ ] **Step 2: 证明当前脚本不收集 `.test.tsx`**

Run: `pnpm --filter @mharness/web exec vitest run .test.jsx --reporter=verbose 2>&1 | Select-String "theme.test"`
Expected: 无输出（文件未被收集）——这是要修复的缺口。

- [ ] **Step 3: 修改 `apps/web/package.json` 的 `test` 脚本**

```json
"test": "node --test src/session/*.test.js && vitest run .test.jsx .test.tsx"
```

- [ ] **Step 4: 运行并确认因预期原因失败**

Run: `pnpm --filter @mharness/web exec vitest run .test.tsx`
Expected: FAIL，`theme.css 缺少 :root:not([data-theme="light"])` 及 `--mh-ongoing` 断言失败。

- [ ] **Step 5: 重写 `apps/web/src/theme.css`**（保留既有全部变量与取值，新增语义色与两份深色块）

```css
/* 视觉变量参考 DSH ui-theme；独立命名使页面无需依赖其插件或全局样式。
 * 主题默认跟随系统明暗偏好；根元素 data-theme="light"|"dark" 可显式覆盖（夹具与后续主题切换使用）。 */
:root {
  color-scheme: light;
  --mh-font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
    "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif;
  --mh-font-mono: "SF Mono", Consolas, "Liberation Mono", Menlo, monospace;
  --mh-text-size: 14px;
  --mh-text-leading: 22px;
  --mh-radius-detail: 4px;
  --mh-radius-compact: 8px;
  --mh-radius-control: 12px;
  --mh-radius-group: 16px;
  --mh-radius-message: 20px;
  --mh-radius-panel: 28px;
  --mh-ease: cubic-bezier(0.4, 0, 0.2, 1);
  --mh-duration: 200ms;
  --mh-workspace: #ffffff;
  --mh-sidebar: #f9fafb;
  --mh-surface: #ffffff;
  --mh-surface-muted: #f5f6f7;
  --mh-text: #0f1115;
  --mh-text-secondary: #61666b;
  --mh-text-muted: #727780;
  --mh-line: rgb(0 0 0 / 8%);
  --mh-stroke: rgb(0 0 0 / 14%);
  --mh-hover: rgb(38 49 72 / 6%);
  --mh-active: rgb(38 49 72 / 10%);
  --mh-primary: #0f1115;
  --mh-primary-hover: #43454a;
  --mh-on-primary: #ffffff;
  --mh-focus: #4176e6;
  --mh-error: #b42318;
  --mh-error-surface: #fff4f2;
  --mh-selection: #e4edfd;
  --mh-scrollbar: rgb(97 102 107 / 24%);
  --mh-shadow-soft: 0 4px 16px rgb(0 0 0 / 3%), 0 0 24px rgb(0 0 0 / 3%);
  /* 状态语义色：进行中、成功、琥珀警示、危险悬停、代码块底色与运行扫光。 */
  --mh-ongoing: #2f6fe4;
  --mh-success: #1f8a4c;
  --mh-warning: #b45309;
  --mh-warning-surface: #fff7e6;
  --mh-danger-hover: #912018;
  --mh-code-surface: #f6f7f9;
  --mh-sweep: rgb(65 118 230 / 10%);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --mh-workspace: #232324;
    --mh-sidebar: #1b1b1c;
    --mh-surface: #2c2c2e;
    --mh-surface-muted: #353638;
    --mh-text: #f9fafb;
    --mh-text-secondary: #cfd3d6;
    --mh-text-muted: #adb2b8;
    --mh-line: rgb(255 255 255 / 8%);
    --mh-stroke: rgb(255 255 255 / 16%);
    --mh-hover: rgb(255 255 255 / 8%);
    --mh-active: rgb(255 255 255 / 14%);
    --mh-primary: #f9fafb;
    --mh-primary-hover: #ebeef2;
    --mh-on-primary: #0f1115;
    --mh-focus: #83aaff;
    --mh-error: #ffaaa2;
    --mh-error-surface: #3a2424;
    --mh-selection: #34415b;
    --mh-scrollbar: rgb(207 211 214 / 24%);
    --mh-ongoing: #83aaff;
    --mh-success: #6fd39a;
    --mh-warning: #f5b454;
    --mh-warning-surface: #3a2f1c;
    --mh-danger-hover: #ffc4bd;
    --mh-code-surface: #1e1e20;
    --mh-sweep: rgb(131 170 255 / 12%);
  }
}

/* 与上方系统深色块逐项一致；theme.test.tsx 校验两者不漂移。 */
:root[data-theme="dark"] {
  color-scheme: dark;
  --mh-workspace: #232324;
  --mh-sidebar: #1b1b1c;
  --mh-surface: #2c2c2e;
  --mh-surface-muted: #353638;
  --mh-text: #f9fafb;
  --mh-text-secondary: #cfd3d6;
  --mh-text-muted: #adb2b8;
  --mh-line: rgb(255 255 255 / 8%);
  --mh-stroke: rgb(255 255 255 / 16%);
  --mh-hover: rgb(255 255 255 / 8%);
  --mh-active: rgb(255 255 255 / 14%);
  --mh-primary: #f9fafb;
  --mh-primary-hover: #ebeef2;
  --mh-on-primary: #0f1115;
  --mh-focus: #83aaff;
  --mh-error: #ffaaa2;
  --mh-error-surface: #3a2424;
  --mh-selection: #34415b;
  --mh-scrollbar: rgb(207 211 214 / 24%);
  --mh-ongoing: #83aaff;
  --mh-success: #6fd39a;
  --mh-warning: #f5b454;
  --mh-warning-surface: #3a2f1c;
  --mh-danger-hover: #ffc4bd;
  --mh-code-surface: #1e1e20;
  --mh-sweep: rgb(131 170 255 / 12%);
}
```

- [ ] **Step 6: 夹具改用 `data-theme`**，把 `apps/web/src/fixture.tsx:26-31` 整段（`light` / `dark` 颜色表与 `setProperty` 循环）替换为：

```tsx
// 显式主题交给 theme.css 的 data-theme 规则，夹具不再维护第二份颜色表。
if (mode === "light" || mode === "dark") document.documentElement.dataset.theme = mode;
```

- [ ] **Step 7: 转绿**

Run: `pnpm --filter @mharness/web exec vitest run .test.tsx; pnpm --filter @mharness/web exec vitest run dev-fixture`
Expected: `theme.test.tsx` 3 passed；`dev-fixture.test.jsx` 1 passed。

- [ ] **Step 8: 提交**

```powershell
git add apps/web/package.json apps/web/src/theme.css apps/web/src/theme.test.tsx apps/web/src/fixture.tsx
git commit -m "feat(web): run tsx tests and add semantic state theme tokens (1.1)" -- apps/web/package.json apps/web/src/theme.css apps/web/src/theme.test.tsx apps/web/src/fixture.tsx
```

---

### Task 2（1.1b）: `StateDot` 与 `DisclosureRow`

**Files:** Create `apps/web/src/testing/dom.ts`、`apps/web/src/components/ui/StateDot.tsx`、`StateDot.module.css`、`use-prefers-reduced-motion.ts`、`DisclosureRow.tsx`、`DisclosureRow.module.css`、`DisclosureRow.test.tsx`。

- [ ] **Step 1: 测试辅助** — `apps/web/src/testing/dom.ts`

```ts
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** 已挂载的测试根节点。 */
export type Mounted = { container: HTMLDivElement; render(ui: ReactNode): void; unmount(): void };

/** 把元素挂载到独立容器；返回的 render 用同一根节点重渲染新 Props。 */
export function mount(ui: ReactNode): Mounted {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(ui));
  return {
    container,
    render(next) { act(() => root.render(next)); },
    unmount() { act(() => root.unmount()); container.remove(); },
  };
}

/** 在 act 内派发原生事件并返回该事件，便于断言 defaultPrevented。 */
export function dispatch<E extends Event>(target: Element, event: E): E {
  act(() => { target.dispatchEvent(event); });
  return event;
}

/** 派发 keydown；keyCode 通过属性覆盖写入，兼容 jsdom 对旧字段的初始化差异。 */
export function keyDown(target: Element, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  if (init.keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: init.keyCode });
  return dispatch(target, event);
}

/** 点击元素。 */
export function click(target: Element) {
  act(() => { (target as HTMLElement).click(); });
}

/** 以原生 setter 写入受控输入值并触发 React onChange。 */
export function typeInto(field: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** 按 aria-label 查找唯一元素，找不到时直接失败。 */
export function byLabel<T extends Element = HTMLElement>(scope: ParentNode, label: string): T {
  const found = scope.querySelector<T>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`找不到 aria-label="${label}"`);
  return found;
}
```

- [ ] **Step 2: 写失败测试** — `apps/web/src/components/ui/DisclosureRow.test.tsx`

```tsx
// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { act } from "react";
import { StateDot, type StateKind } from "./StateDot.tsx";
import { DisclosureRow } from "./DisclosureRow.tsx";
import { click, dispatch, keyDown, mount, type Mounted } from "../../testing/dom.ts";

let mounted: Mounted | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; vi.unstubAllGlobals(); });
const glyph = <svg data-testid="glyph" />;
const header = () => mounted!.container.querySelector("button")!;

test("StateDot 四类状态均有语义属性与辅助技术文本，可覆盖文案", () => {
  const expected: Record<StateKind, string> = { ongoing: "进行中", done: "已完成", warning: "需要注意", error: "失败" };
  for (const [state, label] of Object.entries(expected) as [StateKind, string][]) {
    mounted = mount(<StateDot state={state} />);
    const dot = mounted.container.querySelector(`[data-state="${state}"]`)!;
    expect(dot.textContent).toBe(label);
    expect(dot.querySelector('[aria-hidden="true"]')).not.toBeNull();
    mounted.unmount();
  }
  mounted = mount(<StateDot state="error" label="已超时" />);
  expect(mounted.container.textContent).toBe("已超时");
});

test("默认收起，点击展开后渲染面板，并以 aria 关联头部与区域", () => {
  mounted = mount(<DisclosureRow icon={glyph} label="示例工具" summary="query=隔离" state="ongoing"><p>详情</p></DisclosureRow>);
  const button = header();
  const region = mounted.container.querySelector('[role="region"]') as HTMLElement;
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(button.textContent).toContain("示例工具");
  expect(button.textContent).toContain("进行中");
  expect(button.textContent).toContain("query=隔离");
  expect(region.hidden).toBe(true);
  expect(region.textContent).toBe("");
  expect(button.getAttribute("aria-controls")).toBe(region.id);
  expect(region.getAttribute("aria-labelledby")).toBe(button.id);
  click(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(region.hidden).toBe(false);
  expect(region.textContent).toBe("详情");
});

test("Enter 与 Space 切换展开并阻止原生激活，重复按键与其他键不切换", () => {
  mounted = mount(<DisclosureRow icon={glyph} label="推理"><p>全文</p></DisclosureRow>);
  const button = header();
  expect(keyDown(button, { key: "Enter" }).defaultPrevented).toBe(true);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(keyDown(button, { key: " " }).defaultPrevented).toBe(true);
  expect(button.getAttribute("aria-expanded")).toBe("false");
  keyDown(button, { key: "Enter", repeat: true });
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(keyDown(button, { key: "a" }).defaultPrevented).toBe(false);
  expect(button.getAttribute("aria-expanded")).toBe("false");
  const up = new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true });
  expect(dispatch(button, up).defaultPrevented).toBe(true);
});

test("悬停或聚焦时左侧图标切换为展开箭头，离开后恢复", () => {
  mounted = mount(<DisclosureRow icon={glyph} label="命令"><p>结果</p></DisclosureRow>);
  const button = header();
  const icon = () => button.querySelector("[data-icon]")!;
  expect(icon().getAttribute("data-icon")).toBe("glyph");
  expect(icon().querySelector('[data-testid="glyph"]')).not.toBeNull();
  dispatch(button, new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
  expect(icon().getAttribute("data-icon")).toBe("chevron");
  dispatch(button, new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
  expect(icon().getAttribute("data-icon")).toBe("glyph");
  act(() => button.focus());
  expect(icon().getAttribute("data-icon")).toBe("chevron");
  act(() => button.blur());
  expect(icon().getAttribute("data-icon")).toBe("glyph");
});

test("无详情内容时渲染为不可展开的静态行", () => {
  mounted = mount(<DisclosureRow icon={glyph} label="/compact" state="done" />);
  expect(mounted.container.querySelector("button")).toBeNull();
  expect(mounted.container.querySelector('[role="region"]')).toBeNull();
  expect(mounted.container.querySelector('[data-icon="glyph"]')).not.toBeNull();
  expect(mounted.container.textContent).toContain("已完成");
});

test("受控模式只回报下一状态，不自行切换", () => {
  const onExpandedChange = vi.fn();
  mounted = mount(<DisclosureRow icon={glyph} label="工具" expanded={false} onExpandedChange={onExpandedChange}><p>x</p></DisclosureRow>);
  click(header());
  expect(onExpandedChange).toHaveBeenCalledWith(true);
  expect(header().getAttribute("aria-expanded")).toBe("false");
});

test("进行中显示扫光；偏好减少动态效果时移除扫光并随偏好变化更新", () => {
  mounted = mount(<DisclosureRow icon={glyph} label="工具" state="ongoing"><p>x</p></DisclosureRow>);
  expect(mounted.container.querySelector("[data-sweep]")).not.toBeNull();
  mounted.render(<DisclosureRow icon={glyph} label="工具" state="done"><p>x</p></DisclosureRow>);
  expect(mounted.container.querySelector("[data-sweep]")).toBeNull();
  mounted.unmount();

  const listeners = new Set<() => void>();
  const media = { matches: true, addEventListener: (_: string, fn: () => void) => listeners.add(fn), removeEventListener: (_: string, fn: () => void) => listeners.delete(fn) };
  vi.stubGlobal("matchMedia", (query: string) => { expect(query).toBe("(prefers-reduced-motion: reduce)"); return media; });
  mounted = mount(<DisclosureRow icon={glyph} label="工具" state="ongoing"><p>x</p></DisclosureRow>);
  expect(mounted.container.querySelector("[data-sweep]")).toBeNull();
  media.matches = false;
  act(() => { for (const fn of listeners) fn(); });
  expect(mounted.container.querySelector("[data-sweep]")).not.toBeNull();
});
```

- [ ] **Step 3: 运行确认失败**

Run: `pnpm --filter @mharness/web exec vitest run DisclosureRow`
Expected: FAIL，`Failed to resolve import "./StateDot.tsx"`。

- [ ] **Step 4: `apps/web/src/components/ui/StateDot.tsx`**

```tsx
import styles from "./StateDot.module.css";

/** 状态点语义：进行中、成功完成、需要注意、失败。 */
export type StateKind = "ongoing" | "done" | "warning" | "error";

/** 各状态缺省的辅助技术文本。 */
export const stateLabels: Record<StateKind, string> = { ongoing: "进行中", done: "已完成", warning: "需要注意", error: "失败" };

/** 渲染语义状态点；形状与颜色同时区分状态，并为辅助技术提供视觉隐藏文本。
 * @param props.state - 状态语义。
 * @param props.label - 可选状态文本，缺省时使用 `stateLabels`。
 * @returns 行内状态点。
 */
export function StateDot({ state, label }: { state: StateKind; label?: string }) {
  return (
    <span className={"state-dot " + styles.dot} data-state={state}>
      <span className={styles.mark} aria-hidden="true" />
      <span className={styles.label}>{label ?? stateLabels[state]}</span>
    </span>
  );
}
```

`apps/web/src/components/ui/StateDot.module.css`

```css
.dot { position: relative; display: inline-flex; flex: none; align-items: center; justify-content: center; width: 12px; height: 12px; }
.mark { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
/* 形状区分状态：进行中空心脉冲环、完成实心圆、警示菱形、失败方块。 */
.dot[data-state="ongoing"] { color: var(--mh-ongoing); }
.dot[data-state="ongoing"] .mark { background: transparent; box-shadow: inset 0 0 0 1.5px currentColor; animation: pulse 1.6s var(--mh-ease) infinite; }
.dot[data-state="done"] { color: var(--mh-success); }
.dot[data-state="warning"] { color: var(--mh-warning); }
.dot[data-state="warning"] .mark { width: 6px; height: 6px; border-radius: 1px; transform: rotate(45deg); }
.dot[data-state="error"] { color: var(--mh-error); }
.dot[data-state="error"] .mark { border-radius: 1.5px; }
.label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
@media (prefers-reduced-motion: reduce) { .dot[data-state="ongoing"] .mark { animation: none; } }
```

- [ ] **Step 5: `apps/web/src/components/ui/use-prefers-reduced-motion.ts`**

```ts
import { useSyncExternalStore } from "react";

const query = "(prefers-reduced-motion: reduce)";
const media = () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query) : null);

function subscribe(notify: () => void) {
  const list = media();
  list?.addEventListener("change", notify);
  return () => list?.removeEventListener("change", notify);
}

/** 订阅系统「减少动态效果」偏好；环境不支持 matchMedia 时视为未开启。
 * @returns 用户偏好减少动态效果时为 true。
 */
export function usePrefersReducedMotion() {
  return useSyncExternalStore(subscribe, () => media()?.matches ?? false, () => false);
}
```

- [ ] **Step 6: `apps/web/src/components/ui/DisclosureRow.tsx`**

```tsx
import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { StateDot, type StateKind } from "./StateDot.tsx";
import { usePrefersReducedMotion } from "./use-prefers-reduced-motion.ts";
import styles from "./DisclosureRow.module.css";

type DisclosureRowProps = {
  /** 左侧装饰图标；可展开行在悬停或聚焦时切换为展开箭头。 */
  icon: ReactNode;
  /** 主标签，如工具名、`推理` 或 `/compact`。 */
  label: ReactNode;
  /** 单行次级摘要，超出省略。 */
  summary?: ReactNode;
  state?: StateKind;
  /** 覆盖状态点的辅助技术文本。 */
  stateLabel?: string;
  /** 受控展开状态；缺省时组件自行管理。 */
  expanded?: boolean;
  defaultExpanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** 展开面板内容；为空时渲染为不可展开的静态行。 */
  children?: ReactNode;
  className?: string;
};

/** 渲染 24px 紧凑披露行，统一工具、推理与命令的折叠展示。
 * 键盘 Enter / Space 切换展开；进行中显示扫光，偏好减少动态效果时移除。
 * @returns 披露行及其按需渲染的详情区域。
 */
export function DisclosureRow({ icon, label, summary, state, stateLabel, expanded: controlled, defaultExpanded = false, onExpandedChange, children, className }: DisclosureRowProps) {
  const [uncontrolled, setUncontrolled] = useState(defaultExpanded);
  const [pointed, setPointed] = useState(false);
  const [focused, setFocused] = useState(false);
  const reducedMotion = usePrefersReducedMotion();
  const headerId = useId();
  const panelId = useId();
  const expandable = children !== undefined && children !== null && children !== false;
  const expanded = expandable && (controlled ?? uncontrolled);
  const showChevron = expandable && (pointed || focused);
  useEffect(() => {
    if (!expandable) { setPointed(false); setFocused(false); }
  }, [expandable]);

  function toggle() {
    const next = !expanded;
    if (controlled === undefined) setUncontrolled(next);
    onExpandedChange?.(next);
  }
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "Enter" && event.key !== " ") return;
    // 自行处理激活，避免与原生 click 双触发；长按重复不反复开合。
    event.preventDefault();
    if (!event.repeat) toggle();
  }

  const content = (
    <>
      <span className={styles.icon} aria-hidden="true" data-icon={showChevron ? "chevron" : "glyph"}>
        {showChevron ? <Chevron expanded={expanded} /> : icon}
      </span>
      <span className={styles.label}>{label}</span>
      {state && <StateDot state={state} label={stateLabel} />}
      {summary !== undefined && summary !== null && <span className={styles.summary}>{summary}</span>}
      {state === "ongoing" && !reducedMotion && <span className={styles.sweep} data-sweep="" aria-hidden="true" />}
    </>
  );
  return (
    <div className={["disclosure-row", styles.row, className].filter(Boolean).join(" ")} data-state={state} data-expanded={expanded || undefined}>
      {expandable ? (
        <button
          type="button"
          id={headerId}
          className={styles.header}
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={toggle}
          onKeyDown={onKeyDown}
          onKeyUp={(event) => { if (event.key === " ") event.preventDefault(); }}
          onMouseEnter={() => setPointed(true)}
          onMouseLeave={() => setPointed(false)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        >
          {content}
        </button>
      ) : (
        <div className={styles.header}>{content}</div>
      )}
      {expandable && (
        <div id={panelId} role="region" aria-labelledby={headerId} className={styles.panel} hidden={!expanded}>
          {expanded ? children : null}
        </div>
      )}
    </div>
  );
}

function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" className={styles.chevron} data-expanded={expanded || undefined}>
      <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
```

`apps/web/src/components/ui/DisclosureRow.module.css`

```css
.row { position: relative; min-width: 0; }
.header {
  position: relative; display: flex; align-items: center; gap: 8px;
  width: 100%; height: 24px; min-width: 0; padding: 0 6px;
  border: 0; border-radius: var(--mh-radius-detail); overflow: hidden;
  background: transparent; color: var(--mh-text-secondary);
  font-size: 13px; line-height: 24px; text-align: left;
}
button.header { cursor: pointer; transition: background-color var(--mh-duration) var(--mh-ease), color var(--mh-duration) var(--mh-ease); }
@media (hover: hover) { button.header:hover { background: var(--mh-hover); color: var(--mh-text); } }
button.header:active { background: var(--mh-active); }
button.header:focus-visible { outline: 2px solid var(--mh-focus); outline-offset: 1px; }
.icon { display: inline-grid; flex: none; place-items: center; width: 16px; height: 16px; color: var(--mh-text-muted); }
.icon svg { width: 14px; height: 14px; }
.chevron { transition: transform var(--mh-duration) var(--mh-ease); }
.chevron[data-expanded] { transform: rotate(90deg); }
.label { flex: none; overflow: hidden; color: var(--mh-text); font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
.label:has(~ .summary) { max-width: 40%; }
.summary { flex: 1; min-width: 0; overflow: hidden; color: var(--mh-text-muted); font-family: var(--mh-font-mono); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.sweep {
  position: absolute; inset: 0; pointer-events: none;
  background: linear-gradient(90deg, transparent 0%, var(--mh-sweep) 50%, transparent 100%);
  background-size: 200% 100%; animation: sweep 1.8s linear infinite;
}
.panel { min-width: 0; margin: 4px 0 8px 22px; }
@keyframes sweep { from { background-position: 100% 0; } to { background-position: -100% 0; } }
@media (prefers-reduced-motion: reduce) {
  .sweep { display: none; }
  .chevron, button.header { transition: none; }
}
```

- [ ] **Step 7: 转绿 + 类型检查**

Run: `pnpm --filter @mharness/web exec vitest run DisclosureRow; pnpm --filter @mharness/web typecheck`
Expected: 7 passed；`tsc` 无输出、退出码 0。

- [ ] **Step 8: 提交**

```powershell
$paths = "apps/web/src/testing/dom.ts","apps/web/src/components/ui/StateDot.tsx","apps/web/src/components/ui/StateDot.module.css","apps/web/src/components/ui/use-prefers-reduced-motion.ts","apps/web/src/components/ui/DisclosureRow.tsx","apps/web/src/components/ui/DisclosureRow.module.css","apps/web/src/components/ui/DisclosureRow.test.tsx"
git add $paths; git commit -m "feat(web): add StateDot and compact DisclosureRow primitives (1.1)" -- $paths
```

---

### Task 3（1.2a）: IME 回车守卫与受控 `QueueDock`

**Files:** Create `apps/web/src/components/ui/use-ime-guard.ts`、`apps/web/src/features/conversation/QueueDock.tsx`、`QueueDock.module.css`、`QueueDock.test.tsx`。

- [ ] **Step 1: 写失败测试** — `apps/web/src/features/conversation/QueueDock.test.tsx`

```tsx
// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { QueueDock, type QueuedMessage } from "./QueueDock.tsx";
import { byLabel, click, dispatch, keyDown, mount, typeInto, type Mounted } from "../../testing/dom.ts";

let mounted: Mounted | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; vi.useRealTimers(); });
const one: QueuedMessage[] = [{ id: "a", text: "第一条" }];
const three: QueuedMessage[] = [{ id: "a", text: "第一条" }, { id: "b", text: "第二条" }, { id: "c", text: "第三条" }];
const handlers = () => ({ onEdit: vi.fn(), onRemove: vi.fn(), onSendNow: vi.fn() });
const rows = () => [...mounted!.container.querySelectorAll("li")];
const editor = () => mounted!.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑待发消息"]');

function startEditing(items = one) {
  const props = handlers();
  mounted = mount(<QueueDock items={items} {...props} />);
  click(byLabel(rows()[0], "编辑"));
  return props;
}

test("空队列不渲染任何节点", () => {
  mounted = mount(<QueueDock items={[]} {...handlers()} />);
  expect(mounted.container.innerHTML).toBe("");
});

test("单条直接展示预览与操作按钮，没有折叠头", () => {
  mounted = mount(<QueueDock items={one} {...handlers()} />);
  expect(mounted.container.querySelector("[aria-expanded]")).toBeNull();
  expect(rows()).toHaveLength(1);
  expect(rows()[0].textContent).toContain("第一条");
  for (const label of ["编辑", "移除", "立即发送"]) byLabel(rows()[0], label);
});

test("多条默认折叠显示计数，点击头部展开与收起", () => {
  mounted = mount(<QueueDock items={three} {...handlers()} />);
  const head = mounted.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  expect(head.textContent).toContain("3 条待发消息");
  expect(head.getAttribute("aria-expanded")).toBe("false");
  expect(rows()).toHaveLength(0);
  click(head);
  expect(head.getAttribute("aria-expanded")).toBe("true");
  expect(rows().map((row) => row.querySelector("p")?.textContent)).toEqual(["第一条", "第二条", "第三条"]);
  click(head);
  expect(rows()).toHaveLength(0);
});

test("移除与立即发送回报对应条目", () => {
  const props = handlers();
  mounted = mount(<QueueDock items={three} {...props} />);
  click(mounted.container.querySelector("button[aria-expanded]")!);
  click(byLabel(rows()[1], "移除"));
  click(byLabel(rows()[2], "立即发送"));
  expect(props.onRemove).toHaveBeenCalledWith("b");
  expect(props.onSendNow).toHaveBeenCalledWith("c");
});

test("行内编辑：聚焦原文，Enter 保存去首尾空白的新文本并退出", () => {
  const props = startEditing();
  const field = editor()!;
  expect(field.value).toBe("第一条");
  expect(document.activeElement).toBe(field);
  typeInto(field, "  改后的内容  ");
  expect(keyDown(field, { key: "Enter" }).defaultPrevented).toBe(true);
  expect(props.onEdit).toHaveBeenCalledExactlyOnceWith("a", "改后的内容");
  expect(editor()).toBeNull();
});

test("Escape 放弃修改；未修改或空白内容按 Enter 不回报编辑", () => {
  const props = startEditing();
  typeInto(editor()!, "不要");
  keyDown(editor()!, { key: "Escape" });
  expect(editor()).toBeNull();
  expect(rows()[0].textContent).toContain("第一条");
  click(byLabel(rows()[0], "编辑"));
  keyDown(editor()!, { key: "Enter" });
  expect(editor()).toBeNull();
  click(byLabel(rows()[0], "编辑"));
  typeInto(editor()!, "   ");
  expect(byLabel(rows()[0], "保存").disabled).toBe(true);
  keyDown(editor()!, { key: "Enter" });
  expect(editor()).not.toBeNull();
  expect(props.onEdit).not.toHaveBeenCalled();
});

test("Shift+Enter 保留换行，不保存", () => {
  const props = startEditing();
  expect(keyDown(editor()!, { key: "Enter", shiftKey: true }).defaultPrevented).toBe(false);
  expect(editor()).not.toBeNull();
  expect(props.onEdit).not.toHaveBeenCalled();
});

test("输入法组合、229、组合结束 10ms 内与长按重复的回车都不保存，且组合期 Escape 不退出编辑", () => {
  vi.useFakeTimers();
  const props = startEditing();
  const field = editor()!;
  typeInto(field, "中文");
  // 未触发 compositionstart 时单独验证 event.nativeEvent.isComposing 路径
  expect(keyDown(field, { key: "Enter", isComposing: true }).defaultPrevented).toBe(false);
  expect(keyDown(field, { key: "Escape", isComposing: true }).defaultPrevented).toBe(false);
  expect(editor()).not.toBeNull();
  dispatch(field, new CompositionEvent("compositionstart", { bubbles: true }));
  expect(keyDown(field, { key: "Enter" }).defaultPrevented).toBe(false);
  expect(keyDown(field, { key: "Escape" }).defaultPrevented).toBe(false);
  expect(editor()).not.toBeNull();
  dispatch(field, new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
  keyDown(field, { key: "Enter" });
  expect(keyDown(field, { key: "Enter", keyCode: 229 }).defaultPrevented).toBe(false);
  expect(keyDown(field, { key: "Escape", keyCode: 229 }).defaultPrevented).toBe(false);
  vi.advanceTimersByTime(10);
  keyDown(field, { key: "Enter", repeat: true });
  expect(props.onEdit).not.toHaveBeenCalled();
  expect(editor()).not.toBeNull();
  keyDown(field, { key: "Enter" });
  expect(props.onEdit).toHaveBeenCalledExactlyOnceWith("a", "中文");
});

test("保存与取消按钮等价于 Enter 与 Escape", () => {
  const props = startEditing();
  typeInto(editor()!, "按钮保存");
  click(byLabel(rows()[0], "保存"));
  expect(props.onEdit).toHaveBeenCalledWith("a", "按钮保存");
  click(byLabel(rows()[0], "编辑"));
  click(byLabel(rows()[0], "取消编辑"));
  expect(editor()).toBeNull();
});

test("正在编辑的条目被外部移除后退出编辑态", () => {
  const props = handlers();
  mounted = mount(<QueueDock items={three} {...props} />);
  click(mounted.container.querySelector("button[aria-expanded]")!);
  click(byLabel(rows()[1], "编辑"));
  expect(editor()).not.toBeNull();
  mounted.render(<QueueDock items={[three[0], three[2]]} {...props} />);
  expect(editor()).toBeNull();
  mounted.render(<QueueDock items={three} {...props} />);
  expect(editor()).toBeNull();
});

test("多条展开后缩减为单条或空队列，再回到多条时恢复默认折叠", () => {
  const props = handlers();
  mounted = mount(<QueueDock items={three} {...props} />);
  click(mounted.container.querySelector("button[aria-expanded]")!);
  expect(mounted.container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("true");
  mounted.render(<QueueDock items={one} {...props} />);
  mounted.render(<QueueDock items={three} {...props} />);
  expect(mounted.container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");
  expect(rows()).toHaveLength(0);
  click(mounted.container.querySelector("button[aria-expanded]")!);
  mounted.render(<QueueDock items={[]} {...props} />);
  mounted.render(<QueueDock items={three} {...props} />);
  expect(mounted.container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");
  expect(rows()).toHaveLength(0);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @mharness/web exec vitest run QueueDock`
Expected: FAIL，`Failed to resolve import "./QueueDock.tsx"`。

- [ ] **Step 3: `apps/web/src/components/ui/use-ime-guard.ts`**

```ts
import { useRef, type KeyboardEvent } from "react";

/** 输入法组合结束后仍视为「上屏回车」的保护窗口（毫秒）。 */
export const COMPOSITION_TAIL_MS = 10;

/** 跟踪输入法组合状态并判定一次回车能否作为提交或保存。
 * @returns 需绑定到输入元素的组合事件处理器，以及回车判定函数。
 */
export function useImeGuard() {
  const composing = useRef(false);
  const endedAt = useRef(Number.NEGATIVE_INFINITY);
  function isComposing(event: KeyboardEvent<HTMLElement>) {
    return composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
  }
  return {
    onCompositionStart() { composing.current = true; },
    onCompositionEnd() { composing.current = false; endedAt.current = Date.now(); },
    /** 输入法仍处于组合状态（含 keyCode === 229）时为 true。 */
    isComposing,
    /** 输入法仍持有该回车（组合中或 229）时为 true，调用方不应阻止其默认行为。 */
    isImeEnter(event: KeyboardEvent<HTMLElement>) {
      return event.key === "Enter" && isComposing(event);
    },
    /** 非 Shift、非组合、非 229、非长按重复且不在组合尾随窗口内的回车返回 true。 */
    isCommitEnter(event: KeyboardEvent<HTMLElement>) {
      if (event.key !== "Enter" || event.shiftKey || event.repeat) return false;
      if (isComposing(event)) return false;
      return Date.now() - endedAt.current >= COMPOSITION_TAIL_MS;
    },
  };
}
```

- [ ] **Step 4: `apps/web/src/features/conversation/QueueDock.tsx`**

```tsx
import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { useImeGuard } from "../../components/ui/use-ime-guard.ts";
import styles from "./QueueDock.module.css";

/** 一条待发消息；数据由调用方（后续后端权威 Inbox）持有。 */
export type QueuedMessage = { id: string; text: string };

export type QueueDockProps = {
  items: readonly QueuedMessage[];
  /** 行内编辑保存；text 已去除首尾空白且非空、与原文不同。 */
  onEdit: (id: string, text: string) => void;
  onRemove: (id: string) => void;
  onSendNow: (id: string) => void;
};

/** 渲染受控待发消息队列：空队列不渲染，单条直出，多条默认折叠显示计数。
 * 组件只回报编辑、移除与立即发送意图，不修改队列数据。
 * @returns 队列停靠区域，或空队列时为 null。
 */
export function QueueDock({ items, onEdit, onRemove, onSendNow }: QueueDockProps) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const listId = useId();
  useEffect(() => {
    if (editing !== null && !items.some((item) => item.id === editing)) setEditing(null);
    if (items.length <= 1 && expanded) setExpanded(false);
  }, [items, editing, expanded]);
  if (items.length === 0) return null;
  const multiple = items.length > 1;
  const open = !multiple || expanded;
  return (
    <section className={"queue-dock " + styles.dock} aria-label="待发消息">
      {multiple && (
        <button type="button" className={styles.head} aria-expanded={expanded} aria-controls={listId} onClick={() => { setExpanded(!expanded); setEditing(null); }}>
          <Icon d="M6 4l4 4-4 4" />
          <span>{items.length} 条待发消息</span>
        </button>
      )}
      <ul id={listId} className={styles.list} hidden={!open}>
        {open && items.map((item) => (
          <QueueRow key={item.id} item={item} editing={editing === item.id} onStartEdit={() => setEditing(item.id)} onStopEdit={() => setEditing(null)} onEdit={onEdit} onRemove={onRemove} onSendNow={onSendNow} />
        ))}
      </ul>
    </section>
  );
}

type QueueRowProps = Pick<QueueDockProps, "onEdit" | "onRemove" | "onSendNow"> & {
  item: QueuedMessage;
  editing: boolean;
  onStartEdit(): void;
  onStopEdit(): void;
};

function QueueRow({ item, editing, onStartEdit, onStopEdit, onEdit, onRemove, onSendNow }: QueueRowProps) {
  const [draft, setDraft] = useState(item.text);
  const ime = useImeGuard();
  function startEdit() { setDraft(item.text); onStartEdit(); }
  function save() {
    const next = draft.trim();
    if (!next) return;
    if (next !== item.text) onEdit(item.id, next);
    onStopEdit();
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape") {
      if (ime.isComposing(event)) return;
      event.preventDefault();
      onStopEdit();
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || ime.isImeEnter(event)) return;
    // 非组合回车不插入换行；只有通过守卫的那一次才保存。
    event.preventDefault();
    if (ime.isCommitEnter(event)) save();
  }
  return (
    <li className={styles.item}>
      {editing ? (
        <textarea
          className={styles.editor}
          aria-label="编辑待发消息"
          rows={1}
          autoFocus
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
        />
      ) : (
        <p className={styles.preview} title={item.text}>{item.text}</p>
      )}
      <div className={styles.actions}>
        {editing ? (
          <>
            <Action label="保存" disabled={!draft.trim()} onClick={save}><Icon d="M3.5 8.5l3 3 6-7" /></Action>
            <Action label="取消编辑" onClick={onStopEdit}><Icon d="M4 4l8 8M12 4l-8 8" /></Action>
          </>
        ) : (
          <>
            <Action label="编辑" onClick={startEdit}><Icon d="M10.5 3.5l2 2L6 12H4v-2z" /></Action>
            <Action label="移除" tone="danger" onClick={() => onRemove(item.id)}><Icon d="M4 4l8 8M12 4l-8 8" /></Action>
            <Action label="立即发送" onClick={() => onSendNow(item.id)}><Icon d="M8 13V3M4 7l4-4 4 4" /></Action>
          </>
        )}
      </div>
    </li>
  );
}

function Action({ label, tone, disabled, onClick, children }: { label: string; tone?: "danger"; disabled?: boolean; onClick(): void; children: ReactNode }) {
  return <button type="button" className={styles.action} data-tone={tone} aria-label={label} title={label} disabled={disabled} onClick={onClick}>{children}</button>;
}

function Icon({ d }: { d: string }) {
  return <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d={d} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}
```

`apps/web/src/features/conversation/QueueDock.module.css`

```css
.dock { width: min(760px, calc(100% - 64px)); margin: 0 auto 8px; padding: 4px; border-radius: var(--mh-radius-group); background: var(--mh-surface); box-shadow: 0 0 0 0.5px var(--mh-stroke); }
.head { display: flex; align-items: center; gap: 6px; width: 100%; height: 28px; padding: 0 8px; border: 0; border-radius: var(--mh-radius-compact); background: transparent; color: var(--mh-text-secondary); font-size: 13px; cursor: pointer; }
.head svg { width: 14px; height: 14px; transition: transform var(--mh-duration) var(--mh-ease); }
.head[aria-expanded="true"] svg { transform: rotate(90deg); }
.list { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
.list[hidden] { display: none; }
.item { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 2px 4px 2px 10px; border-radius: var(--mh-radius-compact); }
.preview { flex: 1; min-width: 0; margin: 0; overflow: hidden; color: var(--mh-text); font-size: 13px; line-height: 20px; text-overflow: ellipsis; white-space: nowrap; }
.editor { flex: 1; min-width: 0; min-height: 28px; max-height: 120px; padding: 4px 8px; border: 0; border-radius: var(--mh-radius-detail); outline: 1px solid var(--mh-focus); background: var(--mh-surface-muted); color: var(--mh-text); font: inherit; font-size: 13px; line-height: 20px; resize: none; }
.actions { display: flex; flex: none; gap: 2px; }
.action { display: inline-grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--mh-radius-compact); background: transparent; color: var(--mh-text-muted); cursor: pointer; }
.action:disabled { opacity: 0.4; cursor: not-allowed; }
.action svg { width: 14px; height: 14px; }
@media (hover: hover) {
  .head:hover, .action:hover:not(:disabled) { background: var(--mh-hover); color: var(--mh-text); }
  .action[data-tone="danger"]:hover:not(:disabled) { color: var(--mh-danger-hover); }
}
.head:active, .action:active:not(:disabled) { background: var(--mh-active); }
.head:focus-visible, .action:focus-visible { outline: 2px solid var(--mh-focus); outline-offset: 1px; }
@media (max-width: 700px) { .dock { width: calc(100% - 32px); } .action { width: 32px; height: 32px; } }
@media (prefers-reduced-motion: reduce) { .head svg { transition: none; } }
```

- [ ] **Step 5: 转绿 + 类型检查**

Run: `pnpm --filter @mharness/web exec vitest run QueueDock; pnpm --filter @mharness/web typecheck`
Expected: 11 passed；`tsc` 退出码 0。若「输入法组合」用例因 jsdom 未把 `isComposing` 初始化到事件上而失败，改为在 `keyDown` 辅助中用 `Object.defineProperty(event, "isComposing", { value: true })` 写入，与 `keyCode` 同法处理，不改生产代码。

- [ ] **Step 6: 提交**

```powershell
$paths = "apps/web/src/components/ui/use-ime-guard.ts","apps/web/src/features/conversation/QueueDock.tsx","apps/web/src/features/conversation/QueueDock.module.css","apps/web/src/features/conversation/QueueDock.test.tsx"
git add $paths; git commit -m "feat(web): add controlled QueueDock with IME-safe inline editing (1.2)" -- $paths
```

---

### Task 4（1.2b）: 夹具 `?scenario=queue`

**Files:** Create `apps/web/src/fixtures/QueueScenario.tsx`、`QueueScenario.module.css`、`apps/web/src/fixture-queue.test.jsx`；Modify `apps/web/src/fixture.tsx`（导入与最后一行渲染）。

- [ ] **Step 1: 写失败测试** — `apps/web/src/fixture-queue.test.jsx`

```jsx
// @vitest-environment jsdom
import { act } from "react";
import { expect, test, vi } from "vitest";

const created = vi.hoisted(() => ({ root: undefined }));
vi.mock("react-dom/client", async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, createRoot(...args) { created.root = original.createRoot(...args); return created.root; } };
});

test("队列场景在显式深色主题下可切换空、单条、多条并回报操作", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const descriptors = ["localStorage", "EventSource", "fetch"].map((name) => [name, Object.getOwnPropertyDescriptor(window, name)]);
  window.history.replaceState(null, "", "/fixture.html?scenario=queue&theme=dark");
  const container = document.createElement("div"); container.id = "root"; document.body.append(container);
  const click = async (element) => { await act(async () => element.click()); };
  const button = (text) => [...container.querySelectorAll("button")].find((item) => item.textContent.includes(text));
  const dock = () => container.querySelector('section[aria-label="待发消息"]');
  try {
    await act(async () => { await import("./fixture.tsx"); });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.getAttribute("style")).toBeNull();
    expect(container.querySelector("nav")).toBeNull();
    expect(dock().querySelector("button[aria-expanded]").textContent).toContain("3 条待发消息");
    await click(dock().querySelector("button[aria-expanded]"));
    await click(dock().querySelectorAll("li")[0].querySelector('[aria-label="立即发送"]'));
    expect(dock().querySelector("button[aria-expanded]").textContent).toContain("2 条待发消息");
    expect(container.querySelector('[aria-label="回调记录"]').textContent).toContain("立即发送 q1");
    await click(button("单条"));
    expect(dock().querySelector("button[aria-expanded]")).toBeNull();
    expect(dock().querySelectorAll("li")).toHaveLength(1);
    await click(button("空队列"));
    expect(dock()).toBeNull();
    await click(button("多条"));
    expect(dock().querySelector("button[aria-expanded]").textContent).toContain("3 条待发消息");
    expect(dock().querySelector("button[aria-expanded]").getAttribute("aria-expanded")).toBe("false");
  } finally {
    if (created.root) await act(async () => created.root.unmount());
    container.remove();
    for (const [name, descriptor] of descriptors) { if (descriptor) Object.defineProperty(window, name, descriptor); else delete window[name]; }
    delete document.documentElement.dataset.theme;
    window.history.replaceState(null, "", "/");
  }
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @mharness/web exec vitest run fixture-queue`
Expected: FAIL，`dock()` 为 null（夹具仍渲染 `App`，`container.querySelector("nav")` 非空）。

- [ ] **Step 3: `apps/web/src/fixtures/QueueScenario.tsx`**

```tsx
import { useState } from "react";
import { Button } from "../components/ui/Button.tsx";
import { QueueDock, type QueuedMessage } from "../features/conversation/QueueDock.tsx";
import styles from "./QueueScenario.module.css";

const samples: QueuedMessage[] = [
  { id: "q1", text: "先把上一步的测试结果整理成表格" },
  { id: "q2", text: "然后检查待发队列在窄屏下的省略与按钮可达性，这是一条故意写得很长的待发消息，用来验证单行预览不会撑破布局" },
  { id: "q3", text: "最后给出下一步建议" },
];

/** 夹具中的待发队列演示：本地状态模拟调用方，预设空/单条/多条并记录回调。 */
export function QueueScenario() {
  const [items, setItems] = useState<QueuedMessage[]>(samples);
  const [log, setLog] = useState<string[]>([]);
  const record = (line: string) => setLog((current) => [line, ...current].slice(0, 8));
  return (
    <main className={styles.page}>
      <h1>待发队列预览</h1>
      <div role="group" aria-label="队列条数" className={styles.presets}>
        <Button onClick={() => setItems([])}>空队列</Button>
        <Button onClick={() => setItems(samples.slice(0, 1))}>单条</Button>
        <Button onClick={() => setItems(samples)}>多条</Button>
      </div>
      <QueueDock
        items={items}
        onEdit={(id, text) => { setItems((current) => current.map((item) => (item.id === id ? { ...item, text } : item))); record(`编辑 ${id}：${text}`); }}
        onRemove={(id) => { setItems((current) => current.filter((item) => item.id !== id)); record(`移除 ${id}`); }}
        onSendNow={(id) => { setItems((current) => current.filter((item) => item.id !== id)); record(`立即发送 ${id}`); }}
      />
      <ol aria-label="回调记录" className={styles.log}>
        {log.map((line, index) => <li key={`${index}:${line}`}>{line}</li>)}
      </ol>
    </main>
  );
}
```

`apps/web/src/fixtures/QueueScenario.module.css`

```css
.page { display: flex; flex-direction: column; gap: 16px; max-width: 800px; min-height: 100dvh; margin: 0 auto; padding: 32px 16px; }
.page h1 { margin: 0; font-size: 17px; line-height: 28px; font-weight: 600; }
.presets { display: flex; flex-wrap: wrap; gap: 8px; }
.presets button { box-shadow: 0 0 0 0.5px var(--mh-stroke); }
.log { margin: 0; padding-left: 20px; color: var(--mh-text-secondary); font-size: 13px; }
```

- [ ] **Step 4: 修改 `apps/web/src/fixture.tsx`**

在 `import { App } from "./App.tsx";` 下一行加入：

```tsx
import { QueueScenario } from "./fixtures/QueueScenario.tsx";
```

把最后一行替换为：

```tsx
// ?scenario=queue 单独展示受控待发队列；其余场景渲染完整工作区。
if (root) createRoot(root).render(scenario === "queue" ? <QueueScenario /> : <App />);
```

- [ ] **Step 5: 转绿**

Run: `pnpm --filter @mharness/web exec vitest run fixture-queue dev-fixture; pnpm --filter @mharness/web typecheck`
Expected: 2 files passed；`tsc` 退出码 0。

- [ ] **Step 6: 提交**

```powershell
$paths = "apps/web/src/fixtures/QueueScenario.tsx","apps/web/src/fixtures/QueueScenario.module.css","apps/web/src/fixture-queue.test.jsx","apps/web/src/fixture.tsx"
git add $paths; git commit -m "feat(web): add queue preview scenario to fixture (1.2)" -- $paths
```

---

### Task 5: 批次验收

- [ ] **Step 1: 全量测试，确认实际收集三类测试**

Run: `pnpm --filter @mharness/web test 2>&1 | Tee-Object -Variable out | Select-Object -Last 40; $out | Select-String "theme.test.tsx|DisclosureRow.test.tsx|QueueDock.test.tsx|fixture-queue.test.jsx|^# (pass|fail)"`
Expected: `node --test` 段 `# fail 0`；Vitest 列出 `src/theme.test.tsx`、`src/components/ui/DisclosureRow.test.tsx`、`src/features/conversation/QueueDock.test.tsx`、`src/fixture-queue.test.jsx`，`Test Files 14 passed (14)`、`Tests 186 passed (186)`（基线 164 + 3 + 7 + 11 + 1）。

- [ ] **Step 2: 类型检查与构建**

Run: `pnpm --filter @mharness/web typecheck; pnpm --filter @mharness/web build`
Expected: 两者退出码 0。

- [ ] **Step 3: 浏览器目录验收脚本环境确认（行为未改动，应保持通过）**

Run: `node apps/web/scripts/session-directory-browser-acceptance.mjs "D:\Cdocument\desktop\QZH\usehook-exporter\node_modules\playwright-core"`
Expected: 退出码 0。若因环境失败（非本批改动导致），记录错误并在汇报中说明，不修改脚本（脚本更新属于 `3.1` / `5.3`）。

- [ ] **Step 4: 夹具人工验收**（`pnpm --filter @mharness/web dev`，打开 `https://<localConfig.web 主机:端口>/fixture.html`）

逐项检查：`?scenario=queue&theme=light` 与 `?scenario=queue&theme=dark` 配色正确；空/单条/多条切换；多条折叠头展开收起；行内编辑 `Enter` 保存、`Escape` 取消、中文输入法选词回车不保存；移除与立即发送写入回调记录；`?theme=dark`（无 scenario）主工作区仍正常深色。

- [ ] **Step 5: 勾选 `tasks.md` 的 `1.1`、`1.2` 并提交**

```powershell
git commit -m "docs(openspec): mark frontend-ux tasks 1.1 and 1.2 complete" -- openspec/changes/frontend-ux-visual-refinement/tasks.md
```

## Self-Review

- **规格覆盖**：`1.1` 测试脚本（Task 1 Step 3/Task 5 Step 1）、状态语义色 + 系统偏好 + `data-theme` 替换夹具色表（Task 1）、`StateDot` 四态与辅助技术文本、`DisclosureRow` 悬停箭头、`Enter`/`Space`、`prefers-reduced-motion`（Task 2）。`1.2` 空不渲染、单条直出、多条计数折叠、`Enter` 保存 / `Escape` 取消 / IME 保护、移除与立即发送（Task 3）、夹具队列场景（Task 4）。规格「受控待发队列视图组件」两个场景分别对应 QueueDock 第 2–3 与 5–6、4 条测试。
- **不在本批**：`DisclosureRow` 接入 `ToolCard`/推理/命令卡（`4.1`）、`useImeGuard` 接入 Composer（`2.2`）、浏览器脚本更新（`3.1`/`5.3`）。
- **类型一致**：`StateKind`、`DisclosureRow` 的 `label` / `summary` / `state` / `expanded` / `onExpandedChange`、`QueuedMessage`、`QueueDockProps`、`useImeGuard().isImeEnter / isCommitEnter` 在实现与测试中同名。
