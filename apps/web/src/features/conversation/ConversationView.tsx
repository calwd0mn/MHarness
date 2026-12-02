import styles from "./ConversationView.module.css";
import type { SubagentSummary } from "@mharness/session/contracts";
import { latestReasoningLine, projectTools, type ToolView } from "../../session/tools.ts";
import { ToolCard } from "./ToolCard.tsx";
import { SubagentCatalogAction } from "./SubagentCatalogAction.tsx";
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent, type Ref } from "react";
import { AssistantMarkdown } from "./AssistantMarkdown.tsx";
import { DraftAttachmentBar, MessageAttachments, type LightboxImage } from "./AttachmentViews.tsx";
import type { DraftAttachment } from "../../session/attachments.ts";
import { Button } from "../../components/ui/Button.tsx";
import { DisclosureRow } from "../../components/ui/DisclosureRow.tsx";
import { StateDot } from "../../components/ui/StateDot.tsx";
import { useImeGuard } from "../../components/ui/use-ime-guard.ts";
import { formatRelativeTime, resolveSessionTitle } from "../../session/titles.ts";
import { activeTurnInfo, commandCards, formatElapsedDuration, lastTurn, resolveTurnStartEpochMs } from "../../session/view.ts";
import type { useConversation } from "../../session/use-conversation.ts";

function ReasoningIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="5" stroke="currentColor" strokeWidth="1.25" />
      <path d="M8 5.5v2.75l1.75 1.25" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CommandIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M5 5l3 3-3 3M9 11h3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}


/** 显示最近一次有效非空目录及新建入口；收起时返回 null 以释放网格列宽。 */
export function SessionNavigation({
  visibleEntries,
  titles,
  selected,
  setSelected,
  startNewSession,
  directoryFailed,
  retryDirectory,
  open,
  onToggle,
  toggleRef,
}: Pick<
  ReturnType<typeof useConversation>,
  "visibleEntries" | "titles" | "selected" | "setSelected" | "startNewSession" | "directoryFailed" | "retryDirectory"
> & { open: boolean; onToggle: () => void; toggleRef?: Ref<HTMLButtonElement> }) {
  if (!open) return null;
  return (
    <aside className={"sidebar " + styles["sidebar"]}>
        <div className={"brand " + styles["brand"]}>
          <span className={"brand-mark " + styles["brand-mark"]} aria-hidden="true">
            M
          </span>
          <h1>MHarness</h1>
        </div>
        <Button
          className={"new-session " + styles["new-session"]}
          onClick={() => startNewSession()}
        >
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M8 3v10M3 8h10"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
          新建会话
        </Button>
        <Button ref={toggleRef} aria-expanded={open} onClick={onToggle}>收起会话导航</Button>
        <div className={"session-directory " + styles["session-directory"]}>
          <h2 className={"section-label " + styles["section-label"]}>会话</h2>
          {directoryFailed && <p role="alert">目录读取失败 <Button onClick={retryDirectory}>重试目录</Button></p>}
          <nav className={"session-list " + styles["session-list"]} aria-label="会话">
            {visibleEntries.map((entry) => (
              <Button
                key={entry.sessionId}
                data-session-id={entry.sessionId}
                className={selected === entry.sessionId ? "selected " + styles.selected : ""}
                aria-current={selected === entry.sessionId ? "page" : undefined}
                onClick={() => setSelected(entry.sessionId)}
              >
                <span className={styles["session-row-top"]}>
                  <span className={styles["session-title"]}>{resolveSessionTitle(titles, entry.sessionId)}</span>
                  {entry.running && <StateDot state="ongoing" label="运行中" />}
                </span>
                <small className={styles["session-time"]}>{formatRelativeTime(entry.updatedAt)}</small>
              </Button>
            ))}
          </nav>
          {visibleEntries.length === 0 && <p className={"directory-empty " + styles["directory-empty"]}>还没有会话</p>}
        </div>
      </aside>
  );
}

