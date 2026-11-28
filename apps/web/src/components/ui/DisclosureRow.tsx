import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { StateDot, type StateKind } from "./StateDot.tsx";
import { usePrefersReducedMotion } from "./use-prefers-reduced-motion.ts";
import styles from "./DisclosureRow.module.css";

type DisclosureRowProps = {
  /** 左侧装饰图标；可展开行在悬停或聚焦时切换为展开箭头。 */
  icon: ReactNode;
  /** 主标签，如工具名、`推理` 或 `/compact`。 */
  label: ReactNode;
  /** 单行次级摘要，超出省略。 */
  summary?: ReactNode;
  state?: StateKind;
  /** 覆盖状态点的辅助技术文本。 */
  stateLabel?: string;
  /** 受控展开状态；缺省时组件自行管理。 */
  expanded?: boolean;
  defaultExpanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** 展开面板内容；为空时渲染为不可展开的静态行。 */
  children?: ReactNode;
  className?: string;
};

/** 渲染 24px 紧凑披露行，统一工具、推理与命令的折叠展示。
 * 键盘 Enter / Space 切换展开；进行中显示扫光，偏好减少动态效果时移除。
 * @returns 披露行及其按需渲染的详情区域。
 */
export function DisclosureRow({ icon, label, summary, state, stateLabel, expanded: controlled, defaultExpanded = false, onExpandedChange, children, className }: DisclosureRowProps) {
  const [uncontrolled, setUncontrolled] = useState(defaultExpanded);
  const [pointed, setPointed] = useState(false);
  const [focused, setFocused] = useState(false);
  const reducedMotion = usePrefersReducedMotion();
  const headerId = useId();
  const panelId = useId();
  const expandable = children !== undefined && children !== null && children !== false;
  const expanded = expandable && (controlled ?? uncontrolled);
  const showChevron = expandable && (pointed || focused);
  useEffect(() => {
    if (!expandable) { setPointed(false); setFocused(false); }
  }, [expandable]);

  function toggle() {
    const next = !expanded;
    if (controlled === undefined) setUncontrolled(next);
    onExpandedChange?.(next);
  }
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "Enter" && event.key !== " ") return;
    // 自行处理激活，避免与原生 click 双触发；长按重复不反复开合。
    event.preventDefault();
    if (!event.repeat) toggle();
  }

  const content = (
    <>
      <span className={styles.icon} aria-hidden="true" data-icon={showChevron ? "chevron" : "glyph"}>
        {showChevron ? <Chevron expanded={expanded} /> : icon}
      </span>
      <span className={styles.label}>{label}</span>
      {state && <StateDot state={state} label={stateLabel} />}
      {summary !== undefined && summary !== null && summary !== false && summary !== "" && <span className={styles.summary}>{summary}</span>}
      {state === "ongoing" && !reducedMotion && <span className={styles.sweep} data-sweep="" aria-hidden="true" />}
    </>
  );
  return (
    <div className={["disclosure-row", styles.row, className].filter(Boolean).join(" ")} data-state={state} data-expanded={expanded || undefined}>
      {expandable ? (
        <button
          type="button"
          id={headerId}
          className={styles.header}
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={toggle}
          onKeyDown={onKeyDown}
          onKeyUp={(event) => { if (event.key === " ") event.preventDefault(); }}
          onMouseEnter={() => setPointed(true)}
          onMouseLeave={() => setPointed(false)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        >
          {content}
        </button>
      ) : (
        <div className={styles.header}>{content}</div>
      )}
      {expandable && (
        <div id={panelId} role="region" aria-labelledby={headerId} className={styles.panel} hidden={!expanded}>
          {expanded ? children : null}
        </div>
      )}
    </div>
  );
}

function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" className={styles.chevron} data-expanded={expanded || undefined}>
      <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
