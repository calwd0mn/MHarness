import { test } from "node:test";
import assert from "node:assert/strict";
import {
  attachmentDownloadUrl,
  buildPromptContent,
  createAttachmentUploader,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_IMAGE_BYTES,
  deriveAttachmentFallbackTitle,
  extractErrorCode,
  formatAttachmentBytes,
  formatAttachmentError,
  serializePromptContent,
  validateDraftFile,
} from "./attachments.ts";

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeImageReceipt(receiptId, name = "photo.png") {
  return {
    receiptId,
    kind: "image",
    attachment: {
      attachmentId: `sha256:${"a".repeat(64)}`,
      mediaType: "image/png",
      bytes: 1024,
      width: 100,
      height: 80,
      name,
    },
  };
}

function makeFileReceipt(receiptId, name = "report.csv") {
  return {
    receiptId,
    kind: "file",
    attachment: {
      attachmentId: `sha256:${"b".repeat(64)}`,
      name,
      bytes: 2048,
      mediaType: "text/csv",
    },
  };
}

test("createAttachmentUploader 限制并发上限为 3，编码中文 filename 与 sessionId 并显式传递 Content-Type", async () => {
  let active = 0;
  let maxActive = 0;
  const requests = [];
  const deferreds = new Map();

  const uploader = createAttachmentUploader({
    concurrency: 3,
    api: "/api",
    transport: async (req) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      requests.push(req);
      const d = makeDeferred();
      deferreds.set(req.url, d);
      try {
        req.onProgress(50);
        return await d.promise;
      } finally {
        active -= 1;
      }
    },
  });

  const progressLog = [];
  const p1 = uploader.enqueue({
    id: "a1",
    file: new Blob(["1"], { type: "image/png" }),
    filename: "截图 一.png",
    sessionId: "sess-1",
    onProgress: (p) => progressLog.push(["a1", p]),
  });
  const p2 = uploader.enqueue({
    id: "a2",
    file: new Blob(["2"], { type: "" }),
    filename: "数据.bin",
    sessionId: null,
  });
  const p3 = uploader.enqueue({
    id: "a3",
    file: new Blob(["3"], { type: "text/csv" }),
    filename: "report.csv",
    sessionId: "sess-1",
  });
  const p4 = uploader.enqueue({
    id: "a4",
    file: new Blob(["4"], { type: "image/jpeg" }),
    filename: "fourth.jpg",
    sessionId: "sess-1",
  });

  assert.equal(active, 3);
  assert.equal(maxActive, 3);
  assert.equal(requests.length, 3);

  const url1 = new URL(requests[0].url, "http://localhost");
  assert.equal(url1.pathname, "/api/attachments");
  assert.equal(url1.searchParams.get("filename"), "截图 一.png");
  assert.equal(url1.searchParams.get("sessionId"), "sess-1");
  assert.equal(requests[0].contentType, "image/png");

  const url2 = new URL(requests[1].url, "http://localhost");
  assert.equal(url2.searchParams.get("filename"), "数据.bin");
  assert.equal(url2.searchParams.has("sessionId"), false);
  assert.equal(requests[1].contentType, "application/octet-stream");

  // 完成第一个任务后，第 4 个自动启动
  deferreds.get(requests[0].url).resolve(makeImageReceipt("rcpt_1", "截图 一.png"));
  const r1 = await p1;
  assert.equal(r1.receiptId, "rcpt_1");
  assert.deepEqual(progressLog, [["a1", 50]]);

  await Promise.resolve();
  assert.equal(requests.length, 4);
  assert.equal(maxActive, 3);

  deferreds.get(requests[1].url).resolve(makeFileReceipt("rcpt_2", "数据.bin"));
  deferreds.get(requests[2].url).resolve(makeFileReceipt("rcpt_3", "report.csv"));
  deferreds.get(requests[3].url).resolve(makeImageReceipt("rcpt_4", "fourth.jpg"));

  const [r2, r3, r4] = await Promise.all([p2, p3, p4]);
  assert.equal(r2.receiptId, "rcpt_2");
  assert.equal(r3.receiptId, "rcpt_3");
  assert.equal(r4.receiptId, "rcpt_4");
});