/** 显示所选会话标题、自然中文轮次状态、子 Agent 目录入口及收起态侧栏展开入口。 */
export function ConversationHeader({
  selected,
  titles,
  state,
  compaction,
  selectionClearPending,
  directoryFailed,
  retryDirectory,
  sidebarOpen,
  onOpenSidebar,
  toggleRef,
  subagents,
  inspectedSubagentId,
  onOpenSubagent,
}: Pick<
  ReturnType<typeof useConversation>,
  "selected" | "titles" | "state" | "compaction" | "selectionClearPending" | "directoryFailed" | "retryDirectory"
> & {
  sidebarOpen: boolean;
  onOpenSidebar: () => void;
  toggleRef?: Ref<HTMLButtonElement>;
  /** 当前父会话关联的子 Agent 摘要列表。 */
  subagents?: readonly SubagentSummary[];
  /** 当前右侧面板正在查看的子会话标识。 */
  inspectedSubagentId?: string | null;
  /** 点击子 Agent 目录项后打开右侧只读面板。 */
  onOpenSubagent?: (subagentSessionId: string) => void;
}) {
  return (
    <header className={"conversation-header " + styles["conversation-header"]}>
      <div className={styles["header-main"]}>
        {!sidebarOpen && (
          <Button
            ref={toggleRef}
            className={"sidebar-toggle " + styles["sidebar-toggle"]}
            aria-expanded={false}
            onClick={onOpenSidebar}
          >
            展开会话导航
          </Button>
        )}
        {selected ? (
          <div>
            <h2>{resolveSessionTitle(titles, selected)}</h2>
            <p>
              {state.sessionId !== selected || state.status === "syncing" || state.status === "idle"
                ? "正在同步"
                : state.status === "ready"
                  ? (lastTurn(state.records) ?? "已连接")
                  : "同步失败"}
            </p>
          </div>
        ) : selectionClearPending ? (
          <p role="status">正在清除恢复提示</p>
        ) : null}
      </div>
      <div className={styles["header-actions"]}>
        {!sidebarOpen && directoryFailed && <p role="alert">目录读取失败 <Button onClick={retryDirectory}>重试目录</Button></p>}
        {compaction.label && <p role="status">{compaction.label}</p>}
        {compaction.activityLabel && <p role="status">{compaction.activityLabel}</p>}
        {selected && subagents && subagents.length > 0 && onOpenSubagent && (
          <SubagentCatalogAction
            key={selected ?? "none"}
            subagents={subagents}
            inspectedSubagentId={inspectedSubagentId}
            onSelect={onOpenSubagent}
          />
        )}
      </div>
    </header>
  );
}

