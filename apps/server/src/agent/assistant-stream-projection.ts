import type { AssistantChunk, FollowFrame } from "@mharness/session/contracts";
import type { AssistantStreamFrame } from "./assistant-stream.ts";

type StreamFrame = Extract<FollowFrame, { type: "assistant-stream" }>["frame"];
type StreamSnapshot = Extract<FollowFrame, { type: "snapshot" }>["assistantStream"];
type ActiveAttempt = NonNullable<StreamSnapshot["activeAttempt"]>;

/** 将内部流帧投影为 follow 实时帧，并缓存不可变的重连草稿。 */
export class AssistantStreamProjection {
  #revision = 0;
  #active?: ActiveAttempt;
  readonly #toolIndices = new Map<number, number>();
  #dirty = true;
  #snapshot: StreamSnapshot = { revision: 0 };

  /**
   * 接收内部生命周期帧，仅为可展示的变化分配版本和展示序号。
   * @param frame - 已通过执行层校验的内部流帧。
   * @returns 对外实时帧；无需展示的分片返回 undefined。
   */
  accept(frame: AssistantStreamFrame): StreamFrame | undefined {
    if (frame.type === "assistant/start") {
      this.#toolIndices.clear();
      this.#active = { attemptId: frame.attemptId, turn: frame.turn, step: frame.step, chunks: [], nextIndex: 0 };
      this.#dirty = true;
      return { type: "start", attemptId: frame.attemptId, turn: frame.turn, step: frame.step, revision: ++this.#revision };
    }
    if (frame.type === "assistant/end") {
      const index = this.#active?.nextIndex ?? 0;
      this.#active = undefined;
      this.#dirty = true;
      return { type: "end", attemptId: frame.attemptId, turn: frame.turn, step: frame.step, index, outcome: { ...frame.outcome }, revision: ++this.#revision };
    }
    const source = frame.chunk;
    if (source.type === "block-start" && source.blockType === "tool-call") {
      this.#toolIndices.set(source.index, this.#toolIndices.size);
      return undefined;
    }
    let chunk: AssistantChunk;
    if (source.type === "text-delta" || source.type === "reasoning-delta") {
      chunk = { type: source.type === "text-delta" ? "text" : "reasoning", delta: source.text };
    } else if (source.type === "tool-call-delta") {
      const toolIndex = this.#toolIndices.get(source.index);
      if (toolIndex === undefined) return undefined;
      chunk = { type: "tool-call-delta", toolIndex, ...(source.id === undefined ? {} : { callId: source.id }),
        ...(source.name === undefined ? {} : { name: source.name }), argumentsDelta: source.argumentsDelta };
    } else return undefined;
    const active = this.#active;
    if (!active) return undefined;
    const index = active.nextIndex++;
    active.chunks.push(Object.freeze({ ...chunk }));
    this.#dirty = true;
    return { type: "chunk", attemptId: frame.attemptId, index, chunk, revision: ++this.#revision };
  }

  /**
   * 获取冻结的重连草稿；状态未改变时返回同一对象，后续更新不改变旧快照。
   * @returns 当前版本和可选的活动请求草稿。
   */
  snapshot(): StreamSnapshot {
    if (this.#dirty) {
      const active = this.#active;
      const chunks = active ? [...active.chunks] : undefined;
      if (chunks) Object.freeze(chunks);
      this.#snapshot = Object.freeze({ revision: this.#revision, ...(active && chunks
        ? { activeAttempt: Object.freeze({ ...active, chunks }) } : {}) });
      this.#dirty = false;
    }
    return this.#snapshot;
  }
}
