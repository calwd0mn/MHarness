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
