// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AttachmentUploadResponse, FileBlock, ImageBlock } from "@mharness/session/contracts";
import type { AttachmentUploadRequest, DraftAttachment } from "../../session/attachments.ts";
import { useConversation } from "../../session/use-conversation.ts";
import { Composer, MessageStream } from "./ConversationView.tsx";
import { QueueDock } from "./QueueDock.tsx";
import { ImageLightbox, type LightboxImage } from "./AttachmentViews.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockEventSourceInstance {
  url: string;
  onmessage: ((event: MessageEvent<string>) => void) | null;
  onerror: (() => void) | null;
  closed: boolean;
  close(): void;
  emit(data: unknown): void;
}

class FakeEventSource implements MockEventSourceInstance {
  static instances: FakeEventSource[] = [];
  url: string;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  close() {
    this.closed = true;
  }

  emit(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeImageReceipt(receiptId: string, name = "photo.png", hashChar = "a"): AttachmentUploadResponse {
  return {
    receiptId,
    kind: "image",
    attachment: {
      attachmentId: `sha256:${hashChar.repeat(64)}`,
      mediaType: "image/png",
      bytes: 1024,
      width: 120,
      height: 80,
      name,
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeFile(name: string, type: string, content = "abc"): File {
  return new File([content], name, { type });
}

describe("useConversation 附件上传、提交门禁、错误恢复与队列投影", () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalEventSource: typeof EventSource;
  let originalFetch: typeof fetch;
  let originalCreateObjectURL: typeof URL.createObjectURL;
  let originalRevokeObjectURL: typeof URL.revokeObjectURL;
  let objectUrlSeq = 0;
  let revokedUrls: string[] = [];

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    FakeEventSource.instances = [];
    originalEventSource = globalThis.EventSource;
    originalFetch = globalThis.fetch;
    originalCreateObjectURL = URL.createObjectURL;
    originalRevokeObjectURL = URL.revokeObjectURL;
    objectUrlSeq = 0;
    revokedUrls = [];
    localStorage.clear();

    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    URL.createObjectURL = vi.fn(() => `blob:mock-${++objectUrlSeq}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  function mountConversation(transport?: (req: AttachmentUploadRequest) => Promise<AttachmentUploadResponse>) {
    let latest!: ReturnType<typeof useConversation>;
    function Harness() {
      latest = useConversation(transport ? { attachmentTransport: transport } : undefined);
      return null;
    }
    act(() => {
      root.render(<Harness />);
    });
    return {
      get current() {
        return latest;
      },
    };
  }

  async function emitDirectorySnapshot() {
    const dirSource = FakeEventSource.instances.find((item) => item.url.includes("/session-directory/events"));
    expect(dirSource).toBeDefined();
    await act(async () => {
      dirSource!.emit({ type: "api-session/ready" });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function emitFollowSnapshot(sessionId: string, records: unknown[] = []) {
    const followSource = [...FakeEventSource.instances]
      .reverse()
      .find((item) => item.url.includes(`/sessions/${encodeURIComponent(sessionId)}/follow`));
    expect(followSource).toBeDefined();
    await act(async () => {
      followSource!.emit({
        type: "snapshot",
        sessionId,
        cursor: records.length - 1,
        inheritedEventCount: 0,
        records,
        assistantStream: { revision: 0 },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  test("addAttachments 在触发上传前拦截超限图片/文件与 SVG 并放行同批次合规文件，后续全合规批次仅清除旧预检提示", async () => {
    const uploadedNames: string[] = [];
    const harness = mountConversation((req) => {
      const url = new URL(req.url, "http://localhost");
      uploadedNames.push(url.searchParams.get("filename") ?? "");
      return Promise.resolve(makeImageReceipt(`rcpt_${uploadedNames.length}`, url.searchParams.get("filename") ?? "ok.png"));
    });

    const oversizedImg = makeFile("huge.png", "image/png", "x");
    Object.defineProperty(oversizedImg, "size", { value: 10 * 1024 * 1024 + 1 });
    const oversizedFile = makeFile("archive.zip", "application/zip", "x");
    Object.defineProperty(oversizedFile, "size", { value: 50 * 1024 * 1024 + 1 });
    const svg = makeFile("icon.svg", "image/svg+xml", "<svg></svg>");
    const validFirst = makeFile("ok1.png", "image/png", "png");

    // 同批次混合投放：不合规项拦截并提示原因，合规项正常上传
    await act(async () => {
      harness.current.addAttachments([oversizedImg, validFirst, oversizedFile, svg]);
    });
    expect(uploadedNames).toEqual(["ok1.png"]);
    expect(harness.current.attachments).toHaveLength(1);
    expect(harness.current.attachments[0]?.name).toBe("ok1.png");
    expect(harness.current.notice).toContain("huge.png");
    expect(harness.current.notice).toContain("archive.zip");
    expect(harness.current.notice).toContain("icon.svg");

    // 后续全合规批次正常上传并清除旧预检提示
    const validSecond = makeFile("ok2.png", "image/png", "png");
    await act(async () => {
      harness.current.addAttachments([validSecond]);
    });
    expect(uploadedNames).toEqual(["ok1.png", "ok2.png"]);
    expect(harness.current.attachments).toHaveLength(2);
    expect(harness.current.notice).toBe("");
  });

  test("欢迎态添加图片自动无 sessionId 上传、上传中拦截提交、就绪后纯附件建会话提交并立即缓存 [图片] 标题", async () => {
    const uploadDeferred = makeDeferred<AttachmentUploadResponse>();
    const uploadRequests: AttachmentUploadRequest[] = [];
    const fetchCalls: Array<{ url: string; method: string; body?: unknown }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      fetchCalls.push({ url, method, body: parsedBody });
      if (url.endsWith("/sessions") && method === "GET") {
        return jsonResponse({ revision: 1, sessions: [] });
      }
      if (url.endsWith("/sessions") && method === "POST") {
        return jsonResponse({ sessionId: "sess-new" }, 201);
      }
      if (url.endsWith("/sessions/sess-new/messages") && method === "POST") {
        return jsonResponse({ accepted: true }, 202);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const harness = mountConversation(async (req) => {
      uploadRequests.push(req);
      return await uploadDeferred.promise;
    });

    act(() => {
      harness.current.addAttachments([makeFile("pic.png", "image/png")]);
    });

    expect(uploadRequests).toHaveLength(1);
    const uploadUrl = new URL(uploadRequests[0]!.url, "http://localhost");
    expect(uploadUrl.pathname).toBe("/api/attachments");
    expect(uploadUrl.searchParams.has("sessionId")).toBe(false);
    expect(harness.current.attachmentBlockingReason).toMatch(/上传中/);

    // 上传中尝试提交应被门禁拦截
    await act(async () => {
      await harness.current.send();
    });
    expect(fetchCalls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(harness.current.notice).toMatch(/上传中/);

    // 上传完成后纯附件提交
    await act(async () => {
      uploadDeferred.resolve(makeImageReceipt("rcpt_welcome", "pic.png"));
      await Promise.resolve();
    });
    expect(harness.current.attachmentBlockingReason).toBeUndefined();

    await act(async () => {
      await harness.current.send();
    });

    const postSession = fetchCalls.find((c) => c.url.endsWith("/sessions") && c.method === "POST");
    const postMsg = fetchCalls.find((c) => c.url.endsWith("/sessions/sess-new/messages") && c.method === "POST");
    expect(postSession).toBeDefined();
    expect(postMsg).toBeDefined();
    expect((postMsg!.body as { content: unknown }).content).toEqual([
      { type: "attachment", receiptId: "rcpt_welcome" },
    ]);
    expect(harness.current.titles["sess-new"]?.title).toBe("[图片]");
    expect(harness.current.attachments).toHaveLength(0);
  });

  test("空闲 sendToSession 与运行中 enqueueToSession 收到 400 attachment/image-unsupported 时清除占位并完整恢复草稿", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/sessions") && method === "GET") {
        return jsonResponse({ revision: 1, sessions: [{ sessionId: "s1", createdAt: 1, updatedAt: 2, blank: false, running: false }] });
      }
      if (url.endsWith("/sessions/s1/messages") && method === "POST") {
        return jsonResponse({ code: "attachment/image-unsupported", message: "model does not support image" }, 400);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const harness = mountConversation(async () => makeImageReceipt("rcpt_img", "pic.png"));
    await emitDirectorySnapshot();
    act(() => {
      harness.current.setSelected("s1");
    });

    await act(async () => {
      harness.current.setText("帮我看图");
      harness.current.addAttachments([makeFile("pic.png", "image/png")]);
      await Promise.resolve();
    });

    // 空闲提交被 400 拒绝
    await act(async () => {
      await harness.current.send();
    });
    expect(harness.current.submission).toBeUndefined();
    expect(harness.current.text).toBe("帮我看图");
    expect(harness.current.attachments).toHaveLength(1);
    expect(harness.current.notice).toMatch(/不支持图片/);

    // 运行态入队被 400 拒绝
    await act(async () => {
      harness.current.queueMessage();
      await Promise.resolve();
    });
    expect(harness.current.queueItems).toHaveLength(0);
    expect(harness.current.text).toBe("帮我看图");
    expect(harness.current.attachments).toHaveLength(1);
    expect(harness.current.notice).toMatch(/不支持图片/);
  });

  test("欢迎态建会话后首条消息被 400 拒绝时，欢迎态文本与附件迁入新建会话草稿", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/sessions") && method === "GET") {
        return jsonResponse({ revision: 1, sessions: [] });
      }
      if (url.endsWith("/sessions") && method === "POST") {
        return jsonResponse({ sessionId: "sess-migrated" }, 201);
      }
      if (url.endsWith("/sessions/sess-migrated/messages") && method === "POST") {
        return jsonResponse({ error: { code: "attachment/image-unsupported", message: "no vision" } }, 400);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const harness = mountConversation(async () => makeImageReceipt("rcpt_m1", "pic.png"));

    await act(async () => {
      harness.current.setText("欢迎态文案");
      harness.current.addAttachments([makeFile("pic.png", "image/png")]);
      await Promise.resolve();
    });

    await act(async () => {
      await harness.current.send();
    });

    expect(harness.current.selected).toBe("sess-migrated");
    expect(harness.current.text).toBe("欢迎态文案");
    expect(harness.current.attachments).toHaveLength(1);
    expect(harness.current.attachments[0]?.receiptId).toBe("rcpt_m1");
    expect(harness.current.submission).toBeUndefined();
    expect(harness.current.notice).toMatch(/不支持图片/);
  });

  test("uncertain 重试沿用原 requestId 与完整 content（含 receiptId），且两条不同纯附件消息不碰撞 requestId", async () => {
    let msgAttempt = 0;
    const sentPayloads: Array<{ requestId: string; content: unknown }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/sessions") && method === "GET") {
        return jsonResponse({ revision: 1, sessions: [{ sessionId: "s1", createdAt: 1, updatedAt: 2, blank: false, running: false }] });
      }
      if (url.endsWith("/sessions/s1/messages") && method === "POST") {
        msgAttempt += 1;
        sentPayloads.push(JSON.parse(String(init?.body)) as { requestId: string; content: unknown });
        if (msgAttempt === 1 || msgAttempt === 3) {
          throw new Error("network lost");
        }
        return jsonResponse({ accepted: true }, 202);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    let uploadIdx = 0;
    const harness = mountConversation(async () => makeImageReceipt(`rcpt_${++uploadIdx}`, `p${uploadIdx}.png`));
    await emitDirectorySnapshot();
    act(() => {
      harness.current.setSelected("s1");
    });

    // 第一条纯附件发送网络中断 -> uncertain -> 重试沿用同一 requestId 与 receiptId
    await act(async () => {
      harness.current.addAttachments([makeFile("p1.png", "image/png")]);
      await Promise.resolve();
    });
    await act(async () => {
      await harness.current.send();
    });
    expect(harness.current.submission?.status).toBe("uncertain");
    const firstReqId = sentPayloads[0]!.requestId;

    await act(async () => {
      await harness.current.retrySubmission();
    });
    expect(sentPayloads[1]!.requestId).toBe(firstReqId);
    expect(sentPayloads[1]!.content).toEqual([{ type: "attachment", receiptId: "rcpt_1" }]);

    // 队列场景：发送第二条纯附件网络中断 -> uncertain -> 队列 onRetry 沿用 requestId；再发第三条纯附件不碰撞 requestId
    await act(async () => {
      harness.current.addAttachments([makeFile("p2.png", "image/png")]);
      await Promise.resolve();
    });
    await act(async () => {
      harness.current.queueMessage();
      await Promise.resolve();
    });
    expect(harness.current.queueItems[0]?.statusLabel).toBe("结果未知");
    expect(harness.current.queueItems[0]?.attachments?.[0]?.type).toBe("image");
    const queueReqId = sentPayloads[2]!.requestId;
    expect(queueReqId).not.toBe(firstReqId);

    await act(async () => {
      harness.current.queueItems[0]?.onRetry?.();
      await Promise.resolve();
    });
    expect(sentPayloads[3]!.requestId).toBe(queueReqId);
    expect(sentPayloads[3]!.content).toEqual([{ type: "attachment", receiptId: "rcpt_2" }]);
  });

  test("runInboxAction 收到 409 inbox/edit-unsupported 显示明确中文提示，纯附件队列项 canEdit 为 false 且本地占位携带 previewUrl", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/sessions") && method === "GET") {
        return jsonResponse({ revision: 1, sessions: [{ sessionId: "s1", createdAt: 1, updatedAt: 2, blank: false, running: true }] });
      }
      if (url.includes("/inbox/item-pure/actions") && method === "POST") {
        return jsonResponse({ error: { code: "inbox/edit-unsupported", message: "cannot edit pure attachment" } }, 409);
      }
      if (url.endsWith("/sessions/s1/messages") && method === "POST") {
        return jsonResponse({ accepted: true }, 202);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const harness = mountConversation(async () => makeImageReceipt("rcpt_preview", "local.png"));
    await emitDirectorySnapshot();
    await act(async () => {
      harness.current.setSelected("s1");
      await Promise.resolve();
    });

    const imgBlock = {
      type: "image",
      attachment: {
        attachmentId: `sha256:${"a".repeat(64)}`,
        mediaType: "image/png",
        bytes: 512,
        width: 50,
        height: 50,
        name: "a.png",
      },
    };
    await emitFollowSnapshot("s1", [
      {
        type: "event",
        event: {
          seq: 0,
          time: 1,
          type: "agent/inbox/spliced",
          data: {
            kind: "enqueue",
            item: { id: "item-pure", requestId: "req-pure", content: [imgBlock] },
          },
        },
      },
    ]);

    expect(harness.current.queueItems).toHaveLength(1);
    expect(harness.current.queueItems[0]?.canEdit).toBe(false);

    // 触发 409 inbox/edit-unsupported
    await act(async () => {
      harness.current.editInboxItem("item-pure", "尝试编辑");
      await Promise.resolve();
    });
    expect(harness.current.notice).toMatch(/纯附件.*不支持.*编辑/);

    // 本地暂态入队占位应携带 previewUrl
    await act(async () => {
      harness.current.addAttachments([makeFile("local.png", "image/png")]);
      await Promise.resolve();
    });
    await act(async () => {
      harness.current.queueMessage();
      await Promise.resolve();
    });
    const pendingItem = harness.current.queueItems.find((item) => item.id.startsWith("pending:"));
    expect(pendingItem).toBeDefined();
    expect(pendingItem?.attachments?.[0]?.type).toBe("image");
    expect((pendingItem?.attachments?.[0] as { previewUrl?: string })?.previewUrl).toMatch(/^blob:mock-/);
  });

  test("M2: HTTP 202 先于 SSE user/message 到达时，SSE 权威确认后正确调用 URL.revokeObjectURL 释放 previewUrl", async () => {
    let sentRequestId = "";
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/sessions") && method === "GET") {
        return jsonResponse({ revision: 1, sessions: [{ sessionId: "s1", createdAt: 1, updatedAt: 2, blank: false, running: false }] });
      }
      if (url.endsWith("/sessions/s1/messages") && method === "POST") {
        sentRequestId = (JSON.parse(String(init?.body)) as { requestId: string }).requestId;
        return jsonResponse({ accepted: true }, 202);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const harness = mountConversation(async () => makeImageReceipt("rcpt_m2", "m2.png"));
    await emitDirectorySnapshot();
    await act(async () => {
      harness.current.setSelected("s1");
      await Promise.resolve();
    });
    await emitFollowSnapshot("s1", []);

    await act(async () => {
      harness.current.addAttachments([makeFile("m2.png", "image/png")]);
      await Promise.resolve();
    });
    const createdUrl = harness.current.attachments[0]?.previewUrl;
    expect(createdUrl).toMatch(/^blob:mock-/);

    // HTTP 202 先到达，此时 previewUrl 仍供本地占位展示，尚未释放
    await act(async () => {
      await harness.current.send();
    });
    expect(harness.current.submission?.status).toBe("accepted");
    expect(revokedUrls).not.toContain(createdUrl);

    // SSE 权威 user/message 实时事件到达后应释放 previewUrl 一次
    const followSource = [...FakeEventSource.instances]
      .reverse()
      .find((item) => item.url.includes("/sessions/s1/follow"));
    expect(followSource).toBeDefined();
    await act(async () => {
      followSource!.emit({
        type: "event",
        event: {
          seq: 0,
          time: 1,
          type: "user/message",
          surfaceOp: "append",
          data: {
            id: "u-m2",
            role: "user",
            source: { kind: "user" },
            turn: 1,
            requestId: sentRequestId,
            content: [
              {
                type: "image",
                attachment: makeImageReceipt("rcpt_m2", "m2.png").attachment,
              },
            ],
          },
        },
      });
      await Promise.resolve();
    });

    expect(revokedUrls.filter((u) => u === createdUrl)).toHaveLength(1);
  });

  test("M3: 409 busy 恢复草稿后移除草稿附件不提前释放仍被 busy 占位引用的 previewUrl，新提交覆盖旧 busy 后再释放", async () => {
    let callCount = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/sessions") && method === "GET") {
        return jsonResponse({ revision: 1, sessions: [{ sessionId: "s1", createdAt: 1, updatedAt: 2, blank: false, running: false }] });
      }
      if (url.endsWith("/sessions/s1/messages") && method === "POST") {
        callCount += 1;
        if (callCount === 1) {
          return jsonResponse({ code: "agent_busy" }, 409);
        }
        return jsonResponse({ accepted: true }, 202);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const harness = mountConversation(async () => makeImageReceipt("rcpt_m3", "m3.png"));
    await emitDirectorySnapshot();
    await act(async () => {
      harness.current.setSelected("s1");
      await Promise.resolve();
    });

    await act(async () => {
      harness.current.addAttachments([makeFile("m3.png", "image/png")]);
      await Promise.resolve();
    });
    const draftId = harness.current.attachments[0]!.id;
    const createdUrl = harness.current.attachments[0]!.previewUrl!;

    // 首次提交收到 409 busy，恢复草稿且 busy 占位持有同一 previewUrl
    await act(async () => {
      await harness.current.send();
    });
    expect(harness.current.submission?.status).toBe("busy");
    expect(harness.current.attachments).toHaveLength(1);

    // 移除草稿附件时，因 busy 占位仍在展示该 previewUrl，不得提前 revoke
    act(() => {
      harness.current.removeAttachment(draftId);
    });
    expect(revokedUrls).not.toContain(createdUrl);

    // 新消息覆盖旧 busy 提交后，旧 previewUrl 应被安全释放
    await act(async () => {
      harness.current.setText("新消息覆盖");
      await harness.current.send();
    });
    expect(revokedUrls.filter((u) => u === createdUrl)).toHaveLength(1);
  });

  test("m3 & m5: uncertain 重试遇 400 在草稿为空时恢复正文；image/* 被服务端降级为 file 时立即释放 previewUrl", async () => {
    let msgAttempt = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/sessions") && method === "GET") {
        return jsonResponse({ revision: 1, sessions: [{ sessionId: "s1", createdAt: 1, updatedAt: 2, blank: false, running: false }] });
      }
      if (url.endsWith("/sessions/s1/messages") && method === "POST") {
        msgAttempt += 1;
        if (msgAttempt === 1) throw new Error("network down");
        return jsonResponse({ error: { code: "attachment/receipt-invalid", message: "expired" } }, 400);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const harness = mountConversation(async () => ({
      receiptId: "rcpt_downgraded",
      kind: "file",
      attachment: {
        attachmentId: `sha256:${"c".repeat(64)}`,
        name: "fake.png",
        bytes: 16,
        mediaType: "application/octet-stream",
      },
    }));
    await emitDirectorySnapshot();
    await act(async () => {
      harness.current.setSelected("s1");
      await Promise.resolve();
    });

    // m5: 浏览器按 image/png 创建 previewUrl，但服务端返回 kind: "file" 时应清除并立即释放 previewUrl
    await act(async () => {
      harness.current.setText("重要正文不要丢");
      harness.current.addAttachments([makeFile("fake.png", "image/png")]);
      await Promise.resolve();
    });
    expect(harness.current.attachments[0]?.isImage).toBe(false);
    expect(harness.current.attachments[0]?.previewUrl).toBeUndefined();
    expect(revokedUrls).toContain("blob:mock-1");

    // m3: 发送网络中断进入 uncertain，重试收到 400 且当前草稿为空时恢复原正文
    await act(async () => {
      await harness.current.send();
    });
    expect(harness.current.submission?.status).toBe("uncertain");
    expect(harness.current.text).toBe("");

    await act(async () => {
      await harness.current.retrySubmission();
    });
    expect(harness.current.text).toBe("重要正文不要丢");
    expect(harness.current.notice).toMatch(/凭证/);
  });
});

describe("附件 UI 交互：Composer、MessageStream、QueueDock 与 ImageLightbox", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  const sampleImgBlock: ImageBlock = {
    type: "image",
    attachment: {
      attachmentId: `sha256:${"a".repeat(64)}`,
      mediaType: "image/png",
      bytes: 1536,
      width: 200,
      height: 100,
      name: "chart.png",
    },
  };

  const sampleFileBlock: FileBlock = {
    type: "file",
    attachment: {
      attachmentId: `sha256:${"b".repeat(64)}`,
      name: "report.csv",
      bytes: 2048,
      mediaType: "text/csv",
    },
  };

  test("Composer 支持按钮选文件、剪贴板粘贴（纯文件/纯文本/混合）与拖拽投放", () => {
    const addAttachments = vi.fn();
    act(() => {
      root.render(
        <Composer
          text=""
          setText={vi.fn()}
          selected="s1"
          submission={undefined}
          send={vi.fn(async () => {})}
          cancel={vi.fn(async () => {})}
          creating={false}
          isTurnRunning={false}
          attachments={[]}
          addAttachments={addAttachments}
          removeAttachment={vi.fn()}
          retryAttachment={vi.fn()}
        />,
      );
    });

    // 1. 选文件按钮与隐藏 file input
    const attachBtn = container.querySelector<HTMLButtonElement>('button[aria-label="添加附件"]');
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(attachBtn).not.toBeNull();
    expect(fileInput).not.toBeNull();
    expect(fileInput?.multiple).toBe(true);

    const pickedFile = makeFile("picked.png", "image/png");
    Object.defineProperty(fileInput!, "files", { value: [pickedFile], configurable: true });
    act(() => {
      fileInput!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(addAttachments).toHaveBeenCalledTimes(1);
    expect(Array.from(addAttachments.mock.calls[0]![0] as Iterable<File>)).toEqual([pickedFile]);

    // 2. 粘贴纯文件：触发 addAttachments 且 preventDefault
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    const pastedFile = makeFile("clip.png", "image/png");
    const pureFilePaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pureFilePaste, "clipboardData", {
      value: {
        items: [{ kind: "file", getAsFile: () => pastedFile }],
        files: [pastedFile],
        getData: () => "",
      },
    });
    act(() => {
      textarea.dispatchEvent(pureFilePaste);
    });
    expect(pureFilePaste.defaultPrevented).toBe(true);
    expect(addAttachments).toHaveBeenCalledTimes(2);

    // 3. 粘贴纯文本：不阻止默认粘贴，不调用 addAttachments
    const pureTextPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pureTextPaste, "clipboardData", {
      value: {
        items: [{ kind: "string", getAsFile: () => null }],
        files: [],
        getData: () => "纯文本内容",
      },
    });
    act(() => {
      textarea.dispatchEvent(pureTextPaste);
    });
    expect(pureTextPaste.defaultPrevented).toBe(false);
    expect(addAttachments).toHaveBeenCalledTimes(2);

    // 4. 混合粘贴：添加文件且不阻止文本默认粘贴
    const mixedPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(mixedPaste, "clipboardData", {
      value: {
        items: [
          { kind: "string", getAsFile: () => null },
          { kind: "file", getAsFile: () => pastedFile },
        ],
        files: [pastedFile],
        getData: () => "附带说明",
      },
    });
    act(() => {
      textarea.dispatchEvent(mixedPaste);
    });
    expect(mixedPaste.defaultPrevented).toBe(false);
    expect(addAttachments).toHaveBeenCalledTimes(3);

    // 5. 拖拽高亮与投放
    const form = container.querySelector<HTMLFormElement>("form")!;
    const dragOver = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(dragOver, "dataTransfer", { value: { types: ["Files"] } });
    act(() => {
      form.dispatchEvent(dragOver);
    });
    expect(dragOver.defaultPrevented).toBe(true);
    expect(form.dataset.dragging).toBe("true");

    const droppedFile = makeFile("drop.csv", "text/csv");
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", { value: { files: [droppedFile] } });
    act(() => {
      form.dispatchEvent(dropEvent);
    });
    expect(dropEvent.defaultPrevented).toBe(true);
    expect(form.dataset.dragging).not.toBe("true");
    expect(addAttachments).toHaveBeenCalledTimes(4);
  });

  test("Composer 草稿栏展示进度/重试/移除与阻断提示，运行态有未就绪附件不误切取消任务，全部就绪允许纯附件提交", () => {
    const send = vi.fn(async () => {});
    const removeAttachment = vi.fn();
    const retryAttachment = vi.fn();
    const onAttachmentBlocked = vi.fn();
    const onPreviewImage = vi.fn();

    const uploadingDraft: DraftAttachment = {
      id: "d1",
      file: makeFile("shot.png", "image/png"),
      name: "shot.png",
      size: 1024,
      mediaType: "image/png",
      isImage: true,
      previewUrl: "blob:draft-1",
      status: "uploading",
      progress: 45,
    };
    const errorDraft: DraftAttachment = {
      id: "d2",
      file: makeFile("bad.csv", "text/csv"),
      name: "bad.csv",
      size: 2048,
      mediaType: "text/csv",
      isImage: false,
      status: "error",
      progress: 0,
      error: "附件大小超过允许上限",
    };

    const queuedDraft: DraftAttachment = {
      id: "d3",
      file: makeFile("wait.png", "image/png"),
      name: "wait.png",
      size: 512,
      mediaType: "image/png",
      isImage: true,
      previewUrl: "blob:draft-3",
      status: "queued",
      progress: 0,
    };
    const errorImgDraft: DraftAttachment = {
      id: "d4",
      file: makeFile("broken.png", "image/png"),
      name: "broken.png",
      size: 768,
      mediaType: "image/png",
      isImage: true,
      previewUrl: "blob:draft-4",
      status: "error",
      progress: 0,
      error: "网络异常，附件上传失败",
    };

    act(() => {
      root.render(
        <Composer
          text=""
          setText={vi.fn()}
          selected="s1"
          submission={undefined}
          send={send}
          cancel={vi.fn(async () => {})}
          creating={false}
          isTurnRunning={true}
          canQueueWhenRunning={true}
          onQueue={vi.fn()}
          attachments={[uploadingDraft, errorDraft, queuedDraft, errorImgDraft]}
          addAttachments={vi.fn()}
          removeAttachment={removeAttachment}
          retryAttachment={retryAttachment}
          attachmentBlockingReason="存在上传失败的附件，请重试或移除后再发送"
          onAttachmentBlocked={onAttachmentBlocked}
        />,
      );
    });

    // 不渲染底部阻断提示文案 + 运行态不误切回「取消任务」+ 主按钮禁用
    expect(container.querySelector('[role="status"]')).toBeNull();
    const submitBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]');
    expect(submitBtn).not.toBeNull();
    expect(submitBtn?.disabled).toBe(true);
    expect(container.querySelector('button[aria-label="取消任务"]')).toBeNull();

    // 上传中/排队图片展示圆形进度条蒙版、aria-describedby 关联仅含文件名的上方气泡且不展示字节大小
    const progressBars = Array.from(container.querySelectorAll('[role="progressbar"]'));
    expect(progressBars.map((node) => node.getAttribute("aria-valuenow"))).toEqual(["45", "0"]);
    const tooltips = Array.from(container.querySelectorAll('[role="tooltip"]')).map((node) => node.textContent);
    expect(tooltips).toContain("shot.png");
    expect(tooltips).toContain("附件大小超过允许上限");
    expect(tooltips).toContain("网络异常，附件上传失败");
    const described = container.querySelector('[aria-describedby="draft-tooltip-d1"]');
    expect(described).not.toBeNull();
    expect(container.textContent).not.toContain("1.0 KB");
    expect(container.textContent).not.toContain("2.0 KB");

    // Enter 被拦截并触发提示回调
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(send).not.toHaveBeenCalled();
    expect(onAttachmentBlocked).toHaveBeenCalledWith("存在上传失败的附件，请重试或移除后再发送");

    // 失败重试（通用文件与图片蒙版重试图标）与移除按钮可用
    const retryBtn = container.querySelector<HTMLButtonElement>('button[aria-label="重试 bad.csv"]');
    const retryImgBtn = container.querySelector<HTMLButtonElement>('button[aria-label="重试 broken.png"]');
    const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除 shot.png"]');
    act(() => {
      retryBtn?.click();
      retryImgBtn?.click();
      removeBtn?.click();
    });
    expect(retryAttachment).toHaveBeenCalledWith("d2");
    expect(retryAttachment).toHaveBeenCalledWith("d4");
    expect(removeAttachment).toHaveBeenCalledWith("d1");

    // 全部就绪时移除上传进度蒙版并允许无文本提交
    const readyDraft: DraftAttachment = {
      ...uploadingDraft,
      status: "ready",
      progress: 100,
      receiptId: "rcpt_ready",
      uploaded: makeImageReceipt("rcpt_ready", "shot.png"),
    };
    act(() => {
      root.render(
        <Composer
          text=""
          setText={vi.fn()}
          selected="s1"
          submission={undefined}
          send={send}
          cancel={vi.fn(async () => {})}
          creating={false}
          isTurnRunning={false}
          attachments={[readyDraft]}
          addAttachments={vi.fn()}
          removeAttachment={removeAttachment}
          retryAttachment={retryAttachment}
          onPreviewImage={onPreviewImage}
        />,
      );
    });
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    const previewBtn = container.querySelector<HTMLButtonElement>('button[aria-label="预览图片 shot.png"]');
    expect(previewBtn).not.toBeNull();
    act(() => {
      previewBtn?.click();
    });
    expect(onPreviewImage).toHaveBeenCalledWith({ src: "blob:draft-1", alt: "shot.png" });
    const enabledSubmit = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    expect(enabledSubmit.disabled).toBe(false);
    act(() => {
      enabledSubmit.click();
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("MessageStream 与 QueueDock 正确渲染授权缩略图、本地 previewUrl、文件芯片，且纯附件不渲染空 <p> 与编辑按钮", () => {
    const onPreviewImage = vi.fn();
    const retrySubmission = vi.fn();

    act(() => {
      root.render(
        <div>
          <MessageStream
            visibleMessages={[
              {
                key: "event-0",
                order: 0,
                role: "你",
                text: "",
                attachments: [sampleImgBlock, sampleFileBlock],
              },
            ]}
            submission={{
              requestId: "req-local",
              text: "",
              status: "uncertain",
              content: [{ type: "attachment", receiptId: "rcpt_local" }],
              attachments: [
                {
                  type: "image",
                  attachment: sampleImgBlock.attachment,
                  previewUrl: "blob:local-thumb",
                },
              ],
            }}
            state={{
              sessionId: "s1",
              status: "ready",
              records: [],
              inheritedEventCount: 0,
              cursor: 0,
              revision: 1,
              settledNodeIds: {},
            }}
            selected="s1"
            confirmedRecord={false}
            notice=""
            controller={{ current: null }}
            setText={vi.fn()}
            approvals={{
              observe: vi.fn(),
              reply: vi.fn(),
              dismiss: vi.fn(),
              getState: vi.fn(() => undefined),
              isPending: vi.fn(() => false),
            } as unknown as ReturnType<typeof useConversation>["approvals"]}
            isTurnRunning={false}
            cancel={vi.fn(async () => {})}
            sendScrollToken={0}
            compaction={{ isCompacting: false, label: "", activityLabel: "", submit: vi.fn(() => false) } as unknown as ReturnType<typeof useConversation>["compaction"]}
            retrySubmission={retrySubmission}
            onPreviewImage={onPreviewImage}
          />
          <QueueDock
            items={[
              {
                id: "q-pure",
                text: "",
                sessionId: "s1",
                attachments: [sampleImgBlock],
                canEdit: false,
                canRemove: true,
                canSteer: true,
              },
              {
                id: "q-mixed",
                text: "请分析",
                sessionId: "s1",
                attachments: [sampleFileBlock],
                canEdit: true,
                canRemove: true,
                canSteer: true,
              },
            ]}
            onEdit={vi.fn()}
            onRemove={vi.fn()}
            onSendNow={vi.fn()}
            onPreviewImage={onPreviewImage}
          />
        </div>,
      );
    });

    // 消息流中：权威消息图片走授权 URL，本地占位优先走 previewUrl，纯附件消息不渲染空 <p>
    const userArticles = container.querySelectorAll('article[aria-label="用户消息"]');
    expect(userArticles).toHaveLength(2);
    expect(userArticles[0]!.querySelector("p")).toBeNull();
    const authImg = userArticles[0]!.querySelector<HTMLImageElement>("img");
    expect(authImg?.getAttribute("src")).toContain("/api/sessions/s1/attachments/");
    const fileLink = userArticles[0]!.querySelector<HTMLAnchorElement>("a[download]");
    expect(fileLink?.getAttribute("download")).toBe("report.csv");
    expect(fileLink?.getAttribute("href")).toContain("/api/sessions/s1/attachments/");

    expect(userArticles[1]!.querySelector("p")).toBeNull();
    const localImg = userArticles[1]!.querySelector<HTMLImageElement>("img");
    expect(localImg?.getAttribute("src")).toBe("blob:local-thumb");

    // 点击「重试此消息」直接调用 retrySubmission
    const retryBtn = Array.from(userArticles[1]!.querySelectorAll("button")).find((b) => b.textContent?.includes("重试此消息"));
    act(() => {
      retryBtn?.click();
    });
    expect(retrySubmission).toHaveBeenCalledTimes(1);

    // QueueDock 展开后：纯附件项无 <p> 且无编辑按钮，图文项有编辑按钮
    const expandBtn = container.querySelector<HTMLButtonElement>(".queue-dock button[aria-expanded]");
    act(() => {
      expandBtn?.click();
    });
    const queueRows = container.querySelectorAll(".queue-dock li");
    expect(queueRows).toHaveLength(2);
    expect(queueRows[0]!.querySelector("p")).toBeNull();
    expect(queueRows[0]!.querySelector('button[aria-label="编辑"]')).toBeNull();
    expect(queueRows[1]!.querySelector("p")?.textContent).toBe("请分析");
    expect(queueRows[1]!.querySelector('button[aria-label="编辑"]')).not.toBeNull();
  });

  test("ImageLightbox 点击缩略图打开模态框，按 Escape 或点击遮罩关闭并恢复触发按钮焦点", () => {
    function LightboxHarness() {
      const [img, setImg] = React.useState<LightboxImage | null>(null);
      return (
        <div>
          <button
            type="button"
            data-testid="trigger"
            onClick={() => setImg({ src: "/api/sessions/s1/attachments/sha256:aaa", alt: "大图预览" })}
          >
            打开图片
          </button>
          <ImageLightbox image={img} onClose={() => setImg(null)} />
        </div>
      );
    }

    act(() => {
      root.render(<LightboxHarness />);
    });

    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!;
    trigger.focus();
    act(() => {
      trigger.click();
    });

    const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector("img")?.getAttribute("src")).toBe("/api/sessions/s1/attachments/sha256:aaa");

    // Escape 关闭并恢复焦点
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // 再次打开并点击遮罩关闭
    act(() => {
      trigger.click();
    });
    const backdrop = container.querySelector<HTMLElement>('[role="dialog"]')!;
    act(() => {
      backdrop.click();
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  test("M1: ImageLightbox 在父组件重渲染（新 onClose 引用）时焦点不抖动、Tab 锁定在模态内且关闭恢复原焦点", () => {
    function RerenderHarness() {
      const [img, setImg] = React.useState<LightboxImage | null>(null);
      const [tick, setTick] = React.useState(0);
      return (
        <div>
          <button type="button" data-testid="trigger" onClick={() => setImg({ src: "/api/img.png", alt: "稳态图" })}>
            打开
          </button>
          <button type="button" data-testid="rerender" onClick={() => setTick((n) => n + 1)}>
            重渲染 {tick}
          </button>
          <ImageLightbox image={img} onClose={() => setImg(null)} />
        </div>
      );
    }

    act(() => {
      root.render(<RerenderHarness />);
    });

    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!;
    const rerenderBtn = container.querySelector<HTMLButtonElement>('[data-testid="rerender"]')!;
    trigger.focus();
    act(() => {
      trigger.click();
    });

    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭预览"]')!;
    expect(document.activeElement).toBe(closeBtn);

    // 父组件多次重渲染（每次传入新匿名 onClose 函数），不应触发 cleanup 导致焦点跳回 trigger
    const focusSpy = vi.spyOn(trigger, "focus");
    act(() => {
      rerenderBtn.click();
    });
    act(() => {
      rerenderBtn.click();
    });
    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(closeBtn);

    // 按 Tab / Shift+Tab 焦点锁定在模态内不逃逸
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(tabEvent);
    });
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // Escape 关闭并恢复原触发按钮焦点
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  test("m1 & m2: creating=true 禁用草稿附件操作按钮；非文件拖拽 drop 不调用 preventDefault", () => {
    const draftItem: DraftAttachment = {
      id: "d-lock",
      file: makeFile("doc.txt", "text/plain"),
      name: "doc.txt",
      size: 128,
      mediaType: "text/plain",
      isImage: false,
      status: "error",
      progress: 0,
      error: "失败",
    };

    act(() => {
      root.render(
        <Composer
          text=""
          setText={vi.fn()}
          selected={null}
          submission={undefined}
          send={vi.fn(async () => {})}
          cancel={vi.fn(async () => {})}
          creating={true}
          isTurnRunning={false}
          attachments={[draftItem]}
          addAttachments={vi.fn()}
          removeAttachment={vi.fn()}
          retryAttachment={vi.fn()}
        />,
      );
    });

    const retryBtn = container.querySelector<HTMLButtonElement>('button[aria-label="重试 doc.txt"]')!;
    const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除 doc.txt"]')!;
    expect(retryBtn.disabled).toBe(true);
    expect(removeBtn.disabled).toBe(true);

    // m2: creating=false 时，纯文本拖拽（files 为空）不应 preventDefault
    act(() => {
      root.render(
        <Composer
          text=""
          setText={vi.fn()}
          selected="s1"
          submission={undefined}
          send={vi.fn(async () => {})}
          cancel={vi.fn(async () => {})}
          creating={false}
          isTurnRunning={false}
          attachments={[]}
          addAttachments={vi.fn()}
          removeAttachment={vi.fn()}
          retryAttachment={vi.fn()}
        />,
      );
    });
    const form = container.querySelector<HTMLFormElement>("form")!;
    const textDrop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(textDrop, "dataTransfer", { value: { files: [] } });
    act(() => {
      form.dispatchEvent(textDrop);
    });
    expect(textDrop.defaultPrevented).toBe(false);
  });
});
