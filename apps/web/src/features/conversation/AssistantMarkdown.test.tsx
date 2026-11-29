// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AssistantMarkdown } from "./AssistantMarkdown.tsx";
import { splitMarkdownBlocks } from "./markdown-blocks.ts";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("splitMarkdownBlocks", () => {
  test("围栏代码块内的空行不切分，围栏外空行冻结前序顶层块", () => {
    const md = "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n| 列1 | 列2 |\n| --- | --- |\n| 1 | 2 |\n\n活跃段落";
    const result = splitMarkdownBlocks(md);
    expect(result.closed).toEqual([
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
      "| 列1 | 列2 |\n| --- | --- |\n| 1 | 2 |",
    ]);
    expect(result.active).toBe("活跃段落");
  });

  test("单个末尾换行不提前冻结，避免表格或段落首行在 closed/active 间抖动", () => {
    expect(splitMarkdownBlocks("| A | B |\n")).toEqual({ closed: [], active: "| A | B |\n" });
    expect(splitMarkdownBlocks("第一行\n")).toEqual({ closed: [], active: "第一行\n" });
  });

  test("~~~ 围栏与嵌套较短反引号不提前闭合", () => {
    const md = "````md\n```js\nconst a = 1;\n```\n````\n\n~~~txt\n行1\n\n行2\n~~~\n\n末尾";
    const result = splitMarkdownBlocks(md);
    expect(result.closed).toEqual([
      "````md\n```js\nconst a = 1;\n```\n````",
      "~~~txt\n行1\n\n行2\n~~~",
    ]);
    expect(result.active).toBe("末尾");
  });

  test("未闭合围栏保留在活跃块中不提前冻结", () => {
    const md = "第一段\n\n```js\nconst x = 1;\n\n未闭合";
    const result = splitMarkdownBlocks(md);
    expect(result.closed).toEqual(["第一段"]);
    expect(result.active).toBe("```js\nconst x = 1;\n\n未闭合");
  });
});

describe("AssistantMarkdown", () => {
  test("渲染 GFM 表格、任务列表、删除线并严格过滤不安全 HTML 与链接", async () => {
    const md = [
      "| 名称 | 状态 |",
      "| --- | --- |",
      "| API | ~~旧版~~ |",
      "",
      "- [x] 已完成",
      "- [ ] 待办",
      "",
      '<script>alert(1)</script><img src=x onerror="alert(2)">',
      "",
      "[危险](javascript:alert(1)) [路径](/etc/passwd) [Win路径](C:\\\\foo\\\\bar) [外链](https://example.com) [邮件](mailto:a@b.com) [锚点](#sec)",
    ].join("\n");

    await act(async () => root.render(<AssistantMarkdown text={md} />));

    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(container.querySelector("del")?.textContent).toBe("旧版");
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.querySelector('a[href="/etc/passwd"]')).toBeNull();
    expect(container.querySelector('a[href^="C:"]')).toBeNull();
    expect(container.textContent).toContain("危险");
    expect(container.textContent).toContain("路径");
    expect(container.textContent).toContain("Win路径");
    expect(container.querySelector('a[href="https://example.com"]')).not.toBeNull();
    expect(container.querySelector('a[href="mailto:a@b.com"]')).not.toBeNull();
    expect(container.querySelector('a[href="#sec"]')).not.toBeNull();
  });

  test("代码块显示语言顶栏、支持复制成功与失败反馈，未闭合围栏可读", async () => {
    const writeText = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    await act(async () =>
      root.render(<AssistantMarkdown streaming text={"```ts\nconst n = 42;\n```\n\n```\n未闭合代码"} />),
    );

    const headers = [...container.querySelectorAll("[data-code-lang]")];
    expect(headers.map((node) => node.getAttribute("data-code-lang"))).toEqual(["ts", ""]);
    expect(container.textContent).toContain("ts");
    expect(container.textContent).toContain("未闭合代码");

    const buttons = [...container.querySelectorAll("button")].filter((btn) => btn.textContent === "复制");
    expect(buttons).toHaveLength(2);

    await act(async () => buttons[0].click());
    expect(writeText).toHaveBeenNthCalledWith(1, "const n = 42;\n");
    expect(container.textContent).toContain("已复制");

    await act(async () => buttons[1].click());
    expect(container.textContent).toContain("复制失败");
  });

  test("流式追加尾部段落时，前序已闭合代码块 DOM 节点与复制反馈保持不重挂载", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const prefix = "```js\nconsole.log(1);\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n";
    await act(async () => root.render(<AssistantMarkdown streaming text={`${prefix}尾部第一句`} />));

    const preBefore = container.querySelector("pre");
    const tableBefore = container.querySelector("table");
    expect(preBefore).not.toBeNull();
    expect(tableBefore).not.toBeNull();

    const copyBtn = [...container.querySelectorAll("button")].find((btn) => btn.textContent === "复制")!;
    await act(async () => copyBtn.click());
    expect(container.textContent).toContain("已复制");

    await act(async () => root.render(<AssistantMarkdown streaming text={`${prefix}尾部第一句，继续追加更多内容`} />));

    expect(container.querySelector("pre")).toBe(preBefore);
    expect(container.querySelector("table")).toBe(tableBefore);
    expect(container.textContent).toContain("已复制");
    expect(container.textContent).toContain("继续追加更多内容");

    await act(async () => root.render(<AssistantMarkdown streaming={false} text={`${prefix}尾部第一句，继续追加更多内容`} />));
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.textContent).toContain("继续追加更多内容");
  });

  test("引用块内围栏与缩进列表续段不被空行拆裂，且 mailto 链接不附带 target=_blank", async () => {
    const md = "> ```ts\n> const a = 1;\n>\n> const b = 2;\n> ```\n\n1. 步骤一：\n\n    缩进续段\n\n[邮件](mailto:a@b.com) [外链](https://example.com) [锚点](#top)";
    const split = splitMarkdownBlocks(md);
    expect(split.closed).toEqual([
      "> ```ts\n> const a = 1;\n>\n> const b = 2;\n> ```",
      "1. 步骤一：\n\n    缩进续段",
    ]);
    expect(split.active).toBe("[邮件](mailto:a@b.com) [外链](https://example.com) [锚点](#top)");

    await act(async () => root.render(<AssistantMarkdown streaming text={md} />));
    expect(container.querySelector('a[href="mailto:a@b.com"]')?.getAttribute("target")).toBeNull();
    expect(container.querySelector('a[href="#top"]')?.getAttribute("target")).toBeNull();
    expect(container.querySelector('a[href="https://example.com"]')?.getAttribute("target")).toBe("_blank");
    expect(container.querySelector('a[href="https://example.com"]')?.getAttribute("rel")).toBe("noreferrer noopener");
  });
});
