import type { SessionEvent } from "./events.ts";
import type { SessionHandle } from "./persistence.ts";
import type { Session } from "./session.ts";

const DEFAULT_WRITE_WINDOW_MS = 200;

/** 单轨写入端口：仅依赖底层持久化原语。 */
type WriterPort = Pick<SessionHandle, "append" | "flush" | "read">;

/** 会话写入缓冲配置。 */
export interface SessionWriterOptions {
  /** 写批处理固定窗口毫秒数，默认 200。 */
  readonly writeWindowMs?: number;
  /** 批次确认提交后的通知回调。 */
  readonly onCommitted?: (events: readonly SessionEvent[]) => void;
  /** 后台排空失败时的诊断告警回调，默认输出诊断。 */
  readonly onError?: (error: unknown) => void;
}

/** 把会话新接受的事件按固定窗口串行提交。绑定前的初始前缀由调用方提交。 */
export class SessionWriter {
  readonly #unbind: () => void;
  readonly #batches: SessionEvent[][] = [];
  readonly #writeWindowMs: number;
  readonly #onCommitted?: (events: readonly SessionEvent[]) => void;
  readonly #onError: (error: unknown) => void;
  #pending: SessionEvent[][] = [];
  #singles?: SessionEvent[];
  #timer?: ReturnType<typeof setTimeout>;
  #tail = Promise.resolve();
  #closing?: Promise<void>;
  #backgroundQueued = false;
  #paused = false;

  /**
   * 绑定所属会话的追加队列和检查点，已有前缀不进入缓冲。
   * @param session - 已建立初始持久前缀并准备接收新事件的会话。
   * @param port - 同一会话的写入端口，端口的资源仍由调用方管理。
   * @param options - 固定窗口时长、提交回调与后台告警回调。
   * @throws 会话已绑定检查点时抛出。
   */
  constructor(
    private readonly session: Session,
    private readonly port: WriterPort,
    options: SessionWriterOptions = {},
  ) {
    this.#writeWindowMs = options.writeWindowMs ?? DEFAULT_WRITE_WINDOW_MS;
    this.#onCommitted = options.onCommitted;
    this.#onError = options.onError ?? ((error) => console.error("会话后台写入失败", error));
    this.#unbind = session.bindCheckpoint(
      (eventCount) => this.flush(eventCount),
      (events, atomic) => this.#enqueue(events, atomic),
    );
  }

  #report(error: unknown): void {
    try {
      this.#onError(error);
    } catch (reportingError) {
      console.error("会话后台写入告警失败", reportingError);
    }
  }

  /**
   * 立即排空待写记录并执行持久性屏障。先处理已保留的失败批次，再处理后续事件。
   * @param eventCount - 要确认的已接受事件数，默认使用调用开始时的会话前缀。
   * @returns 屏障成功且已提交前缀覆盖目标后兑现。
   * @throws 已开始关闭、写入失败或已提交范围不足时拒绝。
   */
  async flush(eventCount = this.session.seq): Promise<void> {
    if (this.#closing) throw new Error("会话写入器已开始关闭");
    this.#sealWindow();
    await this.#serialize(() => this.#checkpoint(eventCount));
  }

  /**
   * 解除会话绑定并最后排空一次，重复关闭共享本次结果。
   * @returns 已接收的尾部完成持久化后兑现。写入失败时拒绝，调用方仍须释放底层句柄。
   */
  close(): Promise<void> {
    if (!this.#closing) {
      this.#unbind();
      this.#sealWindow();
      const target = this.session.seq;
      this.#closing = this.#serialize(() => this.#checkpoint(target));
    }
    return this.#closing;
  }

  #enqueue(events: readonly SessionEvent[], atomic: boolean): void {
    if (atomic) {
      this.#singles = undefined;
      this.#pending.push([...events]);
    } else {
      if (!this.#singles) {
        this.#singles = [];
        this.#pending.push(this.#singles);
      }
      this.#singles.push(events[0]!);
    }
    this.#startWindow();
  }

  #startWindow(): void {
    if (this.#timer !== undefined || this.#paused || this.#closing || !this.#pending.length) return;
    this.#timer = setTimeout(() => {
      this.#sealWindow();
      this.#scheduleBackground();
    }, this.#writeWindowMs);
  }

  #sealWindow(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    for (const batch of this.#pending) this.#batches.push(batch);
    this.#pending = [];
    this.#singles = undefined;
  }

  #scheduleBackground(): void {
    if (this.#backgroundQueued) return;
    this.#backgroundQueued = true;
    void this.#serialize(async () => {
      this.#backgroundQueued = false;
      if (this.#paused || this.#closing) return;
      try {
        await this.#drainLive();
      } catch (error) {
        this.#pause();
        this.#report(error);
      }
    });
  }

  #serialize(operation: () => Promise<void>): Promise<void> {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => {});
    return result;
  }

  async #drainLive(): Promise<void> {
    for (let batch = this.#batches[0]; batch; batch = this.#batches[0]) {
      await this.#submitLiveBatch(batch);
    }
  }

  async #submitLiveBatch(batch: readonly SessionEvent[]): Promise<void> {
    await this.port.append(batch);
    this.#batches.shift();
    if (this.#onCommitted) {
      try {
        this.#onCommitted(batch);
      } catch (error) {
        this.#report(error);
      }
    }
  }

  async #checkpoint(eventCount: number): Promise<void> {
    try {
      await this.#drainLive();
      await this.port.flush();
      // 空范围也要求起点已提交，检测未入队或绑定前漏写的前缀。
      await this.port.read(eventCount, 0);
    } catch (error) {
      this.#pause();
      throw error;
    }
    this.#paused = false;
    this.#startWindow();
  }

  #pause(): void {
    this.#paused = true;
    this.#sealWindow();
  }
}
