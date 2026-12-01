import type { SessionEvent } from "./events.ts";
import type { SessionProjectionStore } from "./projection.ts";
import type { Session, SessionHeader } from "./session.ts";

/** 只读访问不争夺写入权；写访问持有会话生命周期内唯一的写入权。 */
export type SessionAccess = "read" | "write";

/** 准备新会话写句柄时使用的继承信息和取消信号。 */
export interface SessionPersistenceCreateOptions {
  /** 当前会话继承的事件数，省略时为 0；不包含子会话自己的 seed 标记。 */
  readonly inheritedEventCount?: number;
  /** 取消取得写句柄的过程，不取消取得句柄后的写入或关闭。 */
  readonly signal?: AbortSignal;
}

/** 所有权竞争的范围及可选会话标识，可与其他存储错误区分。 */
export class OwnershipConflictError extends Error {
  constructor(readonly scope: "instance" | "session", readonly sessionId?: string) {
    super(scope === "instance" ? "存储实例已被占用" : `会话写入权已被占用: ${sessionId}`);
    this.name = "OwnershipConflictError";
  }
}

/** 一次查询中已提交的会话元数据，不包含尚在准备的 header。 */
export interface SessionPersistenceSnapshot {
  readonly header: SessionHeader;
  /** 当前会话自身继承的事件数。 */
  readonly inheritedEventCount: number;
  /** 已提交事件总数，包含继承事件和 seed 标记。 */
  readonly eventCount: number;
  /** 与事件前缀演进同步的确定性修订标记，用于目录投影新鲜度判定。 */
  readonly revision: string;
}

/** 将写句柄绑定到活动 Session 时的目录投影配置。 */
export interface SessionHandleBindOptions {
  /** 可选的目录投影存储；提供时按节流策略非阻塞推进检查点。 */
  readonly projectionStore?: SessionProjectionStore;
  /** 目录投影写入失败时的诊断告警回调，不阻断权威写入。 */
  readonly onProjectionError?: (error: unknown) => void;
  /** 是否在绑定时立即为当前已提交前缀（如分支首次提交）触发一次初始目录投影保存。 */
  readonly initialCommit?: boolean;
  /** 目录投影累计已提交事件阈值，默认 200。 */
  readonly projectionEventThreshold?: number;
  /** 目录投影最大未保存等待毫秒数，默认 5000。 */
  readonly projectionTimeThresholdMs?: number;
}

/** 绑定单个会话的持久化访问；持有者负责关闭句柄。 */
export interface SessionHandle {
  readonly id: string;
  readonly header: SessionHeader;
  readonly access: SessionAccess;
  readonly inheritedEventCount: number;

  /**
   * 将当前写句柄绑定到活动 Session，接管其 Commit-Before-Publish 提交与非阻塞目录投影节流。
   * 仅允许对未关闭、未绑定的写句柄调用一次。
   */
  bind(session: Session, options?: SessionHandleBindOptions): void;

  /**
   * 读取同一截点的已提交前缀。
   * @param offset - 起始位置，默认为 0；必须是非负安全整数且不超过该截点的事件数。
   * @param length - 读取数量，省略时读到截点末尾；必须是非负安全整数且完整区间已提交。
   * @returns 指定范围内的已提交事件；末尾位置配合零长度返回空数组。
   * @throws 参数无效、范围未覆盖、记录无效或句柄已关闭时拒绝。
   */
  read(offset?: number, length?: number): Promise<readonly SessionEvent[]>;

  /**
   * 原子提交连续事件批次；首次非空批次同时提交准备中的 header 和继承数。
   * @param events - 从当前已提交前缀末尾连续排列的完整批次。初始空会话应通过 flush 提交。
   * @returns 整批提交得到确认后兑现。
   * @throws 只读、已关闭、已绑定 Session、批次无效或持久化失败时拒绝。
   */
  append(events: readonly SessionEvent[]): Promise<void>;

  /**
   * 执行持久性屏障；对准备中的普通空会话显式调用时提交空 header。分支通过首次非空批次提交。
   * 绑定 Session 后会先等待当前在途提交完成再执行底层存储屏障。
   * @returns 屏障成功后兑现，不保证操作系统已将数据刷至物理介质。
   * @throws 只读、已关闭、分支尚未提交首批或持久化失败时拒绝。
   */
  flush(): Promise<void>;

  /**
   * 关闭句柄并释放其资源；已绑定的写句柄会立即拒绝新提交、等待当前在途提交完成并冲刷关闭目录投影，准备中的句柄只释放资源和写入权。
   * 关闭不可取消且幂等；在途提交失败时仍尝试释放写入权并报告错误，关闭后其他操作均拒绝。
   * @returns 资源和写入权释放后兑现；在途提交或释放失败时拒绝。
   */
  close(): Promise<void>;
}

/** 会话持久化服务；实现负责写入所有权与已提交事件视图。 */
export abstract class SessionPersistence {
  /**
   * 校验标识并取得写入权，准备 header 和继承数；普通查询在首次提交前不可见。
   * @param header - 新会话元数据。
   * @param options - 继承数与取得写句柄期间的取消信号。
   * @returns 由调用方负责关闭的写句柄。
   * @throws 标识无效、所有权冲突（OwnershipConflictError）或取得句柄被取消时拒绝。
   */
  abstract create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle>;

  /**
   * 打开已提交会话；写访问取得唯一写入权，已有写入者时仍允许只读打开。
   * @param sessionId - 会话标识。
   * @param access - 所需访问模式。
   * @returns 未找到已提交会话时为 undefined，否则为由调用方关闭的句柄。
   * @throws 标识无效或写入权冲突（OwnershipConflictError）时拒绝。
   */
  abstract open(sessionId: string, access: SessionAccess): Promise<SessionHandle | undefined>;

  /**
   * 查询一个会话的已提交元数据和事件总数，无需读取事件正文。
   * @param sessionId - 会话标识。
   * @returns 已提交元数据；不存在或尚在准备时为 undefined。
   * @throws 标识无效时拒绝。
   */
  abstract stat(sessionId: string): Promise<SessionPersistenceSnapshot | undefined>;

  /** @returns 所有已提交会话的元数据，不包含尚在准备的会话。 */
  abstract list(): Promise<readonly SessionPersistenceSnapshot[]>;

  /**
   * 按父会话标识查询其直接派生的已提交子会话元数据，按 `(createdAt ASC, sessionId ASC)` 排序。
   * 仅返回 `kind === "subagent"` 且 `parentSessionId` 匹配的已提交会话，不包含普通根会话、分支会话及准备中的子会话。
   * @param parentSessionId - 直接父会话标识。
   * @returns 匹配的直接子会话元数据快照数组。
   * @throws `parentSessionId` 无效时拒绝。
   */
  abstract listChildren(parentSessionId: string): Promise<readonly SessionPersistenceSnapshot[]>;

  /**
   * 捕获调用时的活跃已绑定写句柄，逐个等待在途提交完成并执行持久性屏障，不提交准备中的句柄。
   * 单个句柄失败后继续处理其余句柄，最终以 AggregateError 汇总失败；每项保留会话标识和原错误。
   * @returns 所有选定句柄成功完成后兑现。
   */
  abstract flush(): Promise<void>;
}
