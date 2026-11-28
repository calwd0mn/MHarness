import { useSyncExternalStore } from "react";

const query = "(prefers-reduced-motion: reduce)";
const media = () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query) : null);

function subscribe(notify: () => void) {
  const list = media();
  if (!list) return () => {};
  if (typeof list.addEventListener === "function") {
    list.addEventListener("change", notify);
    return () => list.removeEventListener("change", notify);
  }
  if (typeof list.addListener === "function") {
    list.addListener(notify);
    return () => list.removeListener(notify);
  }
  return () => {};
}

/** 订阅系统「减少动态效果」偏好；环境不支持 matchMedia 时视为未开启。
 * @returns 用户偏好减少动态效果时为 true。
 */
export function usePrefersReducedMotion() {
  return useSyncExternalStore(subscribe, () => media()?.matches ?? false, () => false);
}
