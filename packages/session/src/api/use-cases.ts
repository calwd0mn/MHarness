import type { SessionHandle, SessionPersistence } from "../persistence.ts";
import type { SessionProjectionStore } from "../projection.ts";
import type { SessionHeader } from "../session.ts";
import type { RawSessionHistory } from "./raw-history.ts";

export interface CreatePersistedSessionOptions {
  /** 句柄释放失败的记录入口。 */
  readonly reportCloseError?: (error: unknown) => void;
  /** 可选的目录投影存储；空会话头提交成功后尽力写入初始空白投影。 */
  readonly projectionStore?: SessionProjectionStore;
  /** 初始目录投影写入失败的诊断回调，不阻断会话创建。 */
  readonly onProjectionError?: (error: unknown) => void;
}

export type SessionCreationResult =
  | { status: "committed" }
  | { status: "failed"; error: unknown };

const defaultReportCloseError = (error: unknown): void => {
  console.error("关闭新会话句柄失败", error);
};

const defaultOnProjectionError = (error: unknown): void => {
  console.error("写入初始会话目录投影失败", error);
};

/**
 * 提交空会话头，提交成功后尽力写入初始空白目录投影并隔离关闭错误。
 * @param persistence - 拥有会话存储的服务。
 * @param header - 新会话身份和创建时间。
 * @param optionsOrReportCloseError - 关闭错误回调，或包含投影存储与错误回调的配置对象。
 * @returns 空会话头提交成功时返回 committed，准备或提交失败时返回 failed。
 */
export async function createPersistedSession(
  persistence: SessionPersistence,
  header: SessionHeader,
  optionsOrReportCloseError?: ((error: unknown) => void) | CreatePersistedSessionOptions,
): Promise<SessionCreationResult> {
  const options: CreatePersistedSessionOptions = typeof optionsOrReportCloseError === "function"
    ? { reportCloseError: optionsOrReportCloseError }
    : (optionsOrReportCloseError ?? {});
  const reportCloseError = options.reportCloseError ?? defaultReportCloseError;
  const onProjectionError = options.onProjectionError ?? defaultOnProjectionError;

  let handle: SessionHandle;
  try {
    handle = await persistence.create(header);
  } catch (error) {
    return { status: "failed", error };
  }

  try {
    try {
      await handle.flush();
    } catch (error) {
      return { status: "failed", error };
    }

    if (options.projectionStore) {
      try {
        await options.projectionStore.put({
          sessionId: header.sessionId,
          eventCount: 0,
          inheritedEventCount: 0,
          metadata: { blank: true, lastPromptAt: null },
        });
      } catch (error) {
        try {
          onProjectionError(error);
        } catch (reportingError) {
          console.error("报告初始会话目录投影错误失败", reportingError);
        }
      }
    }
    return { status: "committed" };
  } finally {
    try {
      await handle.close();
    } catch (error) {
      try {
        reportCloseError(error);
      } catch (reportingError) {
        console.error("报告新会话句柄关闭错误失败", reportingError);
      }
    }
  }
}

/**
 * 读取指定会话的一致已提交历史，不排空在线写入缓冲。
 * @param persistence - 拥有会话存储的服务。
 * @param sessionId - 会话标识。
 * @returns 已提交完整前缀，不存在时为 undefined；读取结束后关闭句柄。
 * @throws 打开、读取或关闭失败时拒绝。
 */
export async function readPersistedSessionHistory(persistence: SessionPersistence, sessionId: string): Promise<RawSessionHistory | undefined> {
  const handle = await persistence.open(sessionId, "read");
  if (!handle) return undefined;
  try {
    const events = await handle.read();
    return { sessionId: handle.id, inheritedEventCount: handle.inheritedEventCount, cursor: events.length - 1,
      records: events.map((event) => ({ type: "event", event })) };
  } finally { await handle.close(); }
}
