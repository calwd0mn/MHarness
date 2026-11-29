import styles from "./ConversationView.module.css";
import { latestReasoningLine, projectTools, type ToolView } from "../../session/tools.ts";
import { ToolCard } from "./ToolCard.tsx";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type Ref } from "react";
import { AssistantMarkdown } from "./AssistantMarkdown.tsx";
import { Button } from "../../components/ui/Button.tsx";
import { DisclosureRow } from "../../components/ui/DisclosureRow.tsx";
import { StateDot } from "../../components/ui/StateDot.tsx";
import { useImeGuard } from "../../components/ui/use-ime-guard.ts";
import { formatRelativeTime, resolveSessionTitle } from "../../session/titles.ts";
import { commandCards, lastTurn } from "../../session/view.ts";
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

/** 显示所选会话标题、自然中文轮次状态及收起态侧栏展开入口。 */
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
}: Pick<
  ReturnType<typeof useConversation>,
  "selected" | "titles" | "state" | "compaction" | "selectionClearPending" | "directoryFailed" | "retryDirectory"
> & { sidebarOpen: boolean; onOpenSidebar: () => void; toggleRef?: Ref<HTMLButtonElement> }) {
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
      {!sidebarOpen && directoryFailed && <p role="alert">目录读取失败 <Button onClick={retryDirectory}>重试目录</Button></p>}
      {compaction.label && <p role="status">{compaction.label}</p>}
      {compaction.activityLabel && <p role="status">{compaction.activityLabel}</p>}
    </header>
  );
}

/** 显示当前会话消息与同步反馈。 */
export function MessageStream({ visibleMessages, submission, state, selected, confirmedRecord, notice, controller, setText, approvals, isTurnRunning, cancel, tools }: Pick<ReturnType<typeof useConversation>, "visibleMessages" | "submission" | "state" | "selected" | "confirmedRecord" | "notice" | "controller" | "setText" | "approvals" | "isTurnRunning" | "cancel"> & { tools?: readonly ToolView[] }) {
  const area = useRef<HTMLDivElement>(null);
  const positions = useRef<Record<string, { top: number; following: boolean }>>({});
  const [following, setFollowing] = useState(true);
  const restored = useRef<string | null>(null);
  useLayoutEffect(() => {
    const node = area.current;
    if (!node || !selected) return;
    restored.current = null;
    const saved = positions.current[selected] ?? { top: 0, following: true };
    setFollowing(saved.following);
    node.scrollTop = saved.following ? node.scrollHeight : saved.top;
  }, [selected]);
  useLayoutEffect(() => {
    const node = area.current;
    if (!node || !selected) return;
    if (state.sessionId === selected && state.status === "ready" && restored.current !== selected) {
      const saved = positions.current[selected];
      if (saved && !saved.following) node.scrollTop = saved.top;
      restored.current = selected;
    }
    const follow = () => { if (positions.current[selected]?.following !== false) node.scrollTop = node.scrollHeight; };
    follow();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(follow);
    const observeSize = () => { resize?.observe(node); for (const child of node.children) resize?.observe(child); };
    observeSize();
    const observer = new MutationObserver(() => { observeSize(); follow(); });
    observer.observe(node, { childList: true, subtree: true, characterData: true, attributes: true });
    return () => { observer.disconnect(); resize?.disconnect(); };
  }, [selected, state, visibleMessages]);
  function onScroll() {
    const node = area.current;
    if (!node || !selected) return;
    const next = node.scrollHeight - node.clientHeight - node.scrollTop <= 24;
    positions.current[selected] = { top: node.scrollTop, following: next };
    setFollowing(next);
  }
  function latest() {
    const node = area.current;
    if (!node || !selected) return;
    node.scrollTop = node.scrollHeight;
    positions.current[selected] = { top: node.scrollTop, following: true };
    setFollowing(true);
  }
  return (
    <div className={"messages " + styles["messages"]} aria-live="polite" ref={area} onScroll={onScroll}>
          {visibleMessages.length === 0 &&
            !submission &&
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
                return <ToolCard key={`${selected}:${entry.tool.key}`} tool={entry.tool} approvals={approvals} sessionId={selected ?? ""} />;
              }
              const message = entry.message;
              if (message.role === "系统") return <p key={message.key} role="status">{message.text}</p>;
              return (
                <article
                  key={message.key}
                  className={message.role === "你" ? "user " + styles.user : "assistant " + styles.assistant}
                >
                  <strong>{message.role}</strong>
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
                  {message.role === "助手" ? <AssistantMarkdown text={message.text} /> : <p>{message.text}</p>}
                  {message.note && <small>{message.note}</small>}
                </article>
              );
            })}
          {submission && !confirmedRecord && (
            <article className={"user " + styles["user"]}>
              <strong>你</strong>
              <p>{submission.text}</p>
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
                <Button onClick={() => setText(submission.text)}>
                  重试此消息
                </Button>
              )}
              {submission.status === "busy" && !isTurnRunning && (
                <Button onClick={() => void cancel()}>
                  取消任务
                </Button>
              )}
            </article>
          )}
          {notice && <p role="status">{notice}</p>}
          {!following && <Button className={"return-latest " + styles["return-latest"]} onClick={latest}>返回最新</Button>}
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

type ComposerProps = Pick<
  ReturnType<typeof useConversation>,
  "text" | "setText" | "selected" | "submission" | "send" | "cancel" | "creating" | "isTurnRunning"
> & {
  /** 递增时自动聚焦输入框（如点击「新建会话」后）。 */
  focusToken?: number;
  /** 预留：后续后端权威 Inbox 接入后允许运行期间入队。 */
  canQueueWhenRunning?: boolean;
  onQueue?: (text: string) => void;
};

/** 显示当前会话的受控输入区，支持自动增高、IME 守卫、欢迎态惰性发送与发送/取消合一主按钮。 */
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
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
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

  const canQueue = Boolean(canQueueWhenRunning && onQueue);
  const showCancel = isTurnRunning && !canQueue;
  const canSubmit = Boolean(text.trim() && !creating && submission?.status !== "sending");

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    // 运行态下拦截普通消息的表单提交以保护草稿，仅放行 /compact 兼容活动压缩期间的拒绝反馈。
    if (showCancel && text.trim() !== "/compact") return;
    if (isTurnRunning && canQueue) {
      onQueue!(text);
      return;
    }
    void send(event);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || ime.isImeEnter(event)) return;
    event.preventDefault();
    if (!ime.isCommitEnter(event)) return;
    if (showCancel || !canSubmit) return;
    if (isTurnRunning && canQueue) {
      onQueue!(text);
      return;
    }
    void send();
  }

  return (
    <form className={"composer " + styles["composer"]} onSubmit={onSubmit}>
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
        readOnly={creating}
        placeholder="输入消息…"
      />
      {showCancel ? (
        <Button
          type="button"
          className={"composer-action " + styles["composer-action"]}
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
    </form>
  );
}