test("createAttachmentUploader 支持取消进行中上传与失败后单条重试", async () => {
  let aborted = false;
  let attempts = 0;

  const uploader = createAttachmentUploader({
    concurrency: 3,
    transport: async (req) => {
      attempts += 1;
      if (attempts === 1) {
        return await new Promise((_, reject) => {
          req.signal.addEventListener("abort", () => {
            aborted = true;
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      if (attempts === 2) {
        throw new Error("network boom");
      }
      return makeFileReceipt("rcpt_retry", "retry.txt");
    },
  });

  const pCancel = uploader.enqueue({
    id: "c1",
    file: new Blob(["x"], { type: "text/plain" }),
    filename: "cancel.txt",
  });
  uploader.cancel("c1");
  await assert.rejects(pCancel, (err) => err.name === "AbortError");
  assert.equal(aborted, true);

  // 失败后可再次以相同 id 重试
  const pFail = uploader.enqueue({
    id: "r1",
    file: new Blob(["y"], { type: "text/plain" }),
    filename: "retry.txt",
  });
  await assert.rejects(pFail, /network boom/);

  const retryResult = await uploader.enqueue({
    id: "r1",
    file: new Blob(["y"], { type: "text/plain" }),
    filename: "retry.txt",
  });
  assert.equal(retryResult.receiptId, "rcpt_retry");
});

test("extractErrorCode 兼容嵌套 error.code 与扁平 code，formatAttachmentError 映射可读中文提示", () => {
  assert.equal(extractErrorCode({ error: { code: "attachment/too-large", message: "too big" } }), "attachment/too-large");
  assert.equal(extractErrorCode({ code: "attachment/image-unsupported" }), "attachment/image-unsupported");
  assert.equal(extractErrorCode(null), undefined);
  assert.equal(extractErrorCode({ error: {} }), undefined);

  assert.match(formatAttachmentError("attachment/too-large"), /上限/);
  assert.match(formatAttachmentError("attachment/image-unsupported"), /不支持图片/);
  assert.match(formatAttachmentError("attachment/receipt-invalid"), /凭证/);
  assert.match(formatAttachmentError("inbox/edit-unsupported"), /不支持.*编辑/);
  assert.equal(formatAttachmentError(undefined, "自定义错误"), "自定义错误");
});

test("buildPromptContent 与 serializePromptContent 支持纯附件且区分不同纯附件消息", () => {
  const readyA = { receiptId: "rcpt_a" };
  const readyB = { receiptId: "rcpt_b" };

  const contentA = buildPromptContent("", [readyA]);
  const contentB = buildPromptContent("   ", [readyB]);
  const contentMixed = buildPromptContent("看图", [readyA]);

  assert.deepEqual(contentA, [{ type: "attachment", receiptId: "rcpt_a" }]);
  assert.deepEqual(contentB, [{ type: "attachment", receiptId: "rcpt_b" }]);
  assert.deepEqual(contentMixed, [
    { type: "text", text: "看图" },
    { type: "attachment", receiptId: "rcpt_a" },
  ]);

  assert.notEqual(serializePromptContent(contentA), serializePromptContent(contentB));
  assert.equal(serializePromptContent(contentA), serializePromptContent([{ type: "attachment", receiptId: "rcpt_a" }]));
});

test("deriveAttachmentFallbackTitle、attachmentDownloadUrl 与 formatAttachmentBytes 行为正确", () => {
  const imgBlock = {
    type: "image",
    attachment: {
      attachmentId: `sha256:${"a".repeat(64)}`,
      mediaType: "image/png",
      bytes: 512,
      width: 10,
      height: 10,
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

  assert.equal(deriveAttachmentFallbackTitle([]), null);
  assert.equal(deriveAttachmentFallbackTitle([imgBlock]), "[图片]");
  assert.equal(deriveAttachmentFallbackTitle([fileBlock]), "[文件] report.csv");

  assert.equal(
    attachmentDownloadUrl("sess/1", `sha256:${"a".repeat(64)}`),
    `/api/sessions/sess%2F1/attachments/sha256%3A${"a".repeat(64)}`,
  );
  assert.equal(formatAttachmentBytes(512), "512 B");
  assert.equal(formatAttachmentBytes(1536), "1.5 KB");
  assert.equal(formatAttachmentBytes(2 * 1024 * 1024), "2.0 MB");
});

test("validateDraftFile 在触发上传前拦截超限图片、超限文件与 SVG 并放行合规文件", () => {
  assert.equal(validateDraftFile({ name: "ok.png", size: DEFAULT_MAX_IMAGE_BYTES, type: "image/png" }), undefined);
  assert.equal(validateDraftFile({ name: "ok.pdf", size: DEFAULT_MAX_FILE_BYTES, type: "application/pdf" }), undefined);
  assert.equal(validateDraftFile({ name: "empty.txt", size: 0, type: "text/plain" }), undefined);
  assert.equal(validateDraftFile({ name: "upper.png", size: 512, type: "IMAGE/PNG; charset=binary" }), undefined);

  const svgReason = validateDraftFile({ name: "vector.svg", size: 128, type: "image/svg+xml" });
  assert.match(svgReason ?? "", /SVG/i);

  const svgExtReason = validateDraftFile({ name: "no-mime.SVG", size: 128, type: "" });
  assert.match(svgExtReason ?? "", /SVG/i);

  const bigImgReason = validateDraftFile({ name: "   ", size: DEFAULT_MAX_IMAGE_BYTES + 1, type: "IMAGE/PNG" });
  assert.match(bigImgReason ?? "", /图片.*10\.0 MB/);

  const bigFileReason = validateDraftFile({ name: "", size: DEFAULT_MAX_FILE_BYTES + 1, type: "application/zip" });
  assert.match(bigFileReason ?? "", /文件.*50\.0 MB/);

  const customLimitReason = validateDraftFile(
    { name: "small.png", size: 2048, type: "image/png" },
    { maxImageBytes: 1024 },
  );
  assert.match(customLimitReason ?? "", /1\.0 KB/);
});
