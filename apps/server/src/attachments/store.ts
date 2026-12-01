import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { attachmentIdSchema, type AttachmentId } from "@mharness/session/contracts";

/** 附件对象在存储层缺失时抛出的错误。 */
export class AttachmentNotFoundError extends Error {
  readonly code = "attachment/not-found";
  readonly attachmentId: string;

  constructor(attachmentId: string, message = `附件对象不存在: ${attachmentId}`) {
    super(message);
    this.name = "AttachmentNotFoundError";
    this.attachmentId = attachmentId;
  }
}

/** 附件对象读取时字节数或 SHA-256 摘要校验失败时抛出的错误。 */
export class AttachmentIntegrityError extends Error {
  readonly code = "attachment/integrity-failed";
  readonly attachmentId: string;

  constructor(attachmentId: string, message: string) {
    super(message);
    this.name = "AttachmentIntegrityError";
    this.attachmentId = attachmentId;
  }
}

/** 流式写入附件超出配置字节上限时抛出的错误。 */
export class AttachmentLimitError extends Error {
  readonly code = "attachment/too-large";
  readonly maxBytes: number;

  constructor(maxBytes: number, message = `附件大小超过允许上限 (${maxBytes} 字节)`) {
    super(message);
    this.name = "AttachmentLimitError";
    this.maxBytes = maxBytes;
  }
}

/** 写入附件时的流式限制参数。 */
export interface AttachmentPutOptions {
  /** 允许的最大字节数；流式写入超过此值时立即中止并清理临时文件。 */
  readonly maxBytes?: number;
}

/** 附件内容寻址落盘结果。 */
export interface AttachmentPutResult {
  readonly attachmentId: AttachmentId;
  readonly bytes: number;
}

/** 读取附件时的可选完整性约束。 */
export interface AttachmentReadOptions {
  /** 期望的精确字节数；与实际存储对象不符时抛出 `AttachmentIntegrityError`。 */
  readonly expectedBytes?: number;
}

/**
 * 附件二进制存储抽象接口，用于隔离上层会话协议与底层存储介质（本地文件系统或未来 S3/OSS）。
 */
export interface AttachmentStore {
  /**
   * 流式写入原始内容字节并返回内容寻址标识与字节数；相同内容应去重并保持不可变。
   * @param stream - 原始字节异步可迭代流。
   * @param options - 可选字节上限约束。
   * @returns 内容寻址 `attachmentId`（`sha256:<64hex>`）与写入字节数。
   * @throws 超出 `maxBytes` 时抛出 `AttachmentLimitError`。
   */
  putStream(stream: AsyncIterable<Uint8Array>, options?: AttachmentPutOptions): Promise<AttachmentPutResult>;

  /**
   * 检查指定内容寻址对象是否已存在。
   * @param attachmentId - 不透明附件标识。
   * @returns 对象存在时返回 `true`。
   */
  has(attachmentId: string): Promise<boolean>;

  /**
   * 完整读回附件字节并校验 SHA-256 摘要及可选预期长度。
   * @param attachmentId - 不透明附件标识。
   * @param options - 可选字节长度校验参数。
   * @returns 通过完整性校验的字节缓冲。
   * @throws 对象不存在时抛出 `AttachmentNotFoundError`，摘要或长度不符时抛出 `AttachmentIntegrityError`。
   */
  readBuffer(attachmentId: string, options?: AttachmentReadOptions): Promise<Buffer>;

  /**
   * 预检指定对象是否存在且满足字节长度与 SHA-256 摘要完整性，不将全量内容载入内存。
   * @param attachmentId - 不透明附件标识。
   * @param options - 可选字节长度校验参数。
   * @throws 对象不存在时抛出 `AttachmentNotFoundError`，摘要或长度不符时抛出 `AttachmentIntegrityError`。
   */
  verify?(attachmentId: string, options?: AttachmentReadOptions): Promise<void>;

  /**
   * 流式读取附件字节并在读取过程中校验字节长度与 SHA-256 摘要。
   * @param attachmentId - 不透明附件标识。
   * @param options - 可选字节长度校验参数。
   * @returns 只读字节流；对象缺失或校验失败时在流上发出对应错误。
   */
  readStream(attachmentId: string, options?: AttachmentReadOptions): Readable;
}

