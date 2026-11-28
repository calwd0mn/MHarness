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
