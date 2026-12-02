import { type KeyboardEvent } from "react";
import type { SubagentPendingApproval } from "@mharness/session/contracts";
import type { ApprovalOutcome } from "../../session/approval.ts";
import type { useApprovals } from "../../session/use-approvals.ts";
import {
  formatSubagentProfile,
  selectDockApprovals,
  type ToolView,
} from "../../session/tools.ts";
import { Button } from "../../components/ui/Button.tsx";
import { StateDot } from "../../components/ui/StateDot.tsx";
import styles from "./ApprovalDock.module.css";

type ApprovalDockProps = {
  tools: readonly ToolView[];
  sessionId: string | null;
  enabled: boolean;
  approvals: Pick<ReturnType<typeof useApprovals>, "get" | "submit">;
  /** 父会话聚合的活跃子会话未决审批列表，默认为空数组以兼容单会话调用。 */
  subagentApprovals?: readonly SubagentPendingApproval[];
};

/** 底部审批瀑布流停靠面板，位于消息流与输入框之间，按序展示当前父会话与活跃子会话的未决待审批项。
 * @param props - 当前会话工具视图、会话 ID、交互开关、跨切换审批请求状态及可选子会话未决审批列表。
 * @returns 无活跃待审批时返回 null；多并发时展示 1 / N 计数并逐项切出，子会话项标注来源并将答复直发对应子会话端点。
 */
export function ApprovalDock({
  tools,
  sessionId,
  enabled,
  approvals,
  subagentApprovals = [],
}: ApprovalDockProps) {
  const pending = selectDockApprovals(tools, sessionId, subagentApprovals, approvals.get);
  const current = pending[0];
  if (!current || !sessionId) return null;

  const { targetSessionId, approvalId, operationId } = current;
  const request = approvals.get(targetSessionId, approvalId, operationId);
  const pendingReq = request?.kind === "pending";
  const uncertain = request?.kind === "unknown" ? request.outcome : undefined;

  function submit(outcome: ApprovalOutcome) {
    if (!enabled || pendingReq || (uncertain && uncertain !== outcome)) return;
    void approvals.submit(targetSessionId, approvalId, operationId, outcome);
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
          {current.subagentSource && (
            <span className={styles.source}>
              {`子 Agent · ${formatSubagentProfile(current.subagentSource.profile)} · ${current.subagentSource.title}`}
            </span>
          )}
          <strong className={styles.toolName}>{current.toolName}</strong>
          {current.toolVersion && <span className={styles.version}>{current.toolVersion}</span>}
        </div>
        {pending.length > 1 && <span className={styles.counter}>{`1 / ${pending.length}`}</span>}
      </div>
      <div className={styles.body}>
        <p className={styles.reason}>审批原因：{current.reason}</p>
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
