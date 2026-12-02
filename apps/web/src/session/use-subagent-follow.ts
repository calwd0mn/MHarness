import { useEffect, useRef, useState } from "react";
import { localConfig } from "../../../../config/local.ts";
import { FollowController, type FollowState } from "./follow-controller.ts";
import { createStreamFrameScheduler } from "./stream-scheduler.ts";
import { projectTools, type ToolView } from "./tools.ts";
import { hasActiveTurn, messages } from "./view.ts";

const api = localConfig.apiPrefix;
const sessionPath = (id: string) => `${api}/sessions/${encodeURIComponent(id)}`;

const idleState: FollowState = {
  sessionId: null,
  status: "idle",
  records: [],
  inheritedEventCount: 0,
  cursor: -1,
  revision: 0,
  settledNodeIds: {},
  subagents: [],
  subagentApprovals: [],
};

/**
 * 为右侧只读钻取面板按需建立单条子会话 `follow` 订阅。
 * 切换目标子会话或关闭面板时立即在 effect cleanup 中释放调度器与 `EventSource` 连接，
 * 始终最多维持 1 条子连接，且绝不读写 `localStorage` 中的共享恢复提示。
 * @param subagentSessionId - 当前要只读观察的子会话标识；为 `null` 时不建立连接。
 * @returns 子会话实时同步状态、控制器引用、投影消息列表、工具卡片列表与运行态标记。
 */
export function useSubagentFollow(subagentSessionId: string | null) {
  const [state, setState] = useState<FollowState>(idleState);
  const controller = useRef<FollowController | null>(null);

  useEffect(() => {
    if (!subagentSessionId) {
      setState(idleState);
      controller.current = null;
      return;
    }
    const scheduler = createStreamFrameScheduler<FollowState>({
      commit(next) {
        setState(next);
      },
    });
    const instance = new FollowController({
      connect(id, callbacks) {
        const source = new EventSource(`${sessionPath(id)}/follow`);
        source.onmessage = (event) => {
          try {
            callbacks.frame(JSON.parse(event.data) as unknown);
          } catch {
            callbacks.error();
          }
        };
        source.onerror = () => callbacks.error();
        return { close: () => source.close() };
      },
      onState(next, meta) {
        scheduler.push(next, meta?.kind === "chunk" && next.status === "ready" ? "chunk" : "sync");
      },
    });
    controller.current = instance;
    instance.select(subagentSessionId);

    return () => {
      scheduler.dispose();
      instance.dispose();
      controller.current = null;
    };
  }, [subagentSessionId]);

  const matched = subagentSessionId !== null && state.sessionId === subagentSessionId;
  const visibleMessages = matched ? messages(state) : [];
  const tools: ToolView[] = matched ? projectTools(state.records) : [];
  const isRunning = matched && state.status === "ready" && hasActiveTurn(state.records, state.inheritedEventCount);

  return { state, controller, visibleMessages, tools, isRunning };
}
