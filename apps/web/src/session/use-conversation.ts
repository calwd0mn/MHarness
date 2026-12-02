import { useApprovals } from "./use-approvals.ts";
import { useCompaction } from "./use-compaction.ts";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  createSessionResponseSchema,
  promptResponseSchema,
} from "@mharness/session/contracts";
import { localConfig } from "../../../../config/local.ts";
import {
  FollowController,
  type FollowState,
} from "./follow-controller.ts";
import { createStreamFrameScheduler } from "./stream-scheduler.ts";
import {
  confirmFromRecords,
  makeSubmission,
  type Submission,
} from "./submission.ts";
import {
  browserStorage,
  loadSelection,
  saveSelection,
  confirmInitialSelection,
} from "./directory.ts";
import { hasActiveTurn, isSessionTurnRunning, messages } from "./view.ts";
import {
  projectInbox,
  reconcileInboxActions,
  type InboxActionKind,
  type InboxActionState,
  type ProjectedInbox,
} from "./inbox.ts";
import type { QueuedMessage } from "../features/conversation/QueueDock.tsx";
import { compareDirectoryEntries, DirectoryController, type DirectoryEntry, type DirectoryState } from "./directory-controller.ts";
import {
  AttachmentUploadError,
  buildPromptContent,
  createAttachmentUploader,
  deriveAttachmentFallbackTitle,
  extractErrorCode,
  extractErrorMessage,
  formatAttachmentError,
  getAttachmentBlockingReason,
  serializePromptContent,
  toPendingAttachmentViews,
  validateDraftFile,
  type AttachmentUploadTransport,
  type AttachmentUploader,
  type DraftAttachment,
  type PendingAttachmentView,
} from "./attachments.ts";
import {
  deriveTitleFromRecords,
  loadTitles,
  mergeTitle,
  saveTitle,
  type SessionTitleMap,
  type TitleSource,
} from "./titles.ts";


const api = localConfig.apiPrefix;
const sessionPath = (id: string) => `${api}/sessions/${encodeURIComponent(id)}`;
const initialState: FollowState = {
  sessionId: null,
  status: "idle",
  records: [],
  inheritedEventCount: 0,
  cursor: -1,
  revision: 0,
  settledNodeIds: {},
  subagents: [],
  subagentApprovals: [],
};
const emptyProjectedInbox: ProjectedInbox = {
  nextTurn: [],
  nextStep: [],
  items: [],
  requests: new Set<string>(),
  operations: new Set<string>(),
};

async function readErrorPayload(response: Response): Promise<{ code?: string; message?: string }> {
  try {
    const data: unknown = await response.json();
    return {
      code: extractErrorCode(data),
      message: extractErrorMessage(data),
    };
  } catch {
    /* 响应正文非 JSON 时忽略错误码 */
  }
  return {};
}

/** `useConversation` 可选依赖注入配置，主要用于测试替换附件上传传输层。 */
export interface UseConversationOptions {
  readonly attachmentTransport?: AttachmentUploadTransport;
}

/**
 * 管理会话目录、选中会话、渐进标题缓存、草稿文本与并发附件上传队列。点击新建会话切回欢迎态并释放 follow，提交首条消息时惰性创建。
 * 本页选择需要保存时，follow 等待该次保存完成或失败后再打开。清空共享提示尚未完成时提供等待状态。
 * 目录同步失败时保留已展示目录和恢复提示，卸载时释放两条订阅与全部暂态预览 URL。
 * @param options - 可选上传传输层注入配置。
 * @returns 页面状态和动作；目录重试独立于选中会话的 follow，草稿与附件在页面存活期间按会话保存。
 */
