import type { SubagentProfile, SubagentSummary } from "@mharness/session/contracts";
import { isSubagentProfile } from "@mharness/session/contracts";
import type { useApprovals } from "../../session/use-approvals.ts";
import {
  findSubagentForTool,
  formatSubagentProfile,
  formatToolInput,
  formatToolOutput,
  formatToolSummary,
  resolveSubagentDisplayStatus,
  resolveToolDisplayStatus,
  type ToolView,
} from "../../session/tools.ts";
import { Button } from "../../components/ui/Button.tsx";
import { DisclosureRow } from "../../components/ui/DisclosureRow.tsx";
import { StateDot } from "../../components/ui/StateDot.tsx";
import styles from "./ToolCard.module.css";

function ToolIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M10.5 3.5a3 3 0 0 0-3.7 3.7L3 11a1.4 1.4 0 1 0 2 2l3.8-3.8a3 3 0 0 0 3.7-3.7L10.8 7.2 8.8 5.2l1.7-1.7Z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function readDelegateFallback(tool: ToolView): {
  profile?: SubagentProfile;
  title?: string;
  subagentSessionId?: string;
  stepsUsed?: number;
} {
  let profile: SubagentProfile | undefined;
  let title: string | undefined;
  let subagentSessionId: string | undefined;
  let stepsUsed: number | undefined;

  const meta = tool.result?.meta;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const record = meta as Record<string, unknown>;
    if (typeof record.subagentSessionId === "string" && record.subagentSessionId) {
      subagentSessionId = record.subagentSessionId;
    }
    if (isSubagentProfile(record.profile)) profile = record.profile;
    if (typeof record.title === "string" && record.title) title = record.title;
    if (typeof record.stepsUsed === "number" && Number.isInteger(record.stepsUsed) && record.stepsUsed >= 0) {
      stepsUsed = record.stepsUsed;
    }
  }

  let argsObj: Record<string, unknown> | undefined;
  if (tool.validatedArgs && typeof tool.validatedArgs === "object" && !Array.isArray(tool.validatedArgs)) {
    argsObj = tool.validatedArgs as Record<string, unknown>;
  } else if (tool.rawArguments) {
    try {
      const parsed: unknown = JSON.parse(tool.rawArguments);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        argsObj = parsed as Record<string, unknown>;
      }
    } catch {
      /* 非 JSON 参数忽略 */
    }
  }

  if (argsObj) {
    if (!profile && isSubagentProfile(argsObj.profile)) profile = argsObj.profile;
    if (!title && typeof argsObj.title === "string" && argsObj.title) title = argsObj.title;
  }

  return { profile, title, subagentSessionId, stepsUsed };
}

/** 展示工具调用的紧凑披露行；对 `delegate_task` 渲染 DSH 风格子 Agent 委托卡并支持点击打开右侧只读面板。
 * @param props - tool 是同一会话的投影事实，approvals 持有跨切换请求状态以在 HTTP 先于 SSE 确认时收敛摘要；可选 subagents 与 onOpenSubagent 供委托卡展示实时状态并钻取。
 * @returns 可展开的工具详情或子 Agent 委托卡。
 */
export function ToolCard({
  tool,
  sessionId,
  approvals,
  subagents,
  onOpenSubagent,
}: {
  tool: ToolView;
  sessionId: string;
  approvals: Pick<ReturnType<typeof useApprovals>, "get">;
  subagents?: readonly SubagentSummary[];
  onOpenSubagent?: (subagentSessionId: string) => void;
}) {
  const state = tool.approval && tool.operationId ? approvals.get(sessionId, tool.approval.id, tool.operationId) : undefined;
  const display = resolveToolDisplayStatus(tool, state);

  if (tool.name === "delegate_task") {
    const matched = findSubagentForTool(tool, subagents ?? []);
    const fallback = readDelegateFallback(tool);
    const subagentId = matched?.subagentSessionId ?? fallback.subagentSessionId;
    const profile = matched?.profile ?? fallback.profile;
    const title = matched?.title ?? fallback.title ?? "子 Agent 任务";
    const stepsUsed = matched?.stepsUsed ?? fallback.stepsUsed;
    const delegateStatus = matched ? resolveSubagentDisplayStatus(matched.status) : display;
    const preCreationErrorSummary =
      !subagentId && tool.result && (tool.result.error || tool.result.message.content[0]?.isError)
        ? formatToolSummary(tool)
        : "";

    return (
      <div className={styles.wrapper}>
        <div className={"delegate-card " + styles.delegateCard}>
          <div className={styles.delegateRow}>
            <div className={styles.delegateMain}>
              <StateDot state={delegateStatus.state} label={delegateStatus.label} />
              {profile && <span className={styles.delegateBadge}>{formatSubagentProfile(profile)}</span>}
              <span className={styles.delegateTitle}>{title}</span>
            </div>
            <div className={styles.delegateMeta}>
              <span>{delegateStatus.label}</span>
              {stepsUsed !== undefined && <span>{`${stepsUsed} 步`}</span>}
              {subagentId && onOpenSubagent && (
                <Button
                  type="button"
                  className={styles.delegateOpen}
                  data-open-subagent={subagentId}
                  onClick={() => onOpenSubagent(subagentId)}
                >
                  查看详情
                </Button>
              )}
            </div>
          </div>
          {preCreationErrorSummary && (
            <p className={styles.delegateError}>{preCreationErrorSummary}</p>
          )}
        </div>
      </div>
    );
  }

  const summaryText = formatToolSummary(tool);
  const summary = summaryText ? `${display.label} · ${summaryText}` : display.label;
  const inputText = formatToolInput(tool);
  const outputText = formatToolOutput(tool);

  return (
    <div className={styles.wrapper}>
      <DisclosureRow
        icon={<ToolIcon />}
        label={tool.name}
        summary={summary}
        state={display.state}
        className={"tool-card " + styles.card}
      >
        <div className={styles.ioGrid}>
          <section className={styles.ioCol} aria-label="输入参数">
            <span className={styles.ioBadge}>IN</span>
            <pre className={styles.ioPre}>{inputText || "（空）"}</pre>
          </section>
          <section className={styles.ioCol} aria-label="输出结果">
            <span className={styles.ioBadge}>OUT</span>
            {tool.result === undefined ? (
              <p className={styles.placeholder}>等待输出</p>
            ) : (
              <pre className={styles.ioPre}>{outputText || "（空）"}</pre>
            )}
          </section>
        </div>
        <details className={styles.protocol}>
          <summary>协议详情</summary>
          <dl className={styles.protocolList}>
            <dt>原始参数</dt>
            <dd><pre>{tool.rawArguments}</pre></dd>
            {tool.version && (
              <>
                <dt>工具版本</dt>
                <dd>{tool.version}</dd>
              </>
            )}
            {tool.validatedArgs !== undefined && (
              <>
                <dt>已校验参数</dt>
                <dd><pre>{JSON.stringify(tool.validatedArgs, null, 2)}</pre></dd>
              </>
            )}
            {tool.result && (
              <>
                <dt>结果</dt>
                <dd><pre>{JSON.stringify(tool.result, null, 2)}</pre></dd>
              </>
            )}
          </dl>
        </details>
      </DisclosureRow>
    </div>
  );
}
