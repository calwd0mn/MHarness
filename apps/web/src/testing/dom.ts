import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** 已挂载的测试根节点。 */
export type Mounted = { container: HTMLDivElement; render(ui: ReactNode): void; unmount(): void };

/** 把元素挂载到独立容器；返回的 render 用同一根节点重渲染新 Props。 */
export function mount(ui: ReactNode): Mounted {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(ui));
  return {
    container,
    render(next) { act(() => root.render(next)); },
    unmount() { act(() => root.unmount()); container.remove(); },
  };
}

/** 在 act 内派发原生事件并返回该事件，便于断言 defaultPrevented。 */
export function dispatch<E extends Event>(target: Element, event: E): E {
  act(() => { target.dispatchEvent(event); });
  return event;
}

/** 派发 keydown；keyCode 通过属性覆盖写入，兼容 jsdom 对旧字段的初始化差异。 */
export function keyDown(target: Element, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  if (init.keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: init.keyCode });
  return dispatch(target, event);
}

/** 点击元素。 */
export function click(target: Element) {
  act(() => { (target as HTMLElement).click(); });
}

/** 以原生 setter 写入受控输入值并触发 React onChange。 */
export function typeInto(field: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** 按 aria-label 查找唯一元素，找不到时直接失败。 */
export function byLabel<T extends Element = HTMLElement>(scope: ParentNode, label: string): T {
  const found = scope.querySelector<T>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`找不到 aria-label="${label}"`);
  return found;
}