/** 运行 Turn 尾部的流光状态提示；满 15 秒附加耗时，合成小整数时间戳回退到本窗口首次观察时间。 */
function TurnRunningFooter({ label, eventTime }: { label: string; eventTime?: number }) {
  const [observedAt] = useState(() => Date.now());
  const [now, setNow] = useState(observedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const elapsed = now - resolveTurnStartEpochMs(eventTime, observedAt, now);
  return (
    <div className={"turn-status " + styles["turn-status"]}>
      <span className={styles["turn-status-label"]} role="status" aria-live="polite">{label}</span>
      {elapsed >= 15_000 && (
        <span className={styles["turn-status-elapsed"]} aria-hidden="true" aria-live="off">
          {" · "}
          {formatElapsedDuration(elapsed)}
        </span>
      )}
    </div>
  );
}

type ScrollLedger = { top: number; maxTop: number; matchMaxTop: boolean };

/** 显示当前会话消息与同步反馈；单一持久 ResizeObserver 驱动跟随置底，程序滚动账本避免误判用户上滚；支持只读模式供子会话面板复用。 */
export function MessageStream({
  visibleMessages,
  submission,
  state,
  selected,
  confirmedRecord,
  notice,
  controller,
  setText,
  approvals,
  isTurnRunning,
  cancel,
  tools,
  sendScrollToken,
  compaction,
  hasQueuedItems,
  retrySubmission,
  onPreviewImage,
  readOnly = false,
  subagents,
  onOpenSubagent,
}: Pick<
  ReturnType<typeof useConversation>,
  "visibleMessages" | "state" | "selected" | "controller" | "isTurnRunning"
> &
  Partial<
    Pick<
      ReturnType<typeof useConversation>,
      "submission" | "confirmedRecord" | "notice" | "setText" | "cancel" | "sendScrollToken" | "compaction"
    >
  > & {
    approvals: Pick<ReturnType<typeof useConversation>["approvals"], "get">;
    tools?: readonly ToolView[];
    /** 当前会话存在待发队列项时隐藏空会话引导文案。 */
    hasQueuedItems?: boolean;
    /** 重试处于 `uncertain` 态的空闲提交（沿用原 `requestId` 与完整载荷）。 */
    retrySubmission?: () => void | Promise<void>;
    /** 单击图片缩略图时的原图预览回调。 */
    onPreviewImage?: (image: LightboxImage) => void;
    /** 只读观察模式（如子 Agent 钻取面板），隐藏父交互空态与重试/取消控件。 */
    readOnly?: boolean;
    /** 当前父会话聚合的子 Agent 摘要列表，供 `delegate_task` 委托卡使用。 */
    subagents?: readonly SubagentSummary[];
    /** 点击 `delegate_task` 委托卡时打开右侧只读面板的回调。 */
    onOpenSubagent?: (subagentSessionId: string) => void;
  }) {
  const area = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const positions = useRef<Record<string, { top: number; following: boolean }>>({});
  const [following, setFollowing] = useState(true);
  const restored = useRef<string | null>(null);
  const ledger = useRef<ScrollLedger | null>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  /** 程序化设置滚动位置；位置实际变化时记录账本，供随后异步到达的 scroll 事件识别。 */
  function programScroll(node: HTMLDivElement, top: number, matchMaxTop = false) {
    const before = node.scrollTop;
    node.scrollTop = top;
    if (node.scrollTop !== before) {
      ledger.current = { top: node.scrollTop, maxTop: Math.max(0, node.scrollHeight - node.clientHeight), matchMaxTop };
    }
  }
  function scrollToBottom(node: HTMLDivElement, sessionId: string) {
    programScroll(node, node.scrollHeight, true);
    positions.current[sessionId] = { top: node.scrollTop, following: true };
  }
  useLayoutEffect(() => {
    const node = area.current;
    ledger.current = null;
    restored.current = null;
    if (!selected) {
      setFollowing(true);
      return;
    }
    if (!node) return;
    const saved = positions.current[selected] ?? { top: 0, following: true };
    setFollowing(saved.following);
    if (saved.following) scrollToBottom(node, selected);
    else programScroll(node, saved.top);
  }, [selected]);
  useLayoutEffect(() => {
    const node = area.current;
    if (!node || !selected) return;
    if (state.sessionId === selected && state.status === "ready" && restored.current !== selected) {
      const saved = positions.current[selected];
      if (saved && !saved.following) programScroll(node, saved.top);
      restored.current = selected;
    }
    // jsdom 等环境不会自动触发 ResizeObserver，内容更新时在跟随模式下同步置底。
    if (positions.current[selected]?.following !== false) scrollToBottom(node, selected);
  }, [selected, state, visibleMessages]);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const node = area.current;
      const id = selectedRef.current;
      if (!node || !id) return;
      if (positions.current[id]?.following !== false) scrollToBottom(node, id);
    });
    if (area.current) observer.observe(area.current);
    if (column.current) observer.observe(column.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const node = area.current;
    const id = selectedRef.current;
    if (!sendScrollToken || !node || !id) return;
    scrollToBottom(node, id);
    setFollowing(true);
  }, [sendScrollToken]);
  function onScroll() {
    const node = area.current;
    if (!node || !selected) return;
    const recorded = ledger.current;
    ledger.current = null;
    // 快照尚未安装恢复前忽略浏览器因空画面收缩触发的夹紧 scroll，防止覆写目标会话已保存的阅读位置。
    if (state.sessionId !== selected || restored.current !== selected) return;
    const top = node.scrollTop;
    if (recorded && (Math.abs(top - recorded.top) <= 1 || (recorded.matchMaxTop && Math.abs(top - recorded.maxTop) <= 1))) return;
    const next = node.scrollHeight - node.clientHeight - top <= 24;
    positions.current[selected] = { top, following: next };
    setFollowing(next);
  }
  function latest() {
    const node = area.current;
    if (!node || !selected) return;
    scrollToBottom(node, selected);
    setFollowing(true);
  }
  const turnInfo = state.sessionId === selected ? activeTurnInfo(state.records, state.inheritedEventCount) : undefined;
  return (
    <div className={"messages " + styles["messages"]} aria-live="polite" ref={area} onScroll={onScroll}>
      <div className={"messages-column " + styles["messages-column"]} ref={column}>
          {!readOnly &&
            visibleMessages.length === 0 &&
            !submission &&
            !hasQueuedItems &&
            !state.agentError &&
            (!selected ||
              (state.sessionId === selected && state.status === "ready")) && (
              <div className={"empty-state " + styles["empty-state"]}>
                <h3>{selected ? "发送第一条消息" : "开始一个会话"}</h3>
                <p>
                  {selected
                    ? "在下方输入内容，开始本次对话。"
                    : "在下方直接输入消息，即可开始新对话。"}
                </p>
              </div>
            )}
          {state.sessionId === selected && state.status === "failed" && (
            <p className={"error " + styles["error"]}>
              {state.error}{" "}
              <Button onClick={() => controller.current?.retry()}>
                重新同步
              </Button>
            </p>
          )}
          {state.sessionId === selected && state.agentError && (
            <p className={"error " + styles["error"]}>执行错误：{state.agentError}</p>
          )}
          {[...visibleMessages.map((message) => ({ kind: "message" as const, order: message.order, message })),
            ...(state.sessionId === selected ? commandCards(state) : []).map((card) => ({ kind: "command" as const, order: card.order, card })),
            ...(tools ?? (state.sessionId === selected ? projectTools(state.records) : [])).map((tool) => ({ kind: "tool" as const, order: tool.order, tool }))]
            .sort((a, b) => a.order - b.order).map((entry) => {
              if (entry.kind === "command") {
                const label = entry.card.args ? `/${entry.card.name}${entry.card.args}` : `/${entry.card.name}`;
                const multiline = entry.card.result.includes("\n");
                const expandable = Boolean(entry.card.summary || multiline);
                return (
                  <article key={`${selected}:command:${entry.card.id}`} className={"command-card " + styles["command-card"]}>
                    <DisclosureRow
                      icon={<CommandIcon />}
                      label={label}
                      summary={entry.card.result}
                      state={entry.card.state}
                      className="command-row"
                    >
                      {expandable ? (
                        <div className={styles["command-detail"]}>
                          {multiline && <p>{entry.card.result}</p>}
                          {entry.card.summary && <AssistantMarkdown text={entry.card.summary} />}
                        </div>
                      ) : undefined}
                    </DisclosureRow>
                  </article>
                );
              }
              if (entry.kind === "tool") {
                return (
                  <ToolCard
                    key={`${selected}:${entry.tool.key}`}
                    tool={entry.tool}
                    approvals={approvals}
                    sessionId={selected ?? ""}
                    subagents={subagents}
                    onOpenSubagent={onOpenSubagent}
                  />
                );
              }
              const message = entry.message;
              if (message.role === "系统") return <p key={message.key} role="status">{message.text}</p>;
              return (
                <article
                  key={message.key}
                  className={message.role === "你" ? "user " + styles.user : "assistant " + styles.assistant}
                  aria-label={message.role === "你" ? "用户消息" : "助手回复"}
                >
                  {message.reasoning && (
                    <DisclosureRow
                      icon={<ReasoningIcon />}
                      label="推理"
                      summary={latestReasoningLine(message.reasoning, message.note === "正在生成")}
                      state={message.note === "正在生成" ? "ongoing" : undefined}
                      className={"reasoning-row " + styles["reasoning-row"]}
                    >
                      <p className={styles["reasoning-body"]}>{message.reasoning}</p>
                    </DisclosureRow>
                  )}
                  {message.role === "助手" ? (
                    <AssistantMarkdown text={message.text} streaming={message.note === "正在生成"} />
                  ) : (
                    <>
                      {message.text && <p>{message.text}</p>}
                      {message.attachments && message.attachments.length > 0 && (
                        <MessageAttachments
                          sessionId={selected}
                          attachments={message.attachments}
                          onPreviewImage={onPreviewImage}
                        />
                      )}
                    </>
                  )}
                  {message.note && <small>{message.note}</small>}
                </article>
              );
            })}
          {!readOnly && submission && !confirmedRecord && (
            <article className={"user " + styles["user"]} aria-label="用户消息">
              {submission.text && <p>{submission.text}</p>}
              {submission.attachments && submission.attachments.length > 0 && (
                <MessageAttachments
                  sessionId={selected}
                  attachments={submission.attachments}
                  onPreviewImage={onPreviewImage}
                />
              )}
              <small>
                {submission.status === "busy"
                  ? "未受理，请等待后重试"
                  : submission.status === "uncertain"
                    ? "发送结果未知，可重试"
                    : submission.status === "accepted"
                      ? "已受理，等待同步"
                      : "正在发送"}
              </small>
              {(submission.status === "uncertain" ||
                submission.status === "busy") && (
                <Button
                  onClick={() => {
                    if (submission.status === "uncertain" && retrySubmission) {
                      void retrySubmission();
                    } else {
                      setText?.(submission.text);
                    }
                  }}
                >
                  重试此消息
                </Button>
              )}
              {submission.status === "busy" && !isTurnRunning && cancel && (
                <Button onClick={() => void cancel()}>
                  取消任务
                </Button>
              )}
            </article>
          )}
          {!readOnly && notice && <p role="status">{notice}</p>}
          {selected && isTurnRunning && (
            <TurnRunningFooter
              key={`${selected}:${turnInfo?.turn ?? "pending"}:${compaction?.isCompacting ? "compact" : "turn"}`}
              label={compaction?.isCompacting ? "正在压缩上下文…" : "正在思考…"}
              eventTime={turnInfo?.time}
            />
          )}
      </div>
      {selected && !following && <Button className={"return-latest " + styles["return-latest"]} aria-label="返回最新" onClick={latest}>返回最新</Button>}
        </div>
  );
}

function SendIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 8h9M8.5 4l4 4-4 4"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="4.5" y="4.5" width="7" height="7" rx="1.25" fill="currentColor" />
    </svg>
  );
}

function AttachIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M11.5 5.5l-4.6 4.6a1.75 1.75 0 0 1-2.48-2.48l5.3-5.3a2.75 2.75 0 0 1 3.9 3.9l-5.3 5.3a3.75 3.75 0 0 1-5.3-5.3l4.6-4.6"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

type ComposerProps = Pick<
  ReturnType<typeof useConversation>,
  "text" | "setText" | "selected" | "submission" | "send" | "cancel" | "creating" | "isTurnRunning"
> & {
  /** 递增时自动聚焦输入框（如点击「新建会话」后）。 */
  focusToken?: number;
  /** 运行期间允许非空草稿通过队列提交。 */
  canQueueWhenRunning?: boolean;
  onQueue?: (text: string) => void;
  /** 当前草稿附件列表。 */
  attachments?: readonly DraftAttachment[];
  /** 添加待上传附件回调（支持选文件、粘贴与拖拽）。 */
  addAttachments?: (files: FileList | readonly File[]) => void;
  /** 移除指定草稿附件回调。 */
  removeAttachment?: (id: string) => void;
  /** 重试上传失败的草稿附件回调。 */
  retryAttachment?: (id: string) => void;
  /** 存在上传中或失败附件时的阻断提示文案。 */
  attachmentBlockingReason?: string;
  /** 处于阻断态时按 Enter 触发的可选提示回调。 */
  onAttachmentBlocked?: (reason: string) => void;
  /** 单击草稿区图片缩略图时的原图预览回调。 */
  onPreviewImage?: (image: LightboxImage) => void;
};

