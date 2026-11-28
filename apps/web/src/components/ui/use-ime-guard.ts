import { useRef, type KeyboardEvent } from "react";

/** 输入法组合结束后仍视为「上屏回车」的保护窗口（毫秒）。 */
export const COMPOSITION_TAIL_MS = 10;

/** 跟踪输入法组合状态并判定一次回车能否作为提交或保存。
 * @returns 需绑定到输入元素的组合事件处理器，以及回车判定函数。
 */
export function useImeGuard() {
  const composing = useRef(false);
  const endedAt = useRef(Number.NEGATIVE_INFINITY);
  function isComposing(event: KeyboardEvent<HTMLElement>) {
    return composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
  }
  return {
    onCompositionStart() { composing.current = true; },
    onCompositionEnd() { composing.current = false; endedAt.current = Date.now(); },
    /** 重置组合状态，用于输入控件卸载或重新进入编辑态时清理残留状态。 */
    reset() { composing.current = false; endedAt.current = Number.NEGATIVE_INFINITY; },
    /** 输入法仍处于组合状态（含 keyCode === 229）时为 true。 */
    isComposing,
    /** 输入法仍持有该回车（组合中或 229）时为 true，调用方不应阻止其默认行为。 */
    isImeEnter(event: KeyboardEvent<HTMLElement>) {
      return event.key === "Enter" && isComposing(event);
    },
    /** 非 Shift、非组合、非 229、非长按重复且不在组合尾随窗口内的回车返回 true。 */
    isCommitEnter(event: KeyboardEvent<HTMLElement>) {
      if (event.key !== "Enter" || event.shiftKey || event.repeat) return false;
      if (isComposing(event)) return false;
      return Date.now() - endedAt.current >= COMPOSITION_TAIL_MS;
    },
  };
}