/** `LocalAttachmentStore` 配置项。 */
export interface LocalAttachmentStoreOptions {
  /** 附件存储根目录，对象将写入 `<rootDir>/v1/objects/<prefix>/<sha256>`。 */
  readonly rootDir: string;
}

function parseAttachmentHex(attachmentId: string): string {
  const parsed = attachmentIdSchema.safeParse(attachmentId);
  if (!parsed.success) {
    throw new AttachmentNotFoundError(attachmentId, `无效的附件标识: ${attachmentId}`);
  }
  return parsed.data.slice("sha256:".length);
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function isAlreadyExists(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === "EEXIST" || code === "EPERM" || code === "EBUSY";
}

async function writeChunk(writer: ReturnType<typeof createWriteStream>, chunk: Uint8Array): Promise<void> {
  if (writer.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      writer.off("drain", onDrain);
      writer.off("error", onError);
    };
    writer.once("drain", onDrain);
    writer.once("error", onError);
  });
}

async function closeWriteStream(writer: ReturnType<typeof createWriteStream>): Promise<void> {
  if (writer.closed) return;
  await new Promise<void>((resolve, reject) => {
    let finished = writer.writableFinished;
    const onFinish = () => {
      finished = true;
    };
    const onClose = () => {
      cleanup();
      if (finished) resolve();
      else reject(new Error("临时写入流在完成冲刷前意外关闭"));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      writer.off("finish", onFinish);
      writer.off("close", onClose);
      writer.off("error", onError);
    };
    writer.once("finish", onFinish);
    // 等待 close 以确保 Windows 释放底层文件句柄后再执行 rename。
    writer.once("close", onClose);
    writer.once("error", onError);
    writer.end();
  });
}

async function destroyWriteStream(writer: ReturnType<typeof createWriteStream>): Promise<void> {
  if (writer.closed) return;
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    writer.once("close", done);
    writer.once("error", done);
    writer.destroy();
  });
}

/**
 * 基于本地文件系统的不可变内容寻址附件存储实现。
 * 对象路径固定为 `<rootDir>/v1/objects/<prefix>/<sha256>`，写入先落临时文件再原子重命名以保证并发安全与去重。
 */
export class LocalAttachmentStore implements AttachmentStore {
  readonly #rootDir: string;
  readonly #objectsDir: string;
  readonly #tmpDir: string;

  constructor(options: LocalAttachmentStoreOptions) {
    this.#rootDir = options.rootDir;
    this.#objectsDir = join(this.#rootDir, "v1", "objects");
    this.#tmpDir = join(this.#rootDir, "v1", "tmp");
  }

  #objectPath(hex: string): string {
    return join(this.#objectsDir, hex.slice(0, 2), hex);
  }

