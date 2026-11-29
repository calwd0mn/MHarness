export type FrameKind = "chunk" | "sync";

export interface StreamFrameScheduler<T> {
  /** 提交一次状态；kind 省略时按 sync 处理。 */
  push(value: T, kind?: FrameKind): void;
  /** 取消挂起帧并丢弃待刷状态。 */
  dispose(): void;
}

export interface StreamFrameSchedulerOptions<T> {
  commit(value: T): void;
  scheduleFrame?: (callback: () => void) => number;
  cancelFrame?: (id: number) => void;
}

function scheduleWithFallback(callback: () => void): () => void {
  if (
    typeof globalThis.requestAnimationFrame === "function" &&
    typeof globalThis.cancelAnimationFrame === "function"
  ) {
    const id = globalThis.requestAnimationFrame(() => callback());
    return () => globalThis.cancelAnimationFrame(id);
  }
  const id = setTimeout(callback, 16);
  return () => clearTimeout(id);
}

/**
 * Leading + rAF Trailing 流式合帧调度器：
 * - 空闲帧首个 chunk 立即同步直通提交并开启一帧窗口；
 * - 同帧后续 chunk 合并暂存，在帧尾刷出最新值；
 * - 非 chunk（sync）立即取消挂起帧并同步提交；dispose 后忽略一切后续推送。
 * @param options - commit 接收需提交的状态；scheduleFrame/cancelFrame 可注入以便测试。
 * @returns 可推送状态并释放的调度器。
 */
export function createStreamFrameScheduler<T>(
  options: StreamFrameSchedulerOptions<T>,
): StreamFrameScheduler<T> {
  let cancelPending: (() => void) | null = null;
  let hasPending = false;
  let pending: T | undefined;
  let disposed = false;

  function clearPending() {
    if (cancelPending !== null) {
      const cancel = cancelPending;
      cancelPending = null;
      cancel();
    }
    hasPending = false;
    pending = undefined;
  }

  function schedule(flush: () => void): () => void {
    if (options.scheduleFrame && options.cancelFrame) {
      const id = options.scheduleFrame(flush);
      const cancel = options.cancelFrame;
      return () => cancel(id);
    }
    return scheduleWithFallback(flush);
  }

  return {
    push(value, kind = "sync") {
      if (disposed) return;
      if (kind !== "chunk") {
        clearPending();
        options.commit(value);
        return;
      }
      if (cancelPending === null) {
        options.commit(value);
        cancelPending = schedule(() => {
          cancelPending = null;
          if (disposed || !hasPending) return;
          const latest = pending as T;
          hasPending = false;
          pending = undefined;
          options.commit(latest);
        });
        return;
      }
      pending = value;
      hasPending = true;
    },
    dispose() {
      disposed = true;
      clearPending();
    },
  };
}
