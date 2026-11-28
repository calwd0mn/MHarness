import type { RawSessionHistory } from "@mharness/session/contracts";
import { projectInterruptedSession, type SessionPersistence } from "@mharness/session/server";

const defaultCapacity = 32;

/**
 * 按 `(sessionId, revision)` 键控的有界 LRU 冷观察缓存。
 * 仅在只读冷 follow 路径上返回附带确定性中断收尾事件的 `RawSessionHistory`，不写入数据库也不加载 Agent。
 */
export class ColdFollowCache {
  readonly #capacity: number;
  readonly #entries = new Map<string, RawSessionHistory>();

  /** @param capacity - 缓存最大条目数，默认为 32。 */
  constructor(capacity = defaultCapacity) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError("冷观察缓存容量必须是正整数");
    }
    this.#capacity = capacity;
  }

  /**
   * 读取未加载会话的确定性只读投影快照；命中同 `(sessionId, revision)` 时直接复用缓存。
   * 若 `stat` 与 `read` 之间发生并发写入导致读取长度与 `stat.eventCount` 不一致，则跳过缓存以防旧 revision 污染。
   * @param persistence - 只读查询所需的持久化存储。
   * @param sessionId - 目标会话标识。
   * @returns 附带确定性中断收尾事件的只读快照；会话不存在时返回 undefined。
   */
  async read(
    persistence: Pick<SessionPersistence, "stat" | "open">,
    sessionId: string,
  ): Promise<RawSessionHistory | undefined> {
    const stat = await persistence.stat(sessionId);
    if (!stat) return undefined;

    const key = JSON.stringify([sessionId, stat.revision]);
    const cached = this.#entries.get(key);
    if (cached) {
      this.#entries.delete(key);
      this.#entries.set(key, cached);
      return cached;
    }

    const handle = await persistence.open(sessionId, "read");
    if (!handle) return undefined;

    try {
      const { session, cursor: physicalCursor } = await projectInterruptedSession(handle);
      const events = session.snapshot().events;
      const records = Object.freeze(events.map((event) => Object.freeze({ type: "event" as const, event })));
      const history: RawSessionHistory = Object.freeze({
        sessionId: handle.id,
        inheritedEventCount: handle.inheritedEventCount,
        cursor: events.length - 1,
        records,
      });
      if (physicalCursor + 1 === stat.eventCount) {
        this.#set(key, history);
      }
      return history;
    } finally {
      await handle.close();
    }
  }

  #set(key: string, value: RawSessionHistory): void {
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    }
    this.#entries.set(key, value);
    while (this.#entries.size > this.#capacity) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }
}
