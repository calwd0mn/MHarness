import { type KeyboardEvent } from "react";
import type { ApprovalOutcome } from "../../session/approval.ts";
import type { useApprovals } from "../../session/use-approvals.ts";
import { selectPendingApprovals, type ToolView } from "../../session/tools.ts";
import { Button } from "../../components/ui/Button.tsx";
import { StateDot } from "../../components/ui/StateDot.tsx";
import styles from "./ApprovalDock.module.css";

type ApprovalDockProps = {
  tools: readonly ToolView[];
  sessionId: string | null;
  enabled: boolean;
  approvals: ReturnType<typeof useApprovals>;
};

/** 底部审批瀑布流停靠面板，位于消息流与输入框之间，按序展示当前会话未决待审批项。
 * @param props - 当前会话工具视图、会话 ID、交互开关及跨切换审批请求状态。
 * @returns 无活跃待审批时返回 null；多并发时展示 1 / N 计数并逐项切出。
 */
export function ApprovalDock({ tools, sessionId, enabled, approvals }: ApprovalDockProps) {
  const pending = selectPendingApprovals(tools, sessionId, approvals.get);
  const current = pending[0];
  if (!current || !sessionId || !current.approval || !current.operationId) return null;

  const approval = current.approval;
  const operationId = current.operationId;
  const request = approvals.get(sessionId, approval.id, operationId);
  const pendingReq = request?.kind === "pending";
  const uncertain = request?.kind === "unknown" ? request.outcome : undefined;

  function submit(outcome: ApprovalOutcome) {
    if (!enabled || pendingReq || (uncertain && uncertain !== outcome)) return;
    void approvals.submit(sessionId!, approval.id, operationId, outcome);
  }

  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229 ||
      event.target !== event.currentTarget
    ) {
      return;
    }
    if (event.key === "Enter" || event.key === "Escape") {
      event.preventDefault();
      submit(event.key === "Enter" ? "allowed-once" : "rejected");
    }
  }

  return (
    <section
      className={"approval-dock " + styles.dock}
      tabIndex={0}
      role="region"
      aria-label="审批详情"
      onKeyDown={keyboard}
    >
      <div className={styles.bar}>
        <div className={styles.barTitle}>
          <StateDot state="warning" label="等待审批" />
          <span className={styles.heading}>等待审批</span>
          <strong className={styles.toolName}>{current.name}</strong>
          {current.version && <span className={styles.version}>{current.version}</span>}
        </div>
        {pending.length > 1 && <span className={styles.counter}>{`1 / ${pending.length}`}</span>}
      </div>
      <div className={styles.body}>
        <p className={styles.reason}>审批原因：{approval.reason}</p>
        {current.validatedArgs !== undefined && (
          <pre className={styles.args}>{JSON.stringify(current.validatedArgs, null, 2)}</pre>
        )}
        <div className={styles.footer}>
          <p role="status" className={styles.status}>
            {pendingReq ? "正在提交" : uncertain ? "结果未知，请重试相同决定" : enabled ? "等待审批" : "等待同步"}
          </p>
          <div className={styles.actions}>
            <Button
              className={styles.reject}
              disabled={!enabled || pendingReq || uncertain === "allowed-once"}
              onClick={() => submit("rejected")}
            >
              拒绝
            </Button>
            <Button
              className={styles.allow}
              disabled={!enabled || pendingReq || uncertain === "rejected"}
              onClick={() => submit("allowed-once")}
            >
              单次允许
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