export function useConversation(options?: UseConversationOptions) {
  const approvals = useApprovals();
  const [initialHint] = useState(() => loadSelection(browserStorage()));
  const [directory, setDirectory] = useState<{
    entries: DirectoryEntry[];
    selected: string | null;
    protectedIds: Record<string, number>;
    selectionWrite?: Promise<void>;
  }>({ entries: [], selected: null, protectedIds: {} });
  const directoryRef = useRef(directory);
  const initialized = useRef(false);
  const creationSequence = useRef(0);
  const [directoryFailed, setDirectoryFailed] = useState(false);
  const directoryController = useRef<DirectoryController | null>(null);
  const selectedRef = useRef<string | null>(null);
  function updateDirectory(next: typeof directory) { directoryRef.current = next; selectedRef.current = next.selected; setDirectory(next); }
  const { selected, selectionWrite } = directory;
  const visibleEntries = directory.entries.filter((entry) => !entry.blank);
  const sessions = visibleEntries.map((entry) => entry.sessionId);
  const [titles, setTitles] = useState<SessionTitleMap>(() => loadTitles(browserStorage()));
  const titlesRef = useRef(titles);
  titlesRef.current = titles;
  const [welcomeDraft, setWelcomeDraft] = useState("");
  const welcomeDraftRef = useRef(welcomeDraft);
  welcomeDraftRef.current = welcomeDraft;
  const [focusToken, setFocusToken] = useState(0);
  const creatingRef = useRef(false);
  const ownBlankIds = useRef(new Set<string>());
  const selectionRevision = useRef(0);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  function recordTitle(sessionId: string, rawText: string, source: TitleSource) {
    const { map, changed } = mergeTitle(titlesRef.current, sessionId, rawText, source);
    if (!changed) return;
    // 先更新内存状态再尽力写盘，避免 localStorage 不可写时冲掉同页其他会话的内存标题。
    titlesRef.current = map;
    setTitles(map);
    saveTitle(browserStorage(), sessionId, rawText, source);
  }
  function setSelected(id: string | null) {
    const current = directoryRef.current;
    if (id !== null && !current.entries.some((entry) => entry.sessionId === id)) return;
    selectionRevision.current++;
    if (current.selected === id) return;
    setNotice("");
    const selectionWrite = saveSelection(browserStorage(), id) ?? undefined;
    updateDirectory({ ...current, selected: id, selectionWrite });
  }
  const [state, setState] = useState<FollowState>(initialState);
  const stateRef = useRef<FollowState>(initialState);
  stateRef.current = state;
  const compaction = useCompaction(selected, state, sessionPath);
  const [submissions, setSubmissions] = useState<Record<string, Submission>>(
    {},
  );
  const submissionsRef = useRef(submissions);
  submissionsRef.current = submissions;
  const [pendingQueueSubmissions, setPendingQueueSubmissions] = useState<Record<string, Submission[]>>({});
  const pendingQueueSubmissionsRef = useRef(pendingQueueSubmissions);
  pendingQueueSubmissionsRef.current = pendingQueueSubmissions;
  const [inboxActions, setInboxActions] = useState<Record<string, Record<string, InboxActionState>>>({});
  const inboxActionsRef = useRef(inboxActions);
  inboxActionsRef.current = inboxActions;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const draftRevisions = useRef<Record<string, number>>({});
  const [welcomeAttachments, setWelcomeAttachments] = useState<DraftAttachment[]>([]);
  const welcomeAttachmentsRef = useRef<DraftAttachment[]>(welcomeAttachments);
  welcomeAttachmentsRef.current = welcomeAttachments;
  const [draftAttachments, setDraftAttachments] = useState<Record<string, DraftAttachment[]>>({});
  const draftAttachmentsRef = useRef<Record<string, DraftAttachment[]>>(draftAttachments);
  draftAttachmentsRef.current = draftAttachments;
  const lastAttachmentNoticeRef = useRef<string | null>(null);
  const objectUrlsRef = useRef(new Set<string>());
  const uploaderRef = useRef<AttachmentUploader | null>(null);
  if (!uploaderRef.current) {
    uploaderRef.current = createAttachmentUploader({
      concurrency: 3,
      api,
      transport: options?.attachmentTransport,
    });
  }
  useEffect(() => {
    return () => {
      uploaderRef.current?.cancelAll();
      for (const url of objectUrlsRef.current) {
        URL.revokeObjectURL(url);
      }
      objectUrlsRef.current.clear();
    };
  }, []);

  function isPreviewUrlInUse(url: string): boolean {
    if (welcomeAttachmentsRef.current.some((item) => item.previewUrl === url)) return true;
    for (const list of Object.values(draftAttachmentsRef.current)) {
      if (list.some((item) => item.previewUrl === url)) return true;
    }
    for (const sub of Object.values(submissionsRef.current)) {
      if (sub.attachments?.some((item) => item.type === "image" && item.previewUrl === url)) return true;
    }
    for (const list of Object.values(pendingQueueSubmissionsRef.current)) {
      if (list.some((sub) => sub.attachments?.some((item) => item.type === "image" && item.previewUrl === url))) return true;
    }
    return false;
  }

  function revokePreviewUrlIfUnused(url: string | undefined) {
    if (!url || !objectUrlsRef.current.has(url)) return;
    if (isPreviewUrlInUse(url)) return;
    objectUrlsRef.current.delete(url);
    URL.revokeObjectURL(url);
  }

  function revokePendingViews(views: readonly PendingAttachmentView[] | undefined) {
    if (!views) return;
    for (const view of views) {
      if (view.type === "image" && view.previewUrl) {
        revokePreviewUrlIfUnused(view.previewUrl);
      }
    }
  }

  function setSessionSubmission(sessionId: string, next: Submission | undefined) {
    const previous = submissionsRef.current;
    const replaced = previous[sessionId];
    if (replaced === next) return;
    const updated = next
      ? { ...previous, [sessionId]: next }
      : Object.fromEntries(Object.entries(previous).filter(([key]) => key !== sessionId));
    submissionsRef.current = updated;
    setSubmissions(updated);
    if (replaced?.attachments && replaced.attachments.length > 0) {
      revokePendingViews(replaced.attachments);
    }
  }

  function getDraftAttachments(sessionId: string | null): DraftAttachment[] {
    return sessionId === null
      ? welcomeAttachmentsRef.current
      : (draftAttachmentsRef.current[sessionId] ?? []);
  }

  function updateDraftAttachmentsFor(
    sessionId: string | null,
    updater: (list: readonly DraftAttachment[]) => DraftAttachment[],
    bumpRevision = true,
  ) {
    if (sessionId === null) {
      const next = updater(welcomeAttachmentsRef.current);
      welcomeAttachmentsRef.current = next;
      setWelcomeAttachments(next);
      return;
    }
    if (bumpRevision) {
      draftRevisions.current[sessionId] = (draftRevisions.current[sessionId] ?? 0) + 1;
    }
    const current = draftAttachmentsRef.current[sessionId] ?? [];
    const next = updater(current);
    const nextMap = next.length > 0
      ? { ...draftAttachmentsRef.current, [sessionId]: next }
      : Object.fromEntries(Object.entries(draftAttachmentsRef.current).filter(([key]) => key !== sessionId));
    draftAttachmentsRef.current = nextMap;
    setDraftAttachments(nextMap);
  }

  function startAttachmentUpload(targetSessionId: string | null, item: DraftAttachment) {
    const uploader = uploaderRef.current;
    if (!uploader) return;
    void uploader
      .enqueue({
        id: item.id,
        file: item.file,
        filename: item.name,
        contentType: item.mediaType || item.file.type || "application/octet-stream",
        sessionId: targetSessionId,
        onStart() {
          if (!mounted.current) return;
          updateDraftAttachmentsFor(
            targetSessionId,
            (list) => list.map((entry) => (entry.id === item.id ? { ...entry, status: "uploading", error: undefined, errorCode: undefined } : entry)),
            false,
          );
        },
        onProgress(percent) {
          if (!mounted.current) return;
          updateDraftAttachmentsFor(
            targetSessionId,
            (list) => list.map((entry) => (entry.id === item.id ? { ...entry, progress: percent } : entry)),
            false,
          );
        },
        onSuccess(response) {
          if (!mounted.current) return;
          let downgradedPreviewUrl: string | undefined;
          updateDraftAttachmentsFor(
            targetSessionId,
            (list) =>
              list.map((entry) => {
                if (entry.id !== item.id) return entry;
                if (response.kind === "file" && entry.previewUrl) {
                  downgradedPreviewUrl = entry.previewUrl;
                }
                const { previewUrl: _dropped, ...rest } = entry;
                return {
                  ...rest,
                  ...(response.kind === "image" && entry.previewUrl ? { previewUrl: entry.previewUrl } : {}),
                  status: "ready",
                  progress: 100,
                  isImage: response.kind === "image",
                  receiptId: response.receiptId,
                  uploaded: response,
                  error: undefined,
                  errorCode: undefined,
                };
              }),
            false,
          );
          if (downgradedPreviewUrl) {
            revokePreviewUrlIfUnused(downgradedPreviewUrl);
          }
        },
        onError(error) {
          if (!mounted.current) return;
          const code = error instanceof AttachmentUploadError ? error.code : undefined;
          const message = error instanceof AttachmentUploadError
            ? error.message
            : formatAttachmentError(undefined, error.message);
          updateDraftAttachmentsFor(
            targetSessionId,
            (list) =>
              list.map((entry) =>
                entry.id === item.id
                  ? {
                      ...entry,
                      status: "error",
                      error: message,
                      errorCode: code,
                    }
                  : entry,
              ),
            false,
          );
        },
      })
      .catch(() => {
        /* 取消与失败状态已通过 onError 收敛，避免产生未处理 Promise 拒绝。 */
      });
  }

  /** 向当前会话（或欢迎态）添加待上传附件并自动加入并发上传队列；不合规文件在上传前拦截并给出提示。 */
  function addAttachments(files: FileList | readonly File[]) {
    const fileArray = Array.from(files);
    if (fileArray.length === 0) return;
    const targetSessionId = selectedRef.current;
    if (creatingRef.current && targetSessionId === null) return;
    const validFiles: File[] = [];
    const rejections: string[] = [];
    for (const file of fileArray) {
      const reason = validateDraftFile(file);
      if (reason) {
        rejections.push(reason);
      } else {
        validFiles.push(file);
      }
    }
    if (rejections.length > 0) {
      const message = rejections.join("；");
      lastAttachmentNoticeRef.current = message;
      setNotice(message);
    } else if (lastAttachmentNoticeRef.current !== null) {
      const prevAttachmentNotice = lastAttachmentNoticeRef.current;
      lastAttachmentNoticeRef.current = null;
      setNotice((current) => (current === prevAttachmentNotice ? "" : current));
    }
    if (validFiles.length === 0) return;
    const created: DraftAttachment[] = validFiles.map((file) => {
      const normalizedMime = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
      const isImage = normalizedMime.startsWith("image/");
      let previewUrl: string | undefined;
      if (isImage) {
        previewUrl = URL.createObjectURL(file);
        objectUrlsRef.current.add(previewUrl);
      }
      return {
        id: crypto.randomUUID(),
        file,
        name: file.name || (isImage ? "image.png" : "attachment.bin"),
        size: file.size,
        mediaType: normalizedMime || "application/octet-stream",
        isImage,
        ...(previewUrl ? { previewUrl } : {}),
        status: "queued",
        progress: 0,
      };
    });
    updateDraftAttachmentsFor(targetSessionId, (list) => [...list, ...created], true);
    for (const item of created) {
      startAttachmentUpload(targetSessionId, item);
    }
  }

  /** 从当前会话（或欢迎态）草稿移除指定附件，若仍在上传则立即取消并释放预览 URL。 */
  function removeAttachment(id: string) {
    const targetSessionId = selectedRef.current;
    if (creatingRef.current && targetSessionId === null) return;
    uploaderRef.current?.cancel(id);
    const existing = getDraftAttachments(targetSessionId).find((item) => item.id === id);
    updateDraftAttachmentsFor(targetSessionId, (list) => list.filter((item) => item.id !== id), true);
    if (existing?.previewUrl) {
      revokePreviewUrlIfUnused(existing.previewUrl);
    }
  }

  /** 对当前会话（或欢迎态）草稿中上传失败的附件发起单条重试。 */
  function retryAttachment(id: string) {
    const targetSessionId = selectedRef.current;
    if (creatingRef.current && targetSessionId === null) return;
    const existing = getDraftAttachments(targetSessionId).find((item) => item.id === id);
    if (!existing) return;
    const reset: DraftAttachment = {
      ...existing,
      status: "queued",
      progress: 0,
      receiptId: undefined,
      uploaded: undefined,
      error: undefined,
      errorCode: undefined,
    };
    updateDraftAttachmentsFor(
      targetSessionId,
      (list) => list.map((item) => (item.id === id ? reset : item)),
      false,
    );
    startAttachmentUpload(targetSessionId, reset);
  }

  const attachments = selected !== null ? (draftAttachments[selected] ?? []) : welcomeAttachments;
  const attachmentBlockingReason = getAttachmentBlockingReason(attachments);
  const text = selected !== null ? (drafts[selected] ?? "") : welcomeDraft;
  function setText(value: string | ((current: string) => string)) {
    if (selected === null) {
      const next = typeof value === "function" ? value(welcomeDraftRef.current) : value;
      welcomeDraftRef.current = next;
      setWelcomeDraft(next);
      return;
    }
    draftRevisions.current[selected] = (draftRevisions.current[selected] ?? 0) + 1;
    const next = typeof value === "function" ? value(draftsRef.current[selected] ?? "") : value;
    draftsRef.current = { ...draftsRef.current, [selected]: next };
    setDrafts((previous) => ({ ...previous, [selected]: next }));
  }
  const [notice, setNotice] = useState("");
  const [creating, setCreating] = useState(false);
  /** 当前在右侧只读面板中钻取查看的子会话绑定；按 parentSessionId === selected 同步门控，消除切换父会话首帧闪现旧抽屉。 */
  const [inspectedSubagent, setInspectedSubagent] = useState<{
    parentSessionId: string;
    subagentSessionId: string;
  } | null>(null);
  useEffect(() => {
    setInspectedSubagent((current) => (current && current.parentSessionId === selected ? current : null));
  }, [selected]);
  const inspectedSubagentId =
    selected !== null && inspectedSubagent?.parentSessionId === selected
      ? inspectedSubagent.subagentSessionId
      : null;
  function openSubagent(subagentSessionId: string) {
    const parentSessionId = selectedRef.current;
    if (!parentSessionId) return;
    setInspectedSubagent({ parentSessionId, subagentSessionId });
  }
  function closeSubagent() {
    setInspectedSubagent(null);
  }
  /** 本窗口每次发起发送时递增，供消息流自动置底并恢复跟随。 */
  const [sendScrollToken, setSendScrollToken] = useState(0);
  selectedRef.current = selected;
  const controller = useRef<FollowController | null>(null);
  useEffect(() => {
    // 纯实时分片走首片直通 + 同帧 rAF 尾刷合并；其余提交立即取消挂起帧并同步生效。
    const scheduler = createStreamFrameScheduler<FollowState>({ commit(next) { setState(next); } });
    const instance = new FollowController({
      connect(id, callbacks) {
        const source = new EventSource(`${sessionPath(id)}/follow`);
        source.onmessage = (event) => {
          try {
            callbacks.frame(JSON.parse(event.data) as unknown);
          } catch {
            callbacks.error();
          }
        };
        source.onerror = () => callbacks.error();
        return { close: () => source.close() };
      },
      onState(next, meta) {
        // 纯分片只改变草稿，记录、审批、标题与提交确认均不变，可跳过这些副作用。
        if (meta?.kind === "chunk" && next.status === "ready") {
          scheduler.push(next, "chunk");
          return;
        }
        if (next.sessionId) {
          approvals.observe(next.sessionId, next.records);
          approvals.observeSubagentApprovals(next.subagents ?? [], next.subagentApprovals ?? [], next.status === "ready");
        }
        if (next.sessionId && next.records.length > 0) {
          const derived = deriveTitleFromRecords(next.records, next.inheritedEventCount);
          if (derived) recordTitle(next.sessionId, derived.title, derived.source);
        }
        scheduler.push(next, "sync");
        stateRef.current = next;
        if (next.sessionId) {
          const sessionId = next.sessionId;
          const projected = projectInbox(next.records, next.inheritedEventCount);
          const currentSub = submissionsRef.current[sessionId];
          if (currentSub) {
            const confirmed = confirmFromRecords(
              { ...currentSub, status: "sending" },
              next.records,
              next.inheritedEventCount,
            );
            if (confirmed.status === "accepted") {
              const hasLocalPreview = currentSub.attachments?.some((att) => att.type === "image" && Boolean(att.previewUrl)) ?? false;
              if (currentSub.status !== "accepted" || hasLocalPreview) {
                const cleanedAttachments = currentSub.attachments?.map((att): PendingAttachmentView =>
                  att.type === "image" ? { type: "image", attachment: att.attachment } : att,
                );
                setSessionSubmission(sessionId, {
                  ...currentSub,
                  status: "accepted",
                  error: undefined,
                  ...(cleanedAttachments ? { attachments: cleanedAttachments } : {}),
                });
              }
            }
          }
          // 先基于最新 ref 同步计算并落盘，再传纯值给 setState，避免 React 批处理延迟更新器导致异步守卫读到旧 ref。
          const pendingList = pendingQueueSubmissionsRef.current[sessionId];
          if (pendingList && pendingList.length > 0) {
            const settled = pendingList.filter((item) => projected.requests.has(item.requestId));
            const remaining = pendingList.filter((item) => !projected.requests.has(item.requestId));
            if (remaining.length !== pendingList.length) {
              const nextPending = remaining.length > 0
                ? { ...pendingQueueSubmissionsRef.current, [sessionId]: remaining }
                : Object.fromEntries(Object.entries(pendingQueueSubmissionsRef.current).filter(([key]) => key !== sessionId));
              pendingQueueSubmissionsRef.current = nextPending;
              setPendingQueueSubmissions(nextPending);
              for (const item of settled) {
                revokePendingViews(item.attachments);
              }
            }
          }
          // 仅在权威快照已就绪（ready）时执行闭世界对账；syncing 过渡空态代表未知而非权威空队列，不能误删未确认操作及原 operationId。
          if (next.status === "ready") {
            const currentActions = inboxActionsRef.current[sessionId];
            if (currentActions && Object.keys(currentActions).length > 0) {
              const reconciled = reconcileInboxActions(currentActions, projected);
              if (Object.keys(reconciled).length !== Object.keys(currentActions).length) {
                const nextActions = Object.keys(reconciled).length > 0
                  ? { ...inboxActionsRef.current, [sessionId]: reconciled }
                  : Object.fromEntries(Object.entries(inboxActionsRef.current).filter(([key]) => key !== sessionId));
                inboxActionsRef.current = nextActions;
                setInboxActions(nextActions);
              }
            }
          }
        }
      },
    });
    controller.current = instance;
    return () => {
      scheduler.dispose();
      instance.dispose();
      controller.current = null;
    };
  }, []);
  useEffect(() => {
    let active = true;
    if (selectionWrite) {
      controller.current?.select(null);
      void selectionWrite.then(() => {
        const current = directoryRef.current;
        if (!active || current.selected !== selected || current.selectionWrite !== selectionWrite) return;
        if (selected) controller.current?.select(selected);
        else updateDirectory({ ...current, selectionWrite: undefined });
      });
    } else {
      controller.current?.select(selected);
    }
    return () => { active = false; };
  }, [selected, selectionWrite]);
  useEffect(() => {
    const instance = new DirectoryController({
      connect(callbacks) {
        const source = new EventSource(`${api}/session-directory/events`);
        source.onmessage = (event) => { try { callbacks.frame(JSON.parse(event.data) as unknown); } catch { callbacks.error(); } };
        source.onerror = () => callbacks.error();
        return { close: () => source.close() };
      },
      async read(signal) {
        const response = await fetch(`${api}/sessions`, { cache: "no-store", signal });
        if (!response.ok) throw new Error("目录读取失败");
        return response.json() as Promise<unknown>;
      },
      onSnapshotStart: () => creationSequence.current,
      onFailure: () => setDirectoryFailed(true),
      onState(next: DirectoryState) {
        const current = directoryRef.current;
        const protectedIds = { ...current.protectedIds };
        for (const entry of next.sessions) {
          if (!next.errorOnly) delete protectedIds[entry.sessionId];
          if (!entry.blank) ownBlankIds.current.delete(entry.sessionId);
        }
        if (next.snapshotToken !== undefined) {
          for (const [id, sequence] of Object.entries(protectedIds)) if (sequence <= next.snapshotToken) delete protectedIds[id];
        }
        const entries = [...next.sessions];
        for (const entry of current.entries) if (Object.hasOwn(protectedIds, entry.sessionId) && !entries.some((item) => item.sessionId === entry.sessionId)) entries.push(entry);
        entries.sort(compareDirectoryEntries);
        const restoring = !initialized.current && selectionRevision.current === 0;
        const desired = restoring ? (initialHint.selection.sessionId ?? null) : current.selected;
        const selected = desired && entries.some((entry) => entry.sessionId === desired) ? desired : null;
        let selectionWrite = current.selectionWrite;
        if (restoring) selectionWrite = confirmInitialSelection(browserStorage(), initialHint, selected !== null) ?? undefined;
        else if (desired && !selected) {
          setNotice("");
          selectionWrite = saveSelection(browserStorage(), null) ?? undefined;
        }
        initialized.current = true;
        updateDirectory({ entries, selected, protectedIds, selectionWrite });
        setDirectoryFailed(false);
      },
    });
    directoryController.current = instance; instance.start();
    return () => { instance.dispose(); directoryController.current = null; };
  }, []);

  function confirmCreation(sessionId: string, revision: number) {
    const current = directoryRef.current;
    const exists = current.entries.some((entry) => entry.sessionId === sessionId);
    const now = Date.now();
    const entries = exists ? current.entries : [
      ...current.entries,
      { sessionId, createdAt: now, updatedAt: now, blank: true, running: false },
    ].sort(compareDirectoryEntries);
    const protectedIds = { ...current.protectedIds, [sessionId]: ++creationSequence.current };
    const selected = selectionRevision.current === revision ? sessionId : current.selected;
    let selectionWrite = current.selectionWrite;
    if (selectionRevision.current === revision && current.selected !== sessionId) {
      selectionRevision.current++;
      selectionWrite = saveSelection(browserStorage(), sessionId) ?? undefined;
    }
    updateDirectory({ entries, selected, protectedIds, selectionWrite });
  }

  function startNewSession() {
    const current = directoryRef.current;
    setNotice("");
    setFocusToken((value) => value + 1);
    if (current.selected === null) return;
    const entry = current.entries.find((item) => item.sessionId === current.selected);
    if (entry?.blank && ownBlankIds.current.has(current.selected)) return;
    setSelected(null);
  }

  function restoreRejectedDraft(
    id: string,
    content: string,
    draftItems: readonly DraftAttachment[],
    code?: string,
    errorText?: string,
  ) {
    draftsRef.current = { ...draftsRef.current, [id]: content };
    setDrafts((previous) => ({ ...previous, [id]: content }));
    if (draftItems.length > 0) {
      const restored = code === "attachment/receipt-invalid"
        ? draftItems.map((entry): DraftAttachment => ({
            ...entry,
            status: "error",
            receiptId: undefined,
            uploaded: undefined,
            error: errorText ?? formatAttachmentError(code),
            errorCode: code,
          }))
        : [...draftItems];
      updateDraftAttachmentsFor(id, () => restored, false);
    }
  }

  async function sendToSession(
    id: string,
    content: string,
    draftItems: readonly DraftAttachment[] = [],
    retryTarget?: Submission,
  ) {
    setSendScrollToken((value) => value + 1);
    const promptContent = retryTarget?.content ?? buildPromptContent(content, draftItems);
    const pendingViews = retryTarget?.attachments ?? toPendingAttachmentViews(draftItems);
    const item = makeSubmission(
      retryTarget ?? submissionsRef.current[id],
      content,
      () => crypto.randomUUID(),
      { content: promptContent, attachments: pendingViews },
    );
    setSessionSubmission(id, item);
    const draftRevision = draftRevisions.current[id] ?? 0;
    if (!retryTarget) {
      draftsRef.current = { ...draftsRef.current, [id]: "" };
      setDrafts((previous) => ({ ...previous, [id]: "" }));
      if (draftItems.length > 0) {
        updateDraftAttachmentsFor(id, () => [], false);
      }
    }
    setNotice("");
    try {
      const response = await fetch(`${sessionPath(id)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: item.requestId,
          content: promptContent,
        }),
      });
      if (response.status === 409) {
        if (submissionsRef.current[id]?.requestId === item.requestId && submissionsRef.current[id]?.status !== "accepted") {
          setSessionSubmission(id, { ...item, status: "busy" });
        }
        if (
          !retryTarget &&
          (draftRevisions.current[id] ?? 0) === draftRevision &&
          submissionsRef.current[id]?.requestId === item.requestId &&
          submissionsRef.current[id]?.status !== "accepted"
        ) {
          restoreRejectedDraft(id, content, draftItems);
        }
        if (selectedRef.current === id) {
          setNotice("助手正在处理，请等待或取消当前任务。");
        }
        return;
      }
      if (response.status === 400) {
        const { code, message } = await readErrorPayload(response);
        const readableError = formatAttachmentError(code, message);
        if (!retryTarget && (draftRevisions.current[id] ?? 0) === draftRevision) {
          restoreRejectedDraft(id, content, draftItems, code, readableError);
        } else if (retryTarget && (draftsRef.current[id] ?? "").length === 0 && content.length > 0) {
          draftsRef.current = { ...draftsRef.current, [id]: content };
          setDrafts((previous) => ({ ...previous, [id]: content }));
        }
        if (submissionsRef.current[id]?.requestId === item.requestId && submissionsRef.current[id]?.status !== "accepted") {
          setSessionSubmission(id, undefined);
        }
        if (selectedRef.current === id) {
          setNotice(readableError);
        }
        return;
      }
      if (!response.ok) throw new Error();
      promptResponseSchema.parse(await response.json());
      const titleText = content.trim()
        ? content
        : (deriveAttachmentFallbackTitle(pendingViews) ?? deriveAttachmentFallbackTitle(draftItems) ?? "");
      if (titleText) recordTitle(id, titleText, "first-message");
      if (submissionsRef.current[id]?.requestId === item.requestId) {
        setSessionSubmission(id, { ...submissionsRef.current[id]!, status: "accepted" });
      }
    } catch {
      if (submissionsRef.current[id]?.requestId === item.requestId && submissionsRef.current[id]?.status !== "accepted") {
        setSessionSubmission(id, { ...item, status: "uncertain" });
      }
    }
  }

  /** 对当前会话处于 `uncertain` 状态的空闲提交直接沿用原 `requestId` 与完整载荷重试。 */
  async function retrySubmission() {
    const id = selectedRef.current;
    if (!id) return;
    const current = submissionsRef.current[id];
    if (!current || current.status !== "uncertain") return;
    await sendToSession(id, current.text, [], current);
  }

  function updatePendingQueue(
    sessionId: string,
    updater: (list: readonly Submission[]) => Submission[],
  ) {
    const previous = pendingQueueSubmissionsRef.current;
    const current = previous[sessionId] ?? [];
    const nextList = updater(current);
    if (nextList === current) return;
    const updated = nextList.length > 0
      ? { ...previous, [sessionId]: nextList }
      : Object.fromEntries(Object.entries(previous).filter(([key]) => key !== sessionId));
    pendingQueueSubmissionsRef.current = updated;
    setPendingQueueSubmissions(updated);
  }

  function dismissPendingQueueSubmission(sessionId: string, requestId: string) {
    const target = (pendingQueueSubmissionsRef.current[sessionId] ?? []).find((item) => item.requestId === requestId);
    updatePendingQueue(sessionId, (list) => list.filter((item) => item.requestId !== requestId));
    revokePendingViews(target?.attachments);
  }

  function isRequestConfirmedInFollow(sessionId: string, requestId: string): boolean {
    const current = stateRef.current;
    if (current.sessionId !== sessionId) return false;
    return projectInbox(current.records, current.inheritedEventCount).requests.has(requestId);
  }

  /**
   * 以队列方式向指定会话提交普通消息，供运行态入队及已有待发项会话使用。
   * 仅更新 `pendingQueueSubmissions` 而不写入单次 `submissions`，避免在消息流与队列停靠区双重显示。
   */
  async function enqueueToSession(
    id: string,
    content: string,
    draftItems: readonly DraftAttachment[] = [],
    retryTarget?: Submission,
  ) {
    setSendScrollToken((value) => value + 1);
    const promptContent = retryTarget?.content ?? buildPromptContent(content, draftItems);
    const pendingViews = retryTarget?.attachments ?? toPendingAttachmentViews(draftItems);
    const payloadKey = serializePromptContent(promptContent);
    const idleUncertain = !retryTarget
      ? submissionsRef.current[id]
      : undefined;
    const idlePayloadKey = idleUncertain
      ? (idleUncertain.payloadKey ?? serializePromptContent(idleUncertain.content ?? [{ type: "text", text: idleUncertain.text }]))
      : undefined;
    const reuseIdleRequestId =
      idleUncertain?.status === "uncertain" && idlePayloadKey === payloadKey
        ? idleUncertain.requestId
        : undefined;
    if (reuseIdleRequestId) {
      setSessionSubmission(id, undefined);
    }
    const requestId = retryTarget?.requestId ?? reuseIdleRequestId ?? crypto.randomUUID();
    const draftRevision = draftRevisions.current[id] ?? 0;
    if (retryTarget) {
      updatePendingQueue(id, (list) =>
        list.map((item) =>
          item.requestId === requestId ? { ...item, status: "sending", error: undefined } : item,
        ),
      );
    } else {
      updatePendingQueue(id, (list) => [
        ...list,
        {
          requestId,
          text: content,
          status: "sending",
          content: promptContent,
          ...(pendingViews.length > 0 ? { attachments: pendingViews } : {}),
          payloadKey,
        },
      ]);
      draftsRef.current = { ...draftsRef.current, [id]: "" };
      setDrafts((previous) => ({ ...previous, [id]: "" }));
      if (draftItems.length > 0) {
        updateDraftAttachmentsFor(id, () => [], false);
      }
    }
    if (selectedRef.current === id) setNotice("");
    try {
      const response = await fetch(`${sessionPath(id)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId,
          content: promptContent,
        }),
      });
      // follow 先于 HTTP 响应确认并收敛后，迟到的响应不得将其重新插入队列占位。
      if (isRequestConfirmedInFollow(id, requestId)) return;
      if (response.status === 400) {
        const { code, message } = await readErrorPayload(response);
        const readableError = formatAttachmentError(code, message);
        if (!retryTarget && (draftRevisions.current[id] ?? 0) === draftRevision) {
          restoreRejectedDraft(id, content, draftItems, code, readableError);
        } else if (retryTarget && (draftsRef.current[id] ?? "").length === 0 && content.length > 0) {
          draftsRef.current = { ...draftsRef.current, [id]: content };
          setDrafts((previous) => ({ ...previous, [id]: content }));
        }
        updatePendingQueue(id, (list) => list.filter((item) => item.requestId !== requestId));
        revokePendingViews(pendingViews);
        if (selectedRef.current === id) {
          setNotice(readableError);
        }
        return;
      }
      if (response.status === 404 || response.status === 409) {
        const { code } = await readErrorPayload(response);
        const errorText = code === "agent_busy" ? "未受理（助手忙碌）" : "未受理";
        updatePendingQueue(id, (list) =>
          list.map((item) =>
            item.requestId === requestId ? { ...item, status: "rejected", error: errorText } : item,
          ),
        );
        return;
      }
      if (!response.ok) throw new Error();
      promptResponseSchema.parse(await response.json());
      const titleText = content.trim()
        ? content
        : (deriveAttachmentFallbackTitle(pendingViews) ?? deriveAttachmentFallbackTitle(draftItems) ?? "");
      if (titleText) recordTitle(id, titleText, "first-message");
      if (isRequestConfirmedInFollow(id, requestId)) return;
      // HTTP 202 先于 follow 到达时保留占位，直到 follow 交付对应 enqueue 再收敛，避免闪烁。
      updatePendingQueue(id, (list) =>
        list.map((item) =>
          item.requestId === requestId ? { ...item, status: "accepted", error: undefined } : item,
        ),
      );
    } catch {
      if (isRequestConfirmedInFollow(id, requestId)) return;
      updatePendingQueue(id, (list) =>
        list.map((item) =>
          item.requestId === requestId ? { ...item, status: "uncertain", error: undefined } : item,
        ),
      );
    }
  }

  /** 运行态 Composer 队列提交入口，沿用当前会话草稿与已就绪附件入队。 */
  function queueMessage(rawText?: string) {
    const id = selectedRef.current;
    if (!id) return;
    const content = rawText ?? draftsRef.current[id] ?? "";
    const currentAttachments = getDraftAttachments(id);
    const blocking = getAttachmentBlockingReason(currentAttachments);
    if (blocking) {
      setNotice(blocking);
      return;
    }
    if (!content.trim() && currentAttachments.length === 0) return;
    void enqueueToSession(id, content, currentAttachments);
  }

  function setSessionInboxAction(sessionId: string, itemId: string, nextAction: InboxActionState | undefined) {
    // 在调用 setState 前同步更新 ref，保证微任务中返回的 fetch 守卫始终读取最新 operationId。
    const previous = inboxActionsRef.current;
    const current = previous[sessionId] ?? {};
    const nextSession = { ...current };
    if (nextAction) nextSession[itemId] = nextAction;
    else delete nextSession[itemId];
    const updated = Object.keys(nextSession).length > 0
      ? { ...previous, [sessionId]: nextSession }
      : Object.fromEntries(Object.entries(previous).filter(([key]) => key !== sessionId));
    inboxActionsRef.current = updated;
    setInboxActions(updated);
  }

  async function runInboxAction(itemId: string, action: InboxActionKind, editText?: string) {
    const id = selectedRef.current;
    if (!id) return;
    const existing = inboxActionsRef.current[id]?.[itemId];
    // 仅当对同一动作（编辑须文本一致）的未知结果重试时复用 operationId；新文本编辑必须轮换新编号。
    const reuse =
      existing?.status === "uncertain" &&
      existing.action === action &&
      (action !== "edit" || existing.text === editText);
    const operationId = reuse ? existing.operationId : crypto.randomUUID();
    const nextAction: InboxActionState = {
      itemId,
      operationId,
      action,
      ...(editText !== undefined ? { text: editText } : {}),
      status: "sending",
    };
    setSessionInboxAction(id, itemId, nextAction);
    if (selectedRef.current === id) setNotice("");
    try {
      const response = await fetch(`${sessionPath(id)}/inbox/${encodeURIComponent(itemId)}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          action === "edit"
            ? { operationId, action, text: editText }
            : { operationId, action },
        ),
      });
      if (inboxActionsRef.current[id]?.[itemId]?.operationId !== operationId) return;
      if (response.status === 409) {
        const { code } = await readErrorPayload(response);
        // await 读取响应体期间可能已发起新的队列操作，必须复核 operationId 防止旧 409 误清后续操作。
        if (inboxActionsRef.current[id]?.[itemId]?.operationId !== operationId) return;
        setSessionInboxAction(id, itemId, undefined);
        if (selectedRef.current === id) {
          setNotice(
            code === "inbox/steer-unavailable"
              ? "当前无法引导该消息。"
              : code === "inbox/edit-unsupported"
                ? formatAttachmentError("inbox/edit-unsupported")
                : "该待发消息已被领取或移除。",
          );
        }
        return;
      }
      if (response.status === 400 || response.status === 404) {
        setSessionInboxAction(id, itemId, undefined);
        if (selectedRef.current === id) setNotice("队列操作未受理。");
        return;
      }
      if (!response.ok) throw new Error();
      promptResponseSchema.parse(await response.json());
      // 成功响应只结算本地操作状态，不覆盖权威队列投影。
      if (inboxActionsRef.current[id]?.[itemId]?.operationId === operationId) {
        setSessionInboxAction(id, itemId, undefined);
      }
    } catch {
      if (inboxActionsRef.current[id]?.[itemId]?.operationId !== operationId) return;
      const currentFollow = stateRef.current;
      if (
        currentFollow.sessionId === id &&
        projectInbox(currentFollow.records, currentFollow.inheritedEventCount).operations.has(operationId)
      ) {
        setSessionInboxAction(id, itemId, undefined);
        return;
      }
      setSessionInboxAction(id, itemId, { ...nextAction, status: "uncertain" });
    }
  }

  /** 对指定待发项发起行内编辑；若与上次未知编辑文本一致则复用原 `operationId`，否则轮换新编号。 */
  function editInboxItem(itemId: string, nextText: string) {
    void runInboxAction(itemId, "edit", nextText);
  }

  /** 对指定待发项发起移除操作。 */
  function removeInboxItem(itemId: string) {
    void runInboxAction(itemId, "remove");
  }

  /** 对 `next-turn` 待发项发起步间引导。 */
  function steerInboxItem(itemId: string) {
    void runInboxAction(itemId, "steer");
  }

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const id = selectedRef.current;
    const content = id !== null ? (draftsRef.current[id] ?? "") : welcomeDraftRef.current;
    const currentAttachments = getDraftAttachments(id);
    const blocking = getAttachmentBlockingReason(currentAttachments);
    if (blocking) {
      setNotice(blocking);
      return;
    }
    if (!content.trim() && currentAttachments.length === 0) return;
    if (id === null) {
      if (content.trim() === "/compact" && currentAttachments.length === 0) {
        setNotice("当前没有可压缩的会话，请先发送消息。");
        return;
      }
      if (creatingRef.current) return;
      const revision = selectionRevision.current;
      creatingRef.current = true;
      setCreating(true);
      setNotice("");
      try {
        const response = await fetch(`${api}/sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        if (!response.ok) throw new Error();
        const { sessionId } = createSessionResponseSchema.parse(
          await response.json(),
        );
        if (!mounted.current) return;
        ownBlankIds.current.add(sessionId);
        if (selectionRevision.current !== revision) {
          confirmCreation(sessionId, revision);
          return;
        }
        confirmCreation(sessionId, revision);
        selectedRef.current = sessionId;
        welcomeDraftRef.current = "";
        setWelcomeDraft("");
        updateDraftAttachmentsFor(null, () => [], false);
        creatingRef.current = false;
        setCreating(false);
        await sendToSession(sessionId, content, currentAttachments);
      } catch {
        if (mounted.current && selectionRevision.current === revision) {
          setNotice("创建会话失败，请重试。");
        }
      } finally {
        if (mounted.current && creatingRef.current) {
          creatingRef.current = false;
          setCreating(false);
        }
      }
      return;
    }
    if (content.trim() === "/compact" && currentAttachments.length === 0) {
      if (compaction.submit(id)) {
        draftsRef.current = { ...draftsRef.current, [id]: "" };
        setDrafts((previous) => ({ ...previous, [id]: "" }));
        setNotice("");
      }
      return;
    }
    const currentProjected = stateRef.current.sessionId === id
      ? projectInbox(stateRef.current.records, stateRef.current.inheritedEventCount)
      : emptyProjectedInbox;
    const hasPendingQueue =
      currentProjected.items.length > 0 || (pendingQueueSubmissionsRef.current[id]?.length ?? 0) > 0;
    if (hasPendingQueue) {
      await enqueueToSession(id, content, currentAttachments);
      return;
    }
    await sendToSession(id, content, currentAttachments);
  }
  async function cancel() {
    const id = selected;
    if (!id) return;
    try {
      const response = await fetch(`${sessionPath(id)}/cancel`, {
        method: "POST",
      });
      if (!response.ok) throw new Error();
      if (selectedRef.current === id) setNotice("已请求取消。");
    } catch {
      if (selectedRef.current === id) setNotice("取消请求失败，请重试。");
    }
  }
  const submission = selected ? submissions[selected] : undefined;
  // HTTP 确认不代表对应事件已到达，只有事件出现后才能移除占位。
  const confirmedRecord =
    submission &&
    state.sessionId === selected &&
    confirmFromRecords(
      { ...submission, status: "sending" },
      state.records,
      state.inheritedEventCount,
    ).status === "accepted";
  const visibleMessages = state.sessionId === selected ? messages(state) : [];
  const currentEntry = directory.entries.find((entry) => entry.sessionId === selected);
  const isTurnRunning = isSessionTurnRunning({
    selected,
    directoryRunning: directoryFailed ? undefined : currentEntry?.running,
    state,
    isCompacting: compaction.isCompacting,
    submissionStatus: submission?.status,
    confirmedRecord: Boolean(confirmedRecord),
  });
  const projectedInbox =
    selected !== null && state.sessionId === selected
      ? projectInbox(state.records, state.inheritedEventCount)
      : emptyProjectedInbox;
  const canSteer =
    selected !== null &&
    state.sessionId === selected &&
    state.status === "ready" &&
    hasActiveTurn(state.records, state.inheritedEventCount) &&
    !compaction.isCompacting;
  const sessionInboxActions = selected ? (inboxActions[selected] ?? {}) : {};
  const sessionPendingQueue = selected ? (pendingQueueSubmissions[selected] ?? []) : [];
  const queueItems: QueuedMessage[] = selected === null
    ? []
    : [
        ...projectedInbox.items.map((item): QueuedMessage => {
          const action = sessionInboxActions[item.id];
          const busy = action?.status === "sending";
          const statusLabel =
            action?.status === "sending"
              ? "发送中"
              : action?.status === "uncertain"
                ? "结果未知"
                : item.queue === "next-step"
                  ? "待生效引导"
                  : undefined;
          return {
            id: item.id,
            text: item.text,
            sessionId: selected,
            ...(item.attachments.length > 0 ? { attachments: item.attachments } : {}),
            queue: item.queue,
            statusLabel,
            canEdit: !busy && item.hasText,
            canRemove: !busy,
            canSteer: item.queue === "next-turn" && canSteer && !busy,
            onRetry:
              action?.status === "uncertain"
                ? () => void runInboxAction(item.id, action.action, action.text)
                : undefined,
          };
        }),
        ...sessionPendingQueue
          .filter((item) => !projectedInbox.requests.has(item.requestId))
          .map((item): QueuedMessage => ({
            id: `pending:${item.requestId}`,
            text: item.text,
            sessionId: selected,
            ...(item.attachments && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
            statusLabel:
              item.status === "uncertain"
                ? "结果未知"
                : item.status === "rejected"
                  ? (item.error ?? "未受理")
                  : "发送中",
            canEdit: false,
            canRemove: false,
            canSteer: false,
            onRetry:
              item.status === "uncertain"
                ? () => void enqueueToSession(selected, item.text, [], item)
                : undefined,
            onDismiss:
              item.status === "rejected"
                ? () => dismissPendingQueueSubmission(selected, item.requestId)
                : undefined,
          })),
      ];
  const subagents = selected !== null && state.sessionId === selected ? (state.subagents ?? []) : [];
  const subagentApprovals = selected !== null && state.sessionId === selected ? (state.subagentApprovals ?? []) : [];
  return { approvals, sessions, visibleEntries, titles, focusToken, startNewSession, selected, selectionClearPending: selected === null && selectionWrite !== undefined, directoryFailed, retryDirectory: () => directoryController.current?.retry(), setSelected, state, submissions, text, setText, attachments, addAttachments, removeAttachment, retryAttachment, attachmentBlockingReason, notifyAttachmentBlocked: setNotice, retrySubmission, notice, creating, controller, send, cancel, submission, confirmedRecord, visibleMessages, compaction, isTurnRunning, sendScrollToken, queueItems, queueMessage, editInboxItem, removeInboxItem, steerInboxItem, subagents, subagentApprovals, inspectedSubagentId, openSubagent, closeSubagent };
}
