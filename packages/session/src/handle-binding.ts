import type { SessionEvent } from "./events.ts";
import type { SessionAccess, SessionHandle, SessionHandleBindOptions } from "./persistence.ts";
import { SessionProjectionCoordinator } from "./projection-coordinator.ts";
import type { Session, SessionHeader } from "./session.ts";

/**
 * 内聚实现 Commit-Before-Publish 提交绑定与非阻塞目录投影节流的会话句柄基类。
 * 具体持久化后端（内存、SQLite、PostgreSQL 等）只需实现 4 个确定性、无定时器的底层存储原语。
 */
export abstract class ManagedSessionHandle implements SessionHandle {
  readonly id: string;
  readonly header: SessionHeader;
  readonly access: SessionAccess;
  readonly inheritedEventCount: number;

  #bound = false;
  #session?: Session;
  #coordinator?: SessionProjectionCoordinator;
  #onProjectionError?: (error: unknown) => void;
  readonly #activeCommits = new Set<Promise<void>>();
  #closing?: Promise<void>;
  #closed = false;

  constructor(header: SessionHeader, access: SessionAccess, inheritedEventCount: number) {
    this.id = header.sessionId;
    this.header = header;
    this.access = access;
    this.inheritedEventCount = inheritedEventCount;
  }

  /** 当前是否处于已绑定活动 Session 的活跃状态。 */
  protected get isBound(): boolean {
    return this.#bound && !this.#closed;
  }

  protected abstract readCommitted(offset?: number, length?: number): Promise<readonly SessionEvent[]>;
  protected abstract appendCommitted(events: readonly SessionEvent[]): Promise<void>;
  protected abstract flushCommitted(): Promise<void>;
  protected abstract closeUnderlying(): Promise<void>;

  bind(session: Session, options?: SessionHandleBindOptions): void {
    if (this.access !== "write") {
      throw new Error("只读会话句柄不能绑定提交器");
    }
    if (this.#closed || this.#closing) {
      throw new Error("会话句柄已关闭，不能绑定");
    }
    if (this.#bound) {
      throw new Error("会话句柄已绑定");
    }
    if (session.header.sessionId !== this.id || session.inheritedEventCount !== this.inheritedEventCount) {
      throw new Error("会话身份或继承计数与句柄不匹配");
    }

    const coordinator = options?.projectionStore
      ? new SessionProjectionCoordinator({
          sessionId: this.id,
          inheritedEventCount: this.inheritedEventCount,
          initialMetadata: session.listMetadata,
          initialEventCount: session.seq,
          store: options.projectionStore,
          onError: options.onProjectionError,
          eventThreshold: options.projectionEventThreshold,
          timeThresholdMs: options.projectionTimeThresholdMs,
        })
      : undefined;

    // 绑定失败时保持 #bound / #coordinator 干净；不保留解绑函数以保证关闭后继续 fail-closed 拒绝写入。
    session.bindCommitter({
      commit: (events) => this.#commitFromSession(events),
    });

    this.#bound = true;
    this.#session = session;
    this.#coordinator = coordinator;
    this.#onProjectionError = options?.onProjectionError;

    if (coordinator && options?.initialCommit === true) {
      coordinator.recordInitialCommit(session.seq, session.listMetadata);
    }
  }

  #commitFromSession(events: readonly SessionEvent[]): Promise<void> {
    if (this.#closed || this.#closing) {
      return Promise.reject(new Error("会话句柄已关闭"));
    }
    const coordinator = this.#coordinator;
    // 在同一在途 Promise 内覆盖落盘与目录投影登记，确保 close() 排空后 flushAndClose() 不会遗漏尾批。
    const pending = (async () => {
      await this.appendCommitted(events);
      if (coordinator) {
        try {
          coordinator.recordCommitted(events);
        } catch (error) {
          this.#onProjectionError?.(error);
        }
      }
    })();
    this.#activeCommits.add(pending);
    void pending.finally(() => { this.#activeCommits.delete(pending); }).catch(() => {});
    return pending;
  }

  read(offset?: number, length?: number): Promise<readonly SessionEvent[]> {
    if (this.#closed) {
      return Promise.reject(new Error("会话句柄已关闭"));
    }
    return this.readCommitted(offset, length);
  }

  append(events: readonly SessionEvent[]): Promise<void> {
    if (this.#closed) {
      return Promise.reject(new Error("会话句柄已关闭"));
    }
    if (this.access !== "write") {
      return Promise.reject(new Error("只读会话句柄不能写入"));
    }
    if (this.#bound) {
      return Promise.reject(new Error("已绑定的会话句柄请通过 Session 提交事件"));
    }
    return this.appendCommitted(events);
  }

  async flush(): Promise<void> {
    if (this.#closed) {
      throw new Error("会话句柄已关闭");
    }
    if (this.access !== "write") {
      throw new Error("只读会话句柄不能刷盘");
    }
    if (this.#bound) {
      // 同时排空已进入 Session 串行队列的微任务与正在落盘的 #activeCommits，避免连续 commit 后 flush 提前返回。
      while (true) {
        const pendingTail = this.#session?.waitForPendingCommits();
        const active = [...this.#activeCommits];
        if (pendingTail) await pendingTail;
        if (active.length > 0) await Promise.allSettled(active);
        if (this.#activeCommits.size === 0) break;
      }
      if (this.#closed) {
        throw new Error("会话句柄已关闭");
      }
    }
    await this.flushCommitted();
  }

  close(): Promise<void> {
    if (!this.#closing) {
      this.#closing = this.#performClose();
    }
    return this.#closing;
  }

  async #performClose(): Promise<void> {
    const coordinator = this.#coordinator;
    this.#coordinator = undefined;
    this.#session = undefined;
    this.#bound = false;
    this.#closed = true;

    let drainError: unknown;
    let hasDrainError = false;
    try {
      if (this.#activeCommits.size > 0) {
        const results = await Promise.allSettled([...this.#activeCommits]);
        for (const result of results) {
          if (result.status === "rejected" && !hasDrainError) {
            drainError = result.reason;
            hasDrainError = true;
          }
        }
      }
      if (coordinator) {
        await coordinator.flushAndClose();
      }
    } finally {
      await this.closeUnderlying();
    }
    if (hasDrainError) {
      throw drainError;
    }
  }
}
