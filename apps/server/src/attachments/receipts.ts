import { randomUUID } from "node:crypto";
import type { FileAttachmentRef, ImageAttachmentRef } from "@mharness/session/contracts";

/** 暂存凭证缺失、过期、已退休、跨会话、重复引用或被并发占用时抛出的错误。 */
export class ReceiptInvalidError extends Error {
  readonly code = "attachment/receipt-invalid";

  constructor(message: string) {
    super(message);
    this.name = "ReceiptInvalidError";
  }
}

/** 暂存凭证承载的已校验附件元数据。 */
export type StagedAttachment =
  | Readonly<{ kind: "image"; attachment: ImageAttachmentRef }>
  | Readonly<{ kind: "file"; attachment: FileAttachmentRef }>;

/** 签发返回给客户端的暂存凭证载荷。 */
export type IssuedAttachmentReceipt =
  | Readonly<{ receiptId: string; kind: "image"; attachment: ImageAttachmentRef }>
  | Readonly<{ receiptId: string; kind: "file"; attachment: FileAttachmentRef }>;

/** 签发暂存凭证的输入参数。 */
export type IssueReceiptInput = Readonly<{ sessionId: string | null }> & StagedAttachment;

/** `AttachmentReceiptStore` 配置项。 */
export interface AttachmentReceiptStoreOptions {
  /** 凭证有效期（毫秒），默认 30 分钟。 */
  readonly ttlMs?: number;
  /** 可注入时钟，默认 `Date.now`。 */
  readonly now?: () => number;
}

interface ReceiptLock {
  readonly sessionId: string;
  readonly requestId: string;
}

interface ReceiptEntry {
  readonly receiptId: string;
  readonly sessionId: string | null;
  readonly staged: StagedAttachment;
  readonly expiresAt: number;
  lockedBy?: ReceiptLock;
}

const DEFAULT_RECEIPT_TTL_MS = 30 * 60 * 1000;

/**
 * 进程内短期附件暂存凭证管理器。
 * 支持已有会话绑定与欢迎态 `sessionId: null` 延迟绑定，保证单次提交原子锁定、失败释放与落盘退休。
 */
export class AttachmentReceiptStore {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, ReceiptEntry>();

  constructor(options: AttachmentReceiptStoreOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_RECEIPT_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  /**
   * 为已落盘且通过校验的附件签发短期不透明凭证。
   * @param input - 归属会话（欢迎态传 `null`）与已核验的附件引用。
   * @returns 含 `receiptId` 的签发结果。
   */
  issue(input: IssueReceiptInput): IssuedAttachmentReceipt {
    const current = this.#now();
    this.#purgeExpired(current);
    const receiptId = `rcpt_${randomUUID()}`;
    const staged: StagedAttachment = input.kind === "image"
      ? { kind: "image", attachment: input.attachment }
      : { kind: "file", attachment: input.attachment };
    this.#entries.set(receiptId, {
      receiptId,
      sessionId: input.sessionId,
      staged,
      expiresAt: current + this.#ttlMs,
    });
    return input.kind === "image"
      ? { receiptId, kind: "image", attachment: input.attachment }
      : { receiptId, kind: "file", attachment: input.attachment };
  }

  /**
   * 原子校验并锁定本请求引用的全部暂存凭证；任一凭证无效时均不锁定任何条目。
   * @param receiptIds - 请求中按出现顺序提取的凭证标识列表（不允许重复）。
   * @param sessionId - 当前提交所属会话标识。
   * @param requestId - 本次提交的幂等请求标识。
   * @returns 按输入顺序排列的已校验附件元数据。
   * @throws 凭证重复、缺失、过期、已退休、归属不匹配或被其他请求锁定时抛出 `ReceiptInvalidError`。
   */
  lockForCommit(receiptIds: readonly string[], sessionId: string, requestId: string): readonly StagedAttachment[] {
    if (receiptIds.length === 0) return [];
    if (new Set(receiptIds).size !== receiptIds.length) {
      throw new ReceiptInvalidError("同一请求不允许重复引用相同的附件凭证");
    }

    const current = this.#now();
    const resolved: ReceiptEntry[] = [];
    for (const receiptId of receiptIds) {
      const entry = this.#entries.get(receiptId);
      if (!entry) {
        throw new ReceiptInvalidError(`附件凭证无效或已失效: ${receiptId}`);
      }
      if (current > entry.expiresAt) {
        this.#entries.delete(receiptId);
        throw new ReceiptInvalidError(`附件凭证已过期: ${receiptId}`);
      }
      if (entry.sessionId !== null && entry.sessionId !== sessionId) {
        throw new ReceiptInvalidError(`附件凭证不属于当前会话: ${receiptId}`);
      }
      // 凭证一旦被锁定即互斥拒绝，避免欢迎态未绑定凭证在多会话使用相同 requestId 时并发抢占。
      if (entry.lockedBy !== undefined) {
        throw new ReceiptInvalidError(`附件凭证正被其他请求占用: ${receiptId}`);
      }
      resolved.push(entry);
    }

    for (const entry of resolved) {
      entry.lockedBy = { sessionId, requestId };
    }
    return resolved.map((entry) => entry.staged);
  }

  /**
   * 释放由指定会话与请求持有的凭证锁定，供提交失败或前置拦截后重试消费。
   * @param receiptIds - 待释放的凭证标识列表。
   * @param requestId - 原持有锁的请求标识。
   * @param sessionId - 原持有锁的会话标识；提供时必须与锁持有者会话一致。
   */
  releaseLocks(receiptIds: readonly string[], requestId: string, sessionId?: string): void {
    for (const receiptId of receiptIds) {
      const entry = this.#entries.get(receiptId);
      if (
        entry?.lockedBy &&
        entry.lockedBy.requestId === requestId &&
        (sessionId === undefined || entry.lockedBy.sessionId === sessionId)
      ) {
        entry.lockedBy = undefined;
      }
    }
  }

  /**
   * 在会话事件确认落盘后正式退休凭证，防止再次消费。
   * @param receiptIds - 已落盘消费的凭证标识列表。
   * @param requestId - 原持有锁的请求标识。
   * @param sessionId - 原持有锁的会话标识；提供时必须与锁持有者会话一致。
   */
  retire(receiptIds: readonly string[], requestId: string, sessionId?: string): void {
    for (const receiptId of receiptIds) {
      const entry = this.#entries.get(receiptId);
      if (
        entry?.lockedBy &&
        entry.lockedBy.requestId === requestId &&
        (sessionId === undefined || entry.lockedBy.sessionId === sessionId)
      ) {
        this.#entries.delete(receiptId);
      }
    }
  }

  #purgeExpired(current: number): void {
    for (const [id, entry] of this.#entries) {
      if (current > entry.expiresAt && entry.lockedBy === undefined) {
        this.#entries.delete(id);
      }
    }
  }
}
