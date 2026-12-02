import type { RawSessionEventFrame } from "@mharness/session/contracts";
import { deriveAttachmentFallbackTitle, extractAttachmentBlocks } from "./attachments.ts";

/** 本地会话标题缓存使用的 localStorage 键。 */
export const TITLES_STORAGE_KEY = "mharness.sessions.titles";

/** 标题来源及优先级：inherited-message < first-message < summary。 */
export type TitleSource = "inherited-message" | "first-message" | "summary";

export interface SessionTitleEntry {
  title: string;
  source: TitleSource;
  updatedAt: number;
}

export type SessionTitleMap = Record<string, SessionTitleEntry>;
export type TitleStorage = Pick<Storage, "getItem" | "setItem">;

const SOURCE_PRIORITY: Record<TitleSource, number> = {
  "inherited-message": 1,
  "first-message": 2,
  summary: 3,
};

function isTitleSource(value: unknown): value is TitleSource {
  return value === "inherited-message" || value === "first-message" || value === "summary";
}

/** 压缩连续空白并按 Unicode 码点截取前 maxCodePoints 个字符；全空白返回 null。 */
export function extractTitleSnippet(raw: string, maxCodePoints = 24): string | null {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  const chars = Array.from(normalized);
  return chars.length <= maxCodePoints ? normalized : chars.slice(0, maxCodePoints).join("");
}

/** 无本地缓存的冷历史非空会话稳定回退名称。 */
export function fallbackSessionTitle(sessionId: string): string {
  return `会话 · ${sessionId.slice(0, 6)}`;
}

/** 从存储读取已缓存的会话标题表；存储异常或数据损坏时降级为空对象。 */
export function loadTitles(storage: TitleStorage | undefined): SessionTitleMap {
  try {
    if (!storage) return {};
    const raw = storage.getItem(TITLES_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: SessionTitleMap = {};
    for (const [id, entry] of Object.entries(parsed)) {
      if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const { title, source, updatedAt } = entry as Record<string, unknown>;
      if (typeof title !== "string" || !title.trim() || !isTitleSource(source) || typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) continue;
      result[id] = { title, source, updatedAt };
    }
    return result;
  } catch {
    return {};
  }
}

/** 按优先级合并单条标题；较低优先级或同优先级同标题不覆盖。 */
export function mergeTitle(
  map: SessionTitleMap,
  sessionId: string,
  rawText: string,
  source: TitleSource,
  updatedAt = Date.now(),
): { map: SessionTitleMap; changed: boolean } {
  const title = extractTitleSnippet(rawText);
  if (!title) return { map, changed: false };
  const existing = Object.hasOwn(map, sessionId) ? map[sessionId] : undefined;
  if (existing) {
    const existingPriority = SOURCE_PRIORITY[existing.source];
    const nextPriority = SOURCE_PRIORITY[source];
    if (existingPriority > nextPriority) return { map, changed: false };
    // 非 summary 的同优先级标题（inherited-message / first-message）只保留首条，避免后续消息覆盖。
    if (existingPriority === nextPriority && source !== "summary") return { map, changed: false };
    if (existingPriority === nextPriority && existing.title === title) return { map, changed: false };
  }
  return {
    map: { ...map, [sessionId]: { title, source, updatedAt } },
    changed: true,
  };
}

/** 读取、按优先级合并并尽力回写标题缓存；存储写入失败时仍返回内存合并结果。 */
export function saveTitle(
  storage: TitleStorage | undefined,
  sessionId: string,
  rawText: string,
  source: TitleSource,
  updatedAt = Date.now(),
): SessionTitleMap {
  const current = loadTitles(storage);
  const { map, changed } = mergeTitle(current, sessionId, rawText, source, updatedAt);
  if (changed && storage) {
    try {
      storage.setItem(TITLES_STORAGE_KEY, JSON.stringify(map));
    } catch {
      /* 存储配额或权限异常时保留内存结果，不阻断页面。 */
    }
  }
  return map;
}

/**
 * 从同步事件记录提取会话标题。
 * 优先级：本会话自有真实用户消息 > 本会话首条自有待发入队（`enqueue`） > 分支继承前缀的真实用户消息。
 * 当首条自有消息或待发项仅包含附件无有效文本时，回退为可读附件兜底标题（`[图片]` 或 `[文件] <文件名>`）。
 * 后续编辑或移除待发项不会改写已提取的首条待发标题；继承前缀中的入队事件不参与标题提取。
 * @param records - 当前窗口的原始事件帧。
 * @param inheritedEventCount - 分支继承前缀的事件数量边界。
 */
export function deriveTitleFromRecords(
  records: readonly RawSessionEventFrame[],
  inheritedEventCount: number,
): { title: string; source: "first-message" | "inherited-message" } | null {
  let ownQueued: string | null = null;
  let inherited: string | null = null;
  for (const { event } of records) {
    if (event.type === "user/message" && event.data.source.kind === "user" && event.surfaceOp === "append") {
      const text = event.data.content
        .flatMap((block) => block.type === "text" ? [block.text] : [])
        .join("");
      const fallback = deriveAttachmentFallbackTitle(extractAttachmentBlocks(event.data.content));
      const snippet = extractTitleSnippet(text) ?? (fallback ? extractTitleSnippet(fallback) : null);
      if (!snippet) continue;
      if (event.seq >= inheritedEventCount) return { title: snippet, source: "first-message" };
      if (inherited === null) inherited = snippet;
      continue;
    }
    if (
      ownQueued === null &&
      event.seq >= inheritedEventCount &&
      event.type === "agent/inbox/spliced" &&
      event.data.kind === "enqueue"
    ) {
      const text = event.data.item.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      const fallback = deriveAttachmentFallbackTitle(extractAttachmentBlocks(event.data.item.content));
      const snippet = extractTitleSnippet(text) ?? (fallback ? extractTitleSnippet(fallback) : null);
      if (snippet) ownQueued = snippet;
    }
  }
  if (ownQueued !== null) return { title: ownQueued, source: "first-message" };
  return inherited ? { title: inherited, source: "inherited-message" } : null;
}

/** 解析会话显示标题：命中本地缓存返回摘要，否则回退短 ID 稳定名称。 */
export function resolveSessionTitle(map: SessionTitleMap, sessionId: string): string {
  return map[sessionId]?.title ?? fallbackSessionTitle(sessionId);
}

/** 格式化紧凑中文相对时间，用于侧栏会话活动时间展示。 */
export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || !Number.isFinite(nowMs)) return "";
  const diff = Math.max(0, nowMs - timestampMs);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const target = new Date(timestampMs);
  const now = new Date(nowMs);
  if (target.getFullYear() === now.getFullYear()) return `${target.getMonth() + 1}月${target.getDate()}日`;
  return `${target.getFullYear()}/${target.getMonth() + 1}/${target.getDate()}`;
}
