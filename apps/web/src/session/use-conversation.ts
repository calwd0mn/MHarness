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
import { isSessionTurnRunning, lastTurn, messages } from "./view.ts";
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
  const compaction = useCompaction(selected, state, sessionPath);
  const [submissions, setSubmissions] = useState<Record<string, Submission>>(
    {},
  );
  const submissionsRef = useRef(submissions);
  submissionsRef.current = submissions;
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
        if (next.sessionId)
          setSubmissions((previous) => {
            const item = previous[next.sessionId!];
            if (!item) return previous;
            const confirmed = confirmFromRecords(
              item,
              next.records,
              next.inheritedEventCount,
            );
            return confirmed.status === item.status
              ? previous
              : { ...previous, [next.sessionId!]: confirmed };
          });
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
  return { approvals, sessions, visibleEntries, titles, focusToken, startNewSession, selected, selectionClearPending: selected === null && selectionWrite !== undefined, directoryFailed, retryDirectory: () => directoryController.current?.retry(), setSelected, state, submissions, text, setText, notice, creating, controller, send, cancel, submission, confirmedRecord, visibleMessages, compaction, isTurnRunning, sendScrollToken };
}
