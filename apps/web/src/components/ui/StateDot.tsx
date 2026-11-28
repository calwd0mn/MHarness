import styles from "./StateDot.module.css";

/** 状态点语义：进行中、成功完成、需要注意、失败。 */
export type StateKind = "ongoing" | "done" | "warning" | "error";

/** 各状态缺省的辅助技术文本。 */
export const stateLabels: Record<StateKind, string> = { ongoing: "进行中", done: "已完成", warning: "需要注意", error: "失败" };

/** 渲染语义状态点；形状与颜色同时区分状态，并为辅助技术提供视觉隐藏文本。
 * @param props.state - 状态语义。
 * @param props.label - 可选状态文本，缺省时使用 `stateLabels`。
 * @returns 行内状态点。
 */
export function StateDot({ state, label }: { state: StateKind; label?: string }) {
  return (
    <span className={"state-dot " + styles.dot} data-state={state}>
      <span className={styles.mark} aria-hidden="true" />
      <span className={styles.label}>{label ?? stateLabels[state]}</span>
    </span>
  );
}
