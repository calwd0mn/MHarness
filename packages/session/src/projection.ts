/** 会话事件前缀派生的目录元数据。 */
export interface SessionListMetadata {
  readonly blank: boolean;
  readonly lastPromptAt: number | null;
}

/** 绑定会话及其已提交事件前缀的目录投影记录。 */
export interface SessionProjectionRecord {
  readonly sessionId: string;
  readonly eventCount: number;
  readonly inheritedEventCount: number;
  readonly metadata: SessionListMetadata;
}

/** 独立于核心事件存储的通用会话目录投影存储契约。 */
export abstract class SessionProjectionStore {
  /** 读取单个会话的已保存目录投影；不存在时返回 undefined。 */
  abstract get(sessionId: string): Promise<SessionProjectionRecord | undefined>;

  /** 读取当前全部已保存目录投影，以 sessionId 为键。 */
  abstract list(): Promise<ReadonlyMap<string, SessionProjectionRecord>>;

  /** 保存或覆盖单个会话的目录投影。 */
  abstract put(record: SessionProjectionRecord): Promise<void>;
}
