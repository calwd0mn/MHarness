import { AssistantStreamAccumulator, type FollowFrame } from "@mharness/session/contracts";
import type { AssistantStreamFrame } from "./assistant-stream.ts";

type StreamFrame = Extract<FollowFrame, { type: "assistant-stream" }>["frame"];
type StreamSnapshot = Extract<FollowFrame, { type: "snapshot" }>["assistantStream"];
type ActiveAttempt = { attemptId: string; turn: number; step: number; nextIndex: number; stream: AssistantStreamAccumulator };

/** 将内部流帧投影为 follow 实时帧，并缓存不可变的重连草稿。 */
export class AssistantStreamProjection {
  #revision = 0;
  #active?: ActiveAttempt;
  #dirty = true;
  #snapshot: StreamSnapshot = { revision: 0 };

  /**
   * 接收内部生命周期帧，仅为已发布帧分配版本和序号。
   * @param frame - 已通过执行层校验的内部流帧。
   * @returns 对外实时帧；不属于当前请求的分片返回 undefined。
   */
  accept(frame: AssistantStreamFrame): StreamFrame | undefined {
    if (frame.type === "assistant/start") {
      this.#active = { attemptId: frame.attemptId, turn: frame.turn, step: frame.step, nextIndex: 0, stream: new AssistantStreamAccumulator() };
      this.#dirty = true;
      return { type: "start", attemptId: frame.attemptId, turn: frame.turn, step: frame.step, revision: ++this.#revision };
    }
    if (frame.type === "assistant/end") {
      const index = this.#active?.nextIndex ?? 0;
      this.#active = undefined;
      this.#dirty = true;
      return { type: "end", attemptId: frame.attemptId, turn: frame.turn, step: frame.step, index, outcome: { ...frame.outcome }, revision: ++this.#revision };
    }
    const active = this.#active;
    if (!active || active.attemptId !== frame.attemptId) return undefined;
    const timed = active.stream.push(frame.chunk, frame.time);
    const index = active.nextIndex++;
    this.#dirty = true;
    return { type: "chunk", attemptId: frame.attemptId, index, ...timed, revision: ++this.#revision };
  }

  /**
   * 获取冻结的重连草稿；状态未改变时返回同一对象，后续更新不改变旧快照。
   * @returns 当前版本和可选的活动请求草稿。
   */
  snapshot(): StreamSnapshot {
    if (this.#dirty) {
      const active = this.#active;
      this.#snapshot = Object.freeze({ revision: this.#revision, ...(active
        ? { activeAttempt: Object.freeze({ attemptId: active.attemptId, turn: active.turn, step: active.step, nextIndex: active.nextIndex, stream: active.stream.snapshot() }) } : {}) });
      this.#dirty = false;
    }
    return this.#snapshot;
  }
}
