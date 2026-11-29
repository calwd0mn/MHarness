// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";

const created = vi.hoisted(() => ({ root: undefined }));
vi.mock("react-dom/client", async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    createRoot(...args) {
      created.root = original.createRoot(...args);
      return created.root;
    },
  };
});

async function mountFixture(query) {
  vi.resetModules();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const descriptors = ["localStorage", "EventSource", "fetch"].map((name) => [name, Object.getOwnPropertyDescriptor(window, name)]);
  window.history.replaceState(null, "", `/fixture.html${query}`);
  const container = document.createElement("div");
  container.id = "root";
  document.body.append(container);
  await act(async () => {
    await import("./fixture.tsx");
    await Promise.resolve();
  });
  return {
    container,
    async cleanup() {
      if (created.root) {
        await act(async () => created.root.unmount());
        created.root = undefined;
      }
      container.remove();
      for (const [name, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(window, name, descriptor);
        else delete window[name];
      }
      delete document.documentElement.dataset.theme;
      window.history.replaceState(null, "", "/");
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

test("fixture 默认场景覆盖 GFM 表格、命令卡、推理披露行与底部审批面板", async () => {
  const { container, cleanup } = await mountFixture("");
  try {
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelector("del")?.textContent).toBe("内嵌卡片");
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
    expect(container.querySelector(".command-card")?.textContent).toContain("/compact");
    expect(container.querySelector(".reasoning-row")).not.toBeNull();
    expect(container.querySelector('.approval-dock[aria-label="审批详情"]')).not.toBeNull();
  } finally {
    await cleanup();
  }
});

test("fixture multi-approval 场景展示 1 / 2 瀑布流并可逐张答复", async () => {
  const { container, cleanup } = await mountFixture("?scenario=multi-approval");
  try {
    const dock = () => container.querySelector('.approval-dock[aria-label="审批详情"]');
    expect(dock()?.textContent).toContain("1 / 2");
    expect(dock()?.textContent).toContain("示例工具");
    const allowBtn = [...dock().querySelectorAll("button")].find((btn) => btn.textContent === "单次允许");
    await act(async () => allowBtn.click());
    expect(dock()?.textContent).toContain("写入文件");
    expect(dock()?.textContent).not.toContain("1 / 2");
  } finally {
    await cleanup();
  }
});

test("fixture streaming 与 welcome 场景分别展示流式冻结尾标与惰性欢迎态", async () => {
  const streaming = await mountFixture("?scenario=streaming");
  try {
    expect(streaming.container.querySelector("table")).not.toBeNull();
    expect(streaming.container.querySelector("[data-code-lang='ts']")).not.toBeNull();
    expect(streaming.container.textContent).toContain("正在思考…");
    expect(streaming.container.querySelector('form.composer button[aria-label="取消任务"]')).not.toBeNull();
  } finally {
    await streaming.cleanup();
  }

  const welcome = await mountFixture("?scenario=welcome&theme=light");
  try {
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(welcome.container.querySelector('[aria-current="page"]')).toBeNull();
    expect(welcome.container.textContent).toContain("开始一个会话");
    expect(welcome.container.textContent).toContain("流式渲染性能压测");
    expect(welcome.container.textContent).toContain("排查审批面板瀑布流");
  } finally {
    await welcome.cleanup();
  }
});
