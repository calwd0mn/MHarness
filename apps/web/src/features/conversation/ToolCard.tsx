import type { useApprovals } from "../../session/use-approvals.ts";
import {
  formatToolInput,
  formatToolOutput,
  formatToolSummary,
  resolveToolDisplayStatus,
  type ToolView,
} from "../../session/tools.ts";
import { DisclosureRow } from "../../components/ui/DisclosureRow.tsx";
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

/** 展示工具调用的紧凑披露行；展开后呈现 IN / OUT 双栏卡片及次级协议详情。
 * @param props - tool 是同一会话的投影事实，approvals 持有跨切换请求状态以在 HTTP 先于 SSE 确认时收敛摘要。
 * @returns 可展开的工具详情。
 */
export function ToolCard({
  tool,
  sessionId,
  approvals,
}: {
  tool: ToolView;
  sessionId: string;
  approvals: ReturnType<typeof useApprovals>;
}) {
  const state = tool.approval && tool.operationId ? approvals.get(sessionId, tool.approval.id, tool.operationId) : undefined;
  const display = resolveToolDisplayStatus(tool, state);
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
