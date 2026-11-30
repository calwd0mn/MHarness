import type { SessionEvent } from "./events.ts";

/** 会话事件前缀上的目录投影。 */
export interface ListProjection {
  readonly blank: boolean;
  readonly lastPromptAt: number | null;
}

/**
 * 判断事件是否代表本会话首次受理某条普通输入，与编辑、引导或继承事件区分。
 * @param event - 已分配会话内序号的事件。
 * @param inheritedEventCount - 该会话的继承前缀长度。
 * @returns 该事件是否应作为普通入队推进目录。
 */
export function isOwnInboxEnqueue(event: SessionEvent, inheritedEventCount: number): boolean {
  return event.seq >= inheritedEventCount && event.type === "agent/inbox/spliced" && event.data.kind === "enqueue";
}

/** 将事件应用到目录投影，自有普通入队及真实用户消息的活动时间保持单调。 */
export function projectListMetadata(current: ListProjection, event: SessionEvent, inheritedEventCount: number): ListProjection {
  const enqueue = isOwnInboxEnqueue(event, inheritedEventCount);
  return {
    blank: current.blank && event.type !== "turn/start" && !enqueue,
    lastPromptAt: enqueue || (event.type === "user/message" && event.data.source.kind === "user")
      ? Math.max(current.lastPromptAt ?? 0, event.time) : current.lastPromptAt,
  };
}
