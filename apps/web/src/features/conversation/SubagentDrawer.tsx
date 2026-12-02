import type { SubagentSummary } from "@mharness/session/contracts";
import { Button } from "../../components/ui/Button.tsx";
import { StateDot } from "../../components/ui/StateDot.tsx";
import { formatSubagentProfile, resolveSubagentDisplayStatus } from "../../session/tools.ts";
import type { useApprovals } from "../../session/use-approvals.ts";
import { useSubagentFollow } from "../../session/use-subagent-follow.ts";
import type { LightboxImage } from "./AttachmentViews.tsx";
import { MessageStream } from "./ConversationView.tsx";
import { SubagentReadOnlyComposer } from "./SubagentReadOnlyComposer.tsx";
import styles from "./SubagentDrawer.module.css";

export interface SubagentDrawerProps {
  /** 要只读观察的目标子会话标识。 */
  readonly subagentSessionId: string;
  /** 来自父会话聚合摘要的元数据；冷态或尚未匹配时可省略。 */
  readonly summary?: SubagentSummary;
  /** 页面审批状态容器，供子会话内工具卡片展示状态。 */
  readonly approvals: Pick<ReturnType<typeof useApprovals>, "get">;
  /** 关闭右侧面板回调。 */
  readonly onClose: () => void;
  /** 图片预览回调。 */
  readonly onPreviewImage?: (image: LightboxImage) => void;
}

/**
 * 右侧单连接只读子 Agent 钻取面板。
 * 内部通过 `useSubagentFollow` 按需订阅目标子会话 `/follow`，复用 `MessageStream readOnly={true}` 与 `SubagentReadOnlyComposer`。
 */
export function SubagentDrawer({
  subagentSessionId,
  summary,
  approvals,
  onClose,
  onPreviewImage,
}: SubagentDrawerProps) {
  const { state, controller, visibleMessages, tools, isRunning } = useSubagentFollow(subagentSessionId);
  const matched = state.sessionId === subagentSessionId;
  const displayStatus = summary ? resolveSubagentDisplayStatus(summary.status) : undefined;

  return (
    <aside
      className={styles.drawer}
      data-subagent-drawer={subagentSessionId}
      aria-label="子 Agent 只读面板"
    >
      <header className={styles.header}>
        <div className={styles.headerInfo}>
          <div className={styles.titleRow}>
            {displayStatus && <StateDot state={displayStatus.state} label={displayStatus.label} />}
            {summary && <span className={styles.badge}>{formatSubagentProfile(summary.profile)}</span>}
            <h3 className={styles.title}>{summary?.title ?? "子 Agent"}</h3>
          </div>
          <div className={styles.meta}>
            <span>
              {!matched || state.status === "syncing" || state.status === "idle"
                ? "正在同步"
                : state.status === "failed"
                  ? "同步失败"
                  : (displayStatus?.label ?? "只读")}
            </span>
            {summary && <span>{`${summary.stepsUsed} 步`}</span>}
          </div>
        </div>
        <Button
          type="button"
          className={styles.close}
          aria-label="关闭子 Agent 面板"
          onClick={onClose}
        >
          关闭
        </Button>
      </header>
      <div className={styles.body}>
        <MessageStream
          readOnly={true}
          selected={subagentSessionId}
          state={state}
          controller={controller}
          visibleMessages={visibleMessages}
          tools={tools}
          approvals={approvals}
          isTurnRunning={isRunning}
          onPreviewImage={onPreviewImage}
        />
      </div>
      <SubagentReadOnlyComposer />
    </aside>
  );
}