/** 显示当前会话的受控输入区，支持自动增高、IME 守卫、附件选择/粘贴/拖拽、提交门禁与发送/取消合一主按钮。 */
export function Composer({
  text,
  setText,
  selected,
  submission,
  send,
  cancel,
  creating,
  isTurnRunning,
  focusToken,
  canQueueWhenRunning,
  onQueue,
  attachments,
  addAttachments,
  removeAttachment,
  retryAttachment,
  attachmentBlockingReason,
  onAttachmentBlocked,
  onPreviewImage,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const ime = useImeGuard();

  useEffect(() => {
    ime.reset();
  }, [selected]);

  useEffect(() => {
    if (focusToken && focusToken > 0) {
      textareaRef.current?.focus();
    }
  }, [focusToken]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) {
      el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
    }
  }, [text, selected]);

  const draftAttachments = attachments ?? [];
  const hasAttachments = draftAttachments.length > 0;
  // 运行态只要存在任一草稿附件（即使尚在上传或失败）也视为有草稿，避免误切回「取消任务」。
  const hasDraft = Boolean(text.trim() || hasAttachments);
  const isCompactCommand = text.trim() === "/compact" && !hasAttachments;
  const blocked = Boolean(attachmentBlockingReason);
  const canQueue = Boolean(canQueueWhenRunning && onQueue);
  // 运行态下若不允许入队或草稿为空则显示停止按钮；有草稿且允许入队时切换为发送按钮。
  const showCancel = isTurnRunning && (!canQueue || !hasDraft);
  const canSubmit = Boolean(hasDraft && !blocked && !creating && (isTurnRunning && canQueue ? true : submission?.status !== "sending"));

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked) {
      onAttachmentBlocked?.(attachmentBlockingReason!);
      return;
    }
    if (!canSubmit) return;
    // 运行态下拦截普通消息的表单提交以保护草稿，仅放行 /compact 兼容活动压缩期间的拒绝反馈。
    if (showCancel && !isCompactCommand) return;
    if (isTurnRunning && canQueue && !isCompactCommand) {
      onQueue!(text);
      return;
    }
    void send(event);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || ime.isImeEnter(event)) return;
    event.preventDefault();
    if (!ime.isCommitEnter(event)) return;
    if (blocked) {
      onAttachmentBlocked?.(attachmentBlockingReason!);
      return;
    }
    if (showCancel || !canSubmit) return;
    if (isTurnRunning && canQueue && !isCompactCommand) {
      onQueue!(text);
      return;
    }
    void send();
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!addAttachments || creating) return;
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files: File[] = [];
    if (clipboard.items && clipboard.items.length > 0) {
      for (const item of Array.from(clipboard.items)) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    } else if (clipboard.files && clipboard.files.length > 0) {
      files.push(...Array.from(clipboard.files));
    }
    if (files.length === 0) return;
    addAttachments(files);
    const plainText = clipboard.getData("text/plain");
    // 仅在纯文件粘贴时阻止默认行为；混合剪贴板放行文本粘贴同时添加文件。
    if (!plainText) {
      event.preventDefault();
    }
  }

  function onDragOver(event: DragEvent<HTMLFormElement>) {
    if (!addAttachments || creating) return;
    const types = event.dataTransfer?.types;
    if (types && !Array.from(types).includes("Files")) return;
    event.preventDefault();
    setDragging(true);
  }

  function onDragLeave(event: DragEvent<HTMLFormElement>) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragging(false);
    }
  }

  function onDrop(event: DragEvent<HTMLFormElement>) {
    if (!addAttachments || creating) return;
    setDragging(false);
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      event.preventDefault();
      addAttachments(files);
    }
  }

  return (
    <form
      className={dragging ? `composer ${styles["composer"]} ${styles["composer-dragging"]}` : "composer " + styles["composer"]}
      data-dragging={dragging ? "true" : undefined}
      onSubmit={onSubmit}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {hasAttachments && (
        <DraftAttachmentBar
          attachments={draftAttachments}
          blockingReason={attachmentBlockingReason}
          disabled={creating}
          onRemove={(id) => removeAttachment?.(id)}
          onRetry={(id) => retryAttachment?.(id)}
          onPreviewImage={onPreviewImage}
        />
      )}
      <div className={styles["composer-row"]}>
        {addAttachments && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className={styles["file-input"]}
              aria-hidden="true"
              tabIndex={-1}
              onChange={(event) => {
                const files = event.target.files;
                if (files && files.length > 0) {
                  addAttachments(files);
                }
                event.target.value = "";
              }}
            />
            <Button
              type="button"
              className={styles["attach-button"]}
              aria-label="添加附件"
              title="添加附件"
              disabled={creating}
              onClick={() => fileInputRef.current?.click()}
            >
              <AttachIcon />
            </Button>
          </>
        )}
        <label htmlFor="prompt">消息</label>
        <textarea
          ref={textareaRef}
          id="prompt"
          rows={1}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onCompositionStart={ime.onCompositionStart}
          onCompositionEnd={ime.onCompositionEnd}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          readOnly={creating}
          placeholder="输入消息…"
        />
        {showCancel ? (
          <Button
            type="button"
            className={`composer-action ${styles["composer-action"]} ${styles["composer-action-cancel"]}`}
            aria-label="取消任务"
            title="取消任务"
            disabled={!selected}
            onClick={() => void cancel()}
          >
            <StopIcon />
          </Button>
        ) : (
          <Button
            type="submit"
            className={"composer-action " + styles["composer-action"]}
            aria-label="发送"
            title="发送"
            disabled={!canSubmit}
          >
            <SendIcon />
          </Button>
        )}
      </div>
    </form>
  );
}
