import type { SessionEvent } from "./events.ts";

type Change = Extract<SessionEvent, { type: "agent/inbox/spliced" }>['data'];
/** 已受理但尚未领取的输入；身份和首次请求编号在编辑及引导后保持不变。 */
export type InboxItem = Extract<Change, { kind: "enqueue" }>['item'];

/** 当前会话的只读队列和回执查询，提交失败时保持最后一次已安装状态。 */
export type SessionInboxView = Pick<SessionInbox, "nextTurn" | "nextStep" | "hasRequest" | "hasOperation">;

/** 会话自有事件的 Inbox 与受理回执投影。 */
export class SessionInbox {
  #nextTurn: InboxItem[] = [];
  #nextStep: InboxItem[] = [];
  #requests = new Set<string>();
  #operations = new Set<string>();
  /** 当前待开启 Turn 的独立队列快照。 */
  get nextTurn(): readonly InboxItem[] { return this.#nextTurn.slice(); }
  /** 当前待下一 Step 领取的独立队列快照。 */
  get nextStep(): readonly InboxItem[] { return this.#nextStep.slice(); }
  /** 判断编号是否已有已提交的普通输入回执。 */
  hasRequest(id: string): boolean { return this.#requests.has(id); }
  /** 判断编号是否已有已提交的队列操作回执。 */
  hasOperation(id: string): boolean { return this.#operations.has(id); }
  /** 复制投影，用于整批校验后原子安装。 */
  clone(): SessionInbox {
    const copy = new SessionInbox();
    copy.#nextTurn = this.#nextTurn.slice(); copy.#nextStep = this.#nextStep.slice();
    copy.#requests = new Set(this.#requests); copy.#operations = new Set(this.#operations);
    return copy;
  }
  /** 根据自有事件更新投影；非法身份、顺序或重复编号使整个批次失败。 */
  accept(event: SessionEvent): void {
    if (event.type === "user/message" && event.data.source.kind === "user" && "requestId" in event.data) { this.#requests.add(event.data.requestId); return; }
    if (event.type !== "agent/inbox/spliced") return;
    const data = event.data;
    if (data.kind === "enqueue") {
      if (this.#requests.has(data.item.requestId) || [...this.#nextTurn, ...this.#nextStep].some((item) => item.id === data.item.id)) throw new Error("Inbox 输入身份已存在");
      this.#requests.add(data.item.requestId); this.#nextTurn.push(data.item); return;
    }
    if (data.kind === "claim") {
      const queue = data.queue === "next-turn" ? this.#nextTurn : this.#nextStep;
      if (new Set(data.itemIds).size !== data.itemIds.length || data.itemIds.some((id, index) => queue[index]?.id !== id)) throw new Error("Inbox 领取顺序无效");
      queue.splice(0, data.itemIds.length); return;
    }
    if (this.#operations.has(data.operationId)) throw new Error("Inbox 操作编号已存在");
    const queue = this.#nextTurn.some(item => item.id === data.itemId) ? this.#nextTurn : this.#nextStep;
    if (data.kind === "steer" && queue !== this.#nextTurn) throw new Error("Inbox 条目不可引导");
    const index = queue.findIndex((item) => item.id === data.itemId);
    if (index < 0) throw new Error("Inbox 条目不可用");
    const item = queue[index]!;
    if (data.kind === "edit") queue[index] = Object.freeze({ ...item, content: data.content });
    else { queue.splice(index, 1); if (data.kind === "steer") this.#nextStep.push(item); }
    this.#operations.add(data.operationId);
  }
}
