import styles from "./SubagentReadOnlyComposer.module.css";

export interface SubagentReadOnlyComposerProps {
  /** 可选自定义提示文案；省略时展示默认子会话只读说明。 */
  readonly message?: string;
}

/**
 * 子 Agent 右侧只读钻取面板底部状态栏（对齐 DSH `SubagentReadOnlyComposer`）。
 * 以 `role="status"` 明确告知当前会话仅支持只读观察，不渲染输入框或队列停靠区。
 */
export function SubagentReadOnlyComposer({
  message = "当前为子 Agent 只读视图，不支持直接发送消息；如需取消或审批请在父会话操作。",
}: SubagentReadOnlyComposerProps) {
  return (
    <div className={styles.bar} role="status" aria-live="polite">
      <p className={styles.text}>{message}</p>
    </div>
  );
}
