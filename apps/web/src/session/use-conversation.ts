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
};
const emptyProjectedInbox: ProjectedInbox = {
  nextTurn: [],
  nextStep: [],
  items: [],
  requests: new Set<string>(),
  operations: new Set<string>(),
};

async function readErrorCode(response: Response): Promise<string | undefined> {
  try {
    const data: unknown = await response.json();
    if (data && typeof data === "object" && "code" in data && typeof data.code === "string") {
      return data.code;
    }
  } catch {
    /* 响应正文非 JSON 时忽略错误码 */
  }
  return undefined;
}

/**
 * 管理会话目录、选中会话、渐进标题缓存及草稿。点击新建会话切回欢迎态并释放 follow，提交首条消息时惰性创建。
 * 本页选择需要保存时，follow 等待该次保存完成或失败后再打开。清空共享提示尚未完成时提供等待状态。
 * 目录同步失败时保留已展示目录和恢复提示，卸载时释放两条订阅。
 * @returns 页面状态和动作；目录重试独立于选中会话的 follow，草稿在页面存活期间按会话保存。
 */
export function useConversation() {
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
        if (next.sessionId) approvals.observe(next.sessionId, next.records);
        if (next.sessionId && next.records.length > 0) {
          const derived = deriveTitleFromRecords(next.records, next.inheritedEventCount);
          if (derived) recordTitle(next.sessionId, derived.title, derived.source);
        }
        scheduler.push(next, "sync");
        stateRef.current = next;
        if (next.sessionId) {
          const sessionId = next.sessionId;
          const projected = projectInbox(next.records, next.inheritedEventCount);
          setSubmissions((previous) => {
            const item = previous[sessionId];
            if (!item) return previous;
            const confirmed = confirmFromRecords(
              item,
              next.records,
              next.inheritedEventCount,
            );
            return confirmed.status === item.status
              ? previous
              : { ...previous, [sessionId]: confirmed };
          });
          // 先基于最新 ref 同步计算并落盘，再传纯值给 setState，避免 React 批处理延迟更新器导致异步守卫读到旧 ref。
          const pendingList = pendingQueueSubmissionsRef.current[sessionId];
          if (pendingList && pendingList.length > 0) {
            const remaining = pendingList.filter((item) => !projected.requests.has(item.requestId));
            if (remaining.length !== pendingList.length) {
              const nextPending = remaining.length > 0
                ? { ...pendingQueueSubmissionsRef.current, [sessionId]: remaining }
                : Object.fromEntries(Object.entries(pendingQueueSubmissionsRef.current).filter(([key]) => key !== sessionId));
              pendingQueueSubmissionsRef.current = nextPending;
              setPendingQueueSubmissions(nextPending);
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

  async function sendToSession(id: string, content: string) {
    setSendScrollToken((value) => value + 1);
    const item = makeSubmission(submissionsRef.current[id], content, () =>
      crypto.randomUUID(),
    );
    submissionsRef.current = { ...submissionsRef.current, [id]: item };
    setSubmissions((previous) => ({ ...previous, [id]: item }));
    const draftRevision = draftRevisions.current[id] ?? 0;
    draftsRef.current = { ...draftsRef.current, [id]: "" };
    setDrafts((previous) => ({ ...previous, [id]: "" }));
    setNotice("");
    try {
      const response = await fetch(`${sessionPath(id)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: item.requestId,
          content: [{ type: "text", text: content }],
        }),
      });
      if (response.status === 409) {
        setSubmissions((previous) =>
          previous[id]?.requestId === item.requestId &&
          previous[id].status !== "accepted"
            ? { ...previous, [id]: { ...item, status: "busy" } }
            : previous,
        );
        if ((draftRevisions.current[id] ?? 0) === draftRevision && submissionsRef.current[id]?.requestId === item.requestId && submissionsRef.current[id]?.status !== "accepted") {
          draftsRef.current = { ...draftsRef.current, [id]: content };
          setDrafts((previous) => ({ ...previous, [id]: content }));
        }
        if (selectedRef.current === id) {
          setNotice("助手正在处理，请等待或取消当前任务。");
        }
        return;
      }
      if (!response.ok) throw new Error();
      promptResponseSchema.parse(await response.json());
      recordTitle(id, content, "first-message");
      setSubmissions((previous) =>
        previous[id]?.requestId === item.requestId
          ? { ...previous, [id]: { ...item, status: "accepted" } }
          : previous,
      );
    } catch {
      setSubmissions((previous) =>
        previous[id]?.requestId === item.requestId &&
        previous[id].status !== "accepted"
          ? { ...previous, [id]: { ...item, status: "uncertain" } }
          : previous,
      );
    }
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
    updatePendingQueue(sessionId, (list) => list.filter((item) => item.requestId !== requestId));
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
  async function enqueueToSession(id: string, content: string, retryRequestId?: string) {
    setSendScrollToken((value) => value + 1);
    const idleUncertain = !retryRequestId
      ? submissionsRef.current[id]
      : undefined;
    const reuseIdleRequestId =
      idleUncertain?.status === "uncertain" && idleUncertain.text === content
        ? idleUncertain.requestId
        : undefined;
    if (reuseIdleRequestId) {
      const nextSubmissions = Object.fromEntries(
        Object.entries(submissionsRef.current).filter(([key]) => key !== id),
      );
      submissionsRef.current = nextSubmissions;
      setSubmissions(nextSubmissions);
    }
    const requestId = retryRequestId ?? reuseIdleRequestId ?? crypto.randomUUID();
    if (retryRequestId) {
      updatePendingQueue(id, (list) =>
        list.map((item) =>
          item.requestId === requestId ? { ...item, status: "sending", error: undefined } : item,
        ),
      );
    } else {
      updatePendingQueue(id, (list) => [...list, { requestId, text: content, status: "sending" }]);
      draftsRef.current = { ...draftsRef.current, [id]: "" };
      setDrafts((previous) => ({ ...previous, [id]: "" }));
    }
    if (selectedRef.current === id) setNotice("");
    try {
      const response = await fetch(`${sessionPath(id)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId,
          content: [{ type: "text", text: content }],
        }),
      });
      // follow 先于 HTTP 响应确认并收敛后，迟到的响应不得将其重新插入队列占位。
      if (isRequestConfirmedInFollow(id, requestId)) return;
      if (response.status === 400 || response.status === 404 || response.status === 409) {
        const code = await readErrorCode(response);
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
      recordTitle(id, content, "first-message");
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

  /** 运行态 Composer 队列提交入口，沿用当前会话草稿入队。 */
  function queueMessage(rawText?: string) {
    const id = selectedRef.current;
    if (!id) return;
    const content = rawText ?? draftsRef.current[id] ?? "";
    if (!content.trim()) return;
    void enqueueToSession(id, content);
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
        const code = await readErrorCode(response);
        // await 读取响应体期间可能已发起新的队列操作，必须复核 operationId 防止旧 409 误清后续操作。
        if (inboxActionsRef.current[id]?.[itemId]?.operationId !== operationId) return;
        setSessionInboxAction(id, itemId, undefined);
        if (selectedRef.current === id) {
          setNotice(
            code === "inbox/steer-unavailable"
              ? "当前无法引导该消息。"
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
    if (!content.trim()) return;
    if (id === null) {
      if (content.trim() === "/compact") {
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
        creatingRef.current = false;
        setCreating(false);
        await sendToSession(sessionId, content);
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
    if (content.trim() === "/compact") {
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
      await enqueueToSession(id, content);
      return;
    }
    await sendToSession(id, content);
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
            queue: item.queue,
            statusLabel,
            canEdit: !busy,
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
                ? () => void enqueueToSession(selected, item.text, item.requestId)
                : undefined,
            onDismiss:
              item.status === "rejected"
                ? () => dismissPendingQueueSubmission(selected, item.requestId)
                : undefined,
          })),
      ];
  return { approvals, sessions, visibleEntries, titles, focusToken, startNewSession, selected, selectionClearPending: selected === null && selectionWrite !== undefined, directoryFailed, retryDirectory: () => directoryController.current?.retry(), setSelected, state, submissions, text, setText, notice, creating, controller, send, cancel, submission, confirmedRecord, visibleMessages, compaction, isTurnRunning, sendScrollToken, queueItems, queueMessage, editInboxItem, removeInboxItem, steerInboxItem };
}
