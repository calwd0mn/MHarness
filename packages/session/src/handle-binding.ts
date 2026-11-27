import type { SessionEvent } from "./events.ts";
import type { SessionAccess, SessionHandle, SessionHandleBindOptions } from "./persistence.ts";
import { SessionProjectionCoordinator } from "./projection-coordinator.ts";
import type { Session, SessionHeader } from "./session.ts";
import { SessionWriter } from "./writer.ts";

/**
 * 内聚实现写缓冲与非阻塞目录投影节流的会话句柄基类。
 * 具体持久化后端（内存、SQLite、PostgreSQL 等）只需实现 4 个确定性、无定时器的底层存储原语。
 */
export abstract class ManagedSessionHandle implements SessionHandle {
  readonly id: string;
  readonly header: SessionHeader;
  readonly access: SessionAccess;
  readonly inheritedEventCount: number;

  #writer?: SessionWriter;
  #coordinator?: SessionProjectionCoordinator;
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
    return this.#writer !== undefined && !this.#closed;
  }

  protected abstract readCommitted(offset?: number, length?: number): Promise<readonly SessionEvent[]>;
  protected abstract appendCommitted(events: readonly SessionEvent[]): Promise<void>;
  protected abstract flushCommitted(): Promise<void>;
  protected abstract closeUnderlying(): Promise<void>;

  bind(session: Session, options?: SessionHandleBindOptions): void {
    if (this.access !== "write") {
      throw new Error("只读会话句柄不能绑定写入器");
    }
    if (this.#closed || this.#closing) {
      throw new Error("会话句柄已关闭，不能绑定");
    }
    if (this.#writer) {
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

    // SessionWriter 必须调用受保护的底层原语（尤其是 flushCommitted），绝不能回调公开 this.flush() 以避免重入死锁。
    const writer = new SessionWriter(
      session,
      {
        read: (offset, length) => this.readCommitted(offset, length),
        append: (events) => this.appendCommitted(events),
        flush: () => this.flushCommitted(),
      },
      {
        writeWindowMs: options?.writeWindowMs,
        onError: options?.onError,
        onCommitted: coordinator ? (batch) => coordinator.recordCommitted(batch) : undefined,
      },
    );

    this.#coordinator = coordinator;
    this.#writer = writer;

    if (coordinator && options?.initialCommit === true) {
      coordinator.recordInitialCommit(session.seq, session.listMetadata);
    }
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
    if (this.#writer) {
      return Promise.reject(new Error("已绑定的会话句柄请通过 Session 追加事件"));
    }
    return this.appendCommitted(events);
  }

  flush(): Promise<void> {
    if (this.#closed) {
      return Promise.reject(new Error("会话句柄已关闭"));
    }
    if (this.access !== "write") {
      return Promise.reject(new Error("只读会话句柄不能刷盘"));
    }
    if (this.#writer) {
      return this.#writer.flush();
    }
    return this.flushCommitted();
  }

  close(): Promise<void> {
    if (!this.#closing) {
      this.#closing = this.#performClose();
    }
    return this.#closing;
  }

  async #performClose(): Promise<void> {
    const writer = this.#writer;
    const coordinator = this.#coordinator;
    this.#writer = undefined;
    this.#coordinator = undefined;
    this.#closed = true;

    let drainError: unknown;
    let hasDrainError = false;
    try {
      if (writer) {
        try {
          await writer.close();
        } catch (error) {
          drainError = error;
          hasDrainError = true;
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
