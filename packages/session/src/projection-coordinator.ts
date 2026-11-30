import type { SessionEvent } from "./events.ts";
import { projectListMetadata } from "./list-metadata.ts";
import type { SessionListMetadata, SessionProjectionRecord, SessionProjectionStore } from "./projection.ts";

const DEFAULT_EVENT_THRESHOLD = 200;
const DEFAULT_TIME_THRESHOLD_MS = 5000;

/** 非阻塞目录投影节流协调器配置。 */
export interface SessionProjectionCoordinatorOptions {
  readonly sessionId: string;
  readonly inheritedEventCount: number;
  readonly initialMetadata: SessionListMetadata;
  readonly initialEventCount: number;
  readonly store: SessionProjectionStore;
  readonly onError?: (error: unknown) => void;
  readonly eventThreshold?: number;
  readonly timeThresholdMs?: number;
}

/**
 * 独立于权威事件提交的非阻塞目录投影节流协调器。
 * 仅在初始提交、turn/end、累计已提交事件数阈值、时间阈值或写句柄关闭时串行保存目录投影；
 * 投影写入错误完全隔离，仅经由 onError 报告，不阻断权威写入、flush 或 close。
 */
export class SessionProjectionCoordinator {
  readonly #sessionId: string;
  readonly #inheritedEventCount: number;
  readonly #store: SessionProjectionStore;
  readonly #onError: (error: unknown) => void;
  readonly #eventThreshold: number;
  readonly #timeThresholdMs: number;
  #metadata: SessionListMetadata;
  #committedEventCount: number;
  #persistedEventCount: number;
  #needsInitialSave = false;
  #timer?: ReturnType<typeof setTimeout>;
  #tail = Promise.resolve();
  #closed = false;

  constructor(options: SessionProjectionCoordinatorOptions) {
    this.#sessionId = options.sessionId;
    this.#inheritedEventCount = options.inheritedEventCount;
    this.#metadata = { ...options.initialMetadata };
    this.#committedEventCount = options.initialEventCount;
    this.#persistedEventCount = options.initialEventCount;
    this.#store = options.store;
    this.#onError = options.onError ?? ((error) => console.error("会话目录投影写入失败", error));
    this.#eventThreshold = options.eventThreshold ?? DEFAULT_EVENT_THRESHOLD;
    this.#timeThresholdMs = options.timeThresholdMs ?? DEFAULT_TIME_THRESHOLD_MS;
  }

  /** 记录初始已提交前缀（如空会话或分支首次提交）并立即触发一次非阻塞投影保存。 */
  recordInitialCommit(eventCount: number, metadata: SessionListMetadata): void {
    if (this.#closed) return;
    this.#committedEventCount = eventCount;
    this.#metadata = { ...metadata };
    this.#needsInitialSave = true;
    this.#clearTimer();
    this.#scheduleSave();
  }

  /** 记录已提交事件批次，折叠目录元数据并按节流策略决定立即或延迟保存。 */
  recordCommitted(events: readonly SessionEvent[]): void {
    if (this.#closed || events.length === 0) return;
    let hasTurnEnd = false;
    for (const event of events) {
      this.#metadata = projectListMetadata(this.#metadata, event, this.#inheritedEventCount);
      if (event.type === "turn/end") hasTurnEnd = true;
    }
    this.#committedEventCount += events.length;

    if (hasTurnEnd || this.#committedEventCount - this.#persistedEventCount >= this.#eventThreshold) {
      this.#clearTimer();
      this.#scheduleSave();
    } else if (this.#timer === undefined) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        if (!this.#closed && (this.#committedEventCount > this.#persistedEventCount || this.#needsInitialSave)) {
          this.#scheduleSave();
        }
      }, this.#timeThresholdMs);
    }
  }

  /** 关闭协调器：取消定时器，等待在途保存完成后，若仍有未成功保存的已提交前缀则尽最大努力保存一次，绝不抛错。 */
  async flushAndClose(): Promise<void> {
    this.#closed = true;
    this.#clearTimer();
    await this.#tail;
    if (this.#committedEventCount > this.#persistedEventCount || this.#needsInitialSave) {
      this.#scheduleSave();
      await this.#tail;
    }
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  #scheduleSave(): void {
    const targetEventCount = this.#committedEventCount;
    const record: SessionProjectionRecord = {
      sessionId: this.#sessionId,
      eventCount: targetEventCount,
      inheritedEventCount: this.#inheritedEventCount,
      metadata: { ...this.#metadata },
    };
    this.#tail = this.#tail.then(async () => {
      try {
        await this.#store.put(record);
        this.#persistedEventCount = Math.max(this.#persistedEventCount, targetEventCount);
        this.#needsInitialSave = false;
      } catch (error) {
        this.#report(error);
      }
    });
  }

  #report(error: unknown): void {
    try {
      this.#onError(error);
    } catch (reportingError) {
      console.error("会话目录投影告警失败", reportingError);
    }
  }
}
