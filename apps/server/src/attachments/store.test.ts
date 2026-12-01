import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import {
  AttachmentIntegrityError,
  AttachmentLimitError,
  AttachmentNotFoundError,
  LocalAttachmentStore,
} from "./store.ts";

async function withTempStore(run: (store: LocalAttachmentStore, rootDir: string) => Promise<void>): Promise<void> {
  const rootDir = await mkdtemp(join(tmpdir(), "mharness-att-store-"));
  try {
    const store = new LocalAttachmentStore({ rootDir });
    await run(store, rootDir);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

test("LocalAttachmentStore 去重落盘、支持 0 字节文件并完整读回 Buffer 与 Stream", async () => {
  await withTempStore(async (store, rootDir) => {
    const payload = Buffer.from("hello content-addressed attachment", "utf8");
    const first = await store.putStream(Readable.from([payload]), { maxBytes: 1024 });
    const second = await store.putStream(Readable.from([payload.subarray(0, 5), payload.subarray(5)]), { maxBytes: 1024 });

    assert.equal(first.attachmentId, second.attachmentId);
    assert.match(first.attachmentId, /^sha256:[0-9a-f]{64}$/);
    assert.equal(first.bytes, payload.byteLength);
    assert.equal(await store.has(first.attachmentId), true);

    const readBuf = await store.readBuffer(first.attachmentId, { expectedBytes: first.bytes });
    assert.deepEqual(readBuf, payload);

    const chunks: Buffer[] = [];
    for await (const chunk of store.readStream(first.attachmentId, { expectedBytes: first.bytes })) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    assert.deepEqual(Buffer.concat(chunks), payload);

    // 确认前缀目录仅存一份对象
    const hex = first.attachmentId.slice("sha256:".length);
    const entries = await readdir(join(rootDir, "v1", "objects", hex.slice(0, 2)));
    assert.deepEqual(entries, [hex]);

    // 0 字节通用文件
    const empty = await store.putStream(Readable.from([]), { maxBytes: 1024 });
    assert.equal(empty.bytes, 0);
    const emptyBuf = await store.readBuffer(empty.attachmentId, { expectedBytes: 0 });
    assert.equal(emptyBuf.byteLength, 0);
  });
});

test("LocalAttachmentStore 读取时检测对象缺失与磁盘篡改", async () => {
  await withTempStore(async (store, rootDir) => {
    const payload = Buffer.from("integrity check bytes", "utf8");
    const saved = await store.putStream(Readable.from([payload]), { maxBytes: 1024 });
    const hex = saved.attachmentId.slice("sha256:".length);
    const objectPath = join(rootDir, "v1", "objects", hex.slice(0, 2), hex);

    // 预期字节长度不符
    await assert.rejects(
      () => store.readBuffer(saved.attachmentId, { expectedBytes: saved.bytes + 1 }),
      AttachmentIntegrityError,
    );

    // 篡改磁盘对象内容
    await writeFile(objectPath, Buffer.from("tampered check bytes!", "utf8"));
    await assert.rejects(
      () => store.readBuffer(saved.attachmentId),
      AttachmentIntegrityError,
    );

    // 删除对象文件
    await unlink(objectPath);
    await assert.rejects(
      () => store.readBuffer(saved.attachmentId),
      AttachmentNotFoundError,
    );
  });
});

test("LocalAttachmentStore 流式写入超字节上限时中途拒绝并清理临时文件", async () => {
  await withTempStore(async (store, rootDir) => {
    let emittedChunks = 0;
    const source = new Readable({
      read() {
        emittedChunks++;
        if (emittedChunks > 20) {
          this.push(null);
          return;
        }
        this.push(Buffer.alloc(1024, 0x41));
      },
    });

    await assert.rejects(
      () => store.putStream(source, { maxBytes: 4096 }),
      AttachmentLimitError,
    );

    // 验证临时目录无残留文件
    const tmpDir = join(rootDir, "v1", "tmp");
    const leftover = await readdir(tmpDir).catch(() => []);
    assert.deepEqual(leftover, []);
  });
});
