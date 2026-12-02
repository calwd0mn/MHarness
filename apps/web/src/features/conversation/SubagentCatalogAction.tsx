import { useEffect, useRef, useState } from "react";
import type { SubagentSummary } from "@mharness/session/contracts";
import { Button } from "../../components/ui/Button.tsx";
import { StateDot } from "../../components/ui/StateDot.tsx";
import { formatSubagentProfile, resolveSubagentDisplayStatus } from "../../session/tools.ts";
import styles from "./SubagentCatalogAction.module.css";

export interface SubagentCatalogActionProps {
  /** 当前父会话关联的全部子 Agent 摘要列表。 */
  readonly subagents: readonly SubagentSummary[];
  /** 当前正在右侧面板中查看的子会话标识。 */
  readonly inspectedSubagentId?: string | null;
  /** 点击目录项后打开右侧只读钻取面板的回调。 */
  readonly onSelect: (subagentSessionId: string) => void;
}

/**
 * 父会话顶栏的子 Agent 目录入口按钮与下拉菜单。
 * 展示当前会话全部子 Agent 的角色、标题、运行状态点与步数，支持点击钻取至右侧只读面板。
 */
export function SubagentCatalogAction({
  subagents,
  inspectedSubagentId,
  onSelect,
}: SubagentCatalogActionProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node | null)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (subagents.length === 0) return null;

  const hasWaitingApproval = subagents.some((item) => item.status === "waiting-approval");
  const hasRunning = subagents.some((item) => item.status === "running");

  return (
    <div className={styles.root} ref={rootRef}>
      <Button
        ref={triggerRef}
        type="button"
        className={styles.trigger}
        aria-label={`子 Agent 目录（${subagents.length}）`}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((value) => !value)}
      >
        {hasWaitingApproval ? (
          <StateDot state="warning" label="存在待审批子 Agent" />
        ) : hasRunning ? (
          <StateDot state="ongoing" label="存在运行中子 Agent" />
        ) : null}
        <span>子 Agent</span>
        <span className={styles.count}>{subagents.length}</span>
      </Button>
      {open && (
        <div className={styles.menu} role="menu" aria-label="子 Agent 列表">
          {subagents.map((item) => {
            const status = resolveSubagentDisplayStatus(item.status);
            const active = inspectedSubagentId === item.subagentSessionId;
            return (
              <Button
                key={item.subagentSessionId}
                type="button"
                role="menuitem"
                data-subagent-catalog-item={item.subagentSessionId}
                className={active ? `${styles.item} ${styles.itemActive}` : styles.item}
                onClick={() => {
                  onSelect(item.subagentSessionId);
                  setOpen(false);
                }}
              >
                <span className={styles.itemTop}>
                  <StateDot state={status.state} label={status.label} />
                  <span className={styles.badge}>{formatSubagentProfile(item.profile)}</span>
                  <span className={styles.title}>{item.title}</span>
                </span>
                <span className={styles.meta}>
                  <span>{status.label}</span>
                  <span>{`${item.stepsUsed} 步`}</span>
                </span>
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}
