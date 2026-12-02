import type { FileBlock, ImageBlock, RawSessionEventFrame } from "@mharness/session/contracts";
import { extractAttachmentBlocks } from "./attachments.ts";

/** 队列所在阶段：`next-step` 为待生效引导，`next-turn` 为待开启 Turn。 */
export type InboxQueueKind = "next-step" | "next-turn";

/** 从会话自有事件投影出的单条权威待发项。 */
export interface ProjectedInboxItem {
  id: string;
  requestId: string;
  text: string;
  /** 本条待发项携带的持久化图片与通用文件附件块（保持原始顺序）。 */
  attachments: readonly (ImageBlock | FileBlock)[];
  /** 是否包含非空白文本；纯附件项为 `false`，用于隐藏文本编辑入口。 */
  hasText: boolean;
  queue: InboxQueueKind;
  seq: number;
}

/** 当前会话自有事件的权威 Inbox 投影与幂等回执索引。 */
export interface ProjectedInbox {
  nextTurn: readonly ProjectedInboxItem[];
  nextStep: readonly ProjectedInboxItem[];
  /** 按展示顺序排列的权威条目：`nextStep` 在前，`nextTurn` 在后。 */
  items: readonly ProjectedInboxItem[];
  /** 已提交的自有输入请求编号集合（含自有 `enqueue` 与自有 `user/message`）。 */
  requests: ReadonlySet<string>;
  /** 已提交的自有队列操作编号集合（`edit` / `remove` / `steer`）。 */
  operations: ReadonlySet<string>;
}

/** 队列项变更操作类型。 */
export type InboxActionKind = "edit" | "remove" | "steer";

/** 单条队列操作的本地回执状态。 */
export type InboxActionStatus = "sending" | "uncertain";

/** 针对单个待发项进行中或待重试的本地操作记录，用于稳定 `operationId` 重试与反馈隔离。 */
export interface InboxActionState {
  itemId: string;
  operationId: string;
  action: InboxActionKind;
  text?: string;
  status: InboxActionStatus;
}

function joinTextBlocks(blocks: readonly ({ readonly type: "text"; readonly text: string } | { readonly type: string })[]): string {
  return blocks
    .filter((block): block is { readonly type: "text"; readonly text: string } => block.type === "text")
    .map((block) => block.text)
    .join("");
}

/**
 * 从当前订阅代次的原始事件投影本会话权威 Inbox 队列与回执索引。
 * 仅消费 `seq >= inheritedEventCount` 的本会话自有事件，忽略继承前缀中的入队、操作与消息。
 * @param records - 当前窗口的已提交原始事件帧。
 * @param inheritedEventCount - 分支继承前缀的事件数量边界。
 */
export function projectInbox(
  records: readonly RawSessionEventFrame[],
  inheritedEventCount: number,
): ProjectedInbox {
  const nextTurn: ProjectedInboxItem[] = [];
  const nextStep: ProjectedInboxItem[] = [];
  const requests = new Set<string>();
  const operations = new Set<string>();

  for (const { event } of records) {
    if (event.seq < inheritedEventCount) continue;
    if (
      event.type === "user/message" &&
      event.surfaceOp === "append" &&
      event.data.source.kind === "user" &&
      "requestId" in event.data
    ) {
      requests.add(event.data.requestId);
      continue;
    }
    if (event.type !== "agent/inbox/spliced") continue;

    const { data } = event;
    if (data.kind === "enqueue") {
      requests.add(data.item.requestId);
      const text = joinTextBlocks(data.item.content);
      const attachments = extractAttachmentBlocks(data.item.content);
      nextTurn.push({
        id: data.item.id,
        requestId: data.item.requestId,
        text,
        attachments,
        hasText: text.trim().length > 0,
        queue: "next-turn",
        seq: event.seq,
      });
      continue;
    }

    if (data.kind === "claim") {
      const claimed = new Set(data.itemIds);
      const target = data.queue === "next-turn" ? nextTurn : nextStep;
      for (let i = target.length - 1; i >= 0; i--) {
        if (claimed.has(target[i]!.id)) target.splice(i, 1);
      }
      continue;
    }

    operations.add(data.operationId);
    const inTurn = nextTurn.findIndex((item) => item.id === data.itemId);
    const inStep = inTurn >= 0 ? -1 : nextStep.findIndex((item) => item.id === data.itemId);

    if (data.kind === "edit") {
      const nextText = joinTextBlocks(data.content);
      const editedAttachments = extractAttachmentBlocks(data.content);
      if (inTurn >= 0) {
        const current = nextTurn[inTurn]!;
        nextTurn[inTurn] = {
          ...current,
          text: nextText,
          attachments: editedAttachments.length > 0 ? editedAttachments : current.attachments,
          hasText: nextText.trim().length > 0,
        };
      } else if (inStep >= 0) {
        const current = nextStep[inStep]!;
        nextStep[inStep] = {
          ...current,
          text: nextText,
          attachments: editedAttachments.length > 0 ? editedAttachments : current.attachments,
          hasText: nextText.trim().length > 0,
        };
      }
      continue;
    }

    if (data.kind === "remove") {
      if (inTurn >= 0) nextTurn.splice(inTurn, 1);
      else if (inStep >= 0) nextStep.splice(inStep, 1);
      continue;
    }

    if (data.kind === "steer" && inTurn >= 0) {
      const [moved] = nextTurn.splice(inTurn, 1);
      if (moved) nextStep.push({ ...moved, queue: "next-step" });
    }
  }

  return {
    nextTurn,
    nextStep,
    items: [...nextStep, ...nextTurn],
    requests,
    operations,
  };
}

/**
 * 按最新权威投影收敛本地队列操作状态：当 `operationId` 已出现在已提交回执中，或目标条目已移出权威队列时，清除对应本地状态。
 * @param actions - 按 `itemId` 索引的当前会话操作状态表。
 * @param projected - 最新权威 Inbox 投影。
 */
export function reconcileInboxActions(
  actions: Readonly<Record<string, InboxActionState>>,
  projected: ProjectedInbox,
): Record<string, InboxActionState> {
  const entries = Object.entries(actions);
  if (entries.length === 0) return { ...actions };
  const liveIds = new Set(projected.items.map((item) => item.id));
  const next: Record<string, InboxActionState> = {};
  let changed = false;

  for (const [itemId, action] of entries) {
    if (projected.operations.has(action.operationId) || !liveIds.has(itemId)) {
      changed = true;
      continue;
    }
    next[itemId] = action;
  }

  return changed ? next : { ...actions };
}