  async putStream(stream: AsyncIterable<Uint8Array>, options: AttachmentPutOptions = {}): Promise<AttachmentPutResult> {
    const maxBytes = options.maxBytes;
    await mkdir(this.#tmpDir, { recursive: true });
    const tmpPath = join(this.#tmpDir, `${randomUUID()}.tmp`);
    const writer = createWriteStream(tmpPath, { flags: "wx" });
    // 立即挂载错误监听，防止异步打开或写入失败触发未捕获 'error' 事件导致进程崩溃。
    let writerError: unknown;
    writer.on("error", (err) => {
      writerError ??= err;
    });
    const hash = createHash("sha256");
    let bytes = 0;

    try {
      for await (const rawChunk of stream) {
        if (writerError !== undefined) throw writerError;
        const chunk = rawChunk instanceof Uint8Array ? rawChunk : Buffer.from(rawChunk);
        if (chunk.byteLength === 0) continue;
        bytes += chunk.byteLength;
        if (maxBytes !== undefined && bytes > maxBytes) {
          throw new AttachmentLimitError(maxBytes);
        }
        hash.update(chunk);
        await writeChunk(writer, chunk);
      }
      if (writerError !== undefined) throw writerError;
      await closeWriteStream(writer);
      if (writerError !== undefined) throw writerError;

      const hex = hash.digest("hex");
      const targetPath = this.#objectPath(hex);
      await mkdir(dirname(targetPath), { recursive: true });

      // 目标已存在时直接丢弃临时文件，避免 Windows 上覆盖只读或正在读取的对象触发 EPERM。
      const alreadyExists = await access(targetPath).then(() => true, () => false);
      if (alreadyExists) {
        await unlink(tmpPath).catch(() => {});
      } else {
        try {
          await rename(tmpPath, targetPath);
        } catch (error) {
          if (isAlreadyExists(error) && await access(targetPath).then(() => true, () => false)) {
            await unlink(tmpPath).catch(() => {});
          } else {
            throw error;
          }
        }
      }

      return {
        attachmentId: `sha256:${hex}` as AttachmentId,
        bytes,
      };
    } catch (error) {
      // Windows 需等待底层文件句柄关闭后才能 unlink 临时文件。
      await destroyWriteStream(writer);
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  async has(attachmentId: string): Promise<boolean> {
    const parsed = attachmentIdSchema.safeParse(attachmentId);
    if (!parsed.success) return false;
    const hex = parsed.data.slice("sha256:".length);
    return access(this.#objectPath(hex)).then(() => true, () => false);
  }

  async readBuffer(attachmentId: string, options: AttachmentReadOptions = {}): Promise<Buffer> {
    const hex = parseAttachmentHex(attachmentId);
    const targetPath = this.#objectPath(hex);
    let buffer: Buffer;
    try {
      buffer = await readFile(targetPath);
    } catch (error) {
      if (isEnoent(error)) throw new AttachmentNotFoundError(attachmentId);
      throw error;
    }

    if (options.expectedBytes !== undefined && buffer.byteLength !== options.expectedBytes) {
      throw new AttachmentIntegrityError(
        attachmentId,
        `附件字节数不匹配: 预期 ${options.expectedBytes}，实际 ${buffer.byteLength}`,
      );
    }

    const actualHex = createHash("sha256").update(buffer).digest("hex");
    if (actualHex !== hex) {
      throw new AttachmentIntegrityError(attachmentId, "附件内容 SHA-256 摘要校验失败");
    }
    return buffer;
  }

  async verify(attachmentId: string, options: AttachmentReadOptions = {}): Promise<void> {
    for await (const _chunk of this.#verifiedChunks(attachmentId, options)) {
      // 仅消费校验流以验证存在性、字节长度与 SHA-256 摘要。
    }
  }

  readStream(attachmentId: string, options: AttachmentReadOptions = {}): Readable {
    return Readable.from(this.#verifiedChunks(attachmentId, options));
  }

  async *#verifiedChunks(attachmentId: string, options: AttachmentReadOptions): AsyncGenerator<Buffer> {
    const hex = parseAttachmentHex(attachmentId);
    const targetPath = this.#objectPath(hex);

    let fileStat: Awaited<ReturnType<typeof stat>>;
    try {
      fileStat = await stat(targetPath);
    } catch (error) {
      if (isEnoent(error)) throw new AttachmentNotFoundError(attachmentId);
      throw error;
    }

    if (options.expectedBytes !== undefined && fileStat.size !== options.expectedBytes) {
      throw new AttachmentIntegrityError(
        attachmentId,
        `附件字节数不匹配: 预期 ${options.expectedBytes}，实际 ${fileStat.size}`,
      );
    }

    const hash = createHash("sha256");
    let totalBytes = 0;
    const stream = createReadStream(targetPath);
    try {
      for await (const rawChunk of stream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
        totalBytes += chunk.byteLength;
        hash.update(chunk);
        yield chunk;
      }
    } catch (error) {
      if (isEnoent(error)) throw new AttachmentNotFoundError(attachmentId);
      throw error;
    }

    if (options.expectedBytes !== undefined && totalBytes !== options.expectedBytes) {
      throw new AttachmentIntegrityError(
        attachmentId,
        `附件流式读取字节数不匹配: 预期 ${options.expectedBytes}，实际 ${totalBytes}`,
      );
    }
    const actualHex = hash.digest("hex");
    if (actualHex !== hex) {
      throw new AttachmentIntegrityError(attachmentId, "附件流式读取 SHA-256 摘要校验失败");
    }
  }
}
