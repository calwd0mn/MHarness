import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { useImeGuard } from "../../components/ui/use-ime-guard.ts";
import type { DisplayAttachment } from "../../session/attachments.ts";
import { MessageAttachments, type LightboxImage } from "./AttachmentViews.tsx";
import styles from "./QueueDock.module.css";

/** 一条待发消息；数据由调用方持有，支持权威队列项与本地暂态占位项。 */
export type QueuedMessage = {
  id: string;
  text: string;
  /** 所属会话标识，用于加载权威附件缩略图与授权下载链接。 */
  sessionId?: string;
  /** 本条待发消息附带的图片或通用文件列表（支持权威块与本地暂态占位）。 */
  attachments?: readonly DisplayAttachment[];
  /** 所属权威队列阶段；本地尚未确认入队的占位项可省略。 */
  queue?: "next-step" | "next-turn";
  /** 展示在正文旁的状态标签（如「待生效引导」「发送中」「结果未知」）。 */
  statusLabel?: string;
  /** 是否允许行内编辑，默认为 true。 */
  canEdit?: boolean;
  /** 是否允许移除，默认为 true。 */
  canRemove?: boolean;
  /** 是否允许发起步间引导，默认为 true。 */
  canSteer?: boolean;
  /** 结果未知时提供的重试回调；存在时渲染「重试」按钮。 */
  onRetry?: () => void;
  /** 明确拒绝的本地占位项提供的关闭回调；存在时渲染「关闭」按钮。 */
  onDismiss?: () => void;
};

export type QueueDockProps = {
  items: readonly QueuedMessage[];
  /** 行内编辑保存；text 已去除首尾空白且非空、与原文不同。 */
  onEdit: (id: string, text: string) => void;
  onRemove: (id: string) => void;
  onSendNow: (id: string) => void;
  /** 单击待发队列中的图片缩略图时的原图预览回调。 */
  onPreviewImage?: (image: LightboxImage) => void;
};

/** 渲染受控待发消息队列：空队列不渲染，单条直出，多条默认折叠显示计数。
 * 组件只回报编辑、移除与立即发送意图，不修改队列数据。
 * @returns 队列停靠区域，或空队列时为 null。
 */
export function QueueDock({ items, onEdit, onRemove, onSendNow, onPreviewImage }: QueueDockProps) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const listId = useId();
  useEffect(() => {
    if (editing !== null && !items.some((item) => item.id === editing && (item.canEdit ?? true))) setEditing(null);
    if (items.length <= 1 && expanded) setExpanded(false);
  }, [items, editing, expanded]);
  if (items.length === 0) return null;
  const multiple = items.length > 1;
  const open = !multiple || expanded;
  return (
    <section className={"queue-dock " + styles.dock} aria-label="待发消息">
      {multiple && (
        <button type="button" className={styles.head} aria-expanded={expanded} aria-controls={listId} onClick={() => { setExpanded(!expanded); setEditing(null); }}>
          <Icon d="M6 4l4 4-4 4" />
          <span>{items.length} 条待发消息</span>
        </button>
      )}
      <ul id={listId} className={styles.list} hidden={!open}>
        {open && items.map((item) => (
          <QueueRow key={item.id} item={item} editing={editing === item.id} onStartEdit={() => setEditing(item.id)} onStopEdit={() => setEditing(null)} onEdit={onEdit} onRemove={onRemove} onSendNow={onSendNow} onPreviewImage={onPreviewImage} />
        ))}
      </ul>
    </section>
  );
}

type QueueRowProps = Pick<QueueDockProps, "onEdit" | "onRemove" | "onSendNow" | "onPreviewImage"> & {
  item: QueuedMessage;
  editing: boolean;
  onStartEdit(): void;
  onStopEdit(): void;
};

function QueueRow({ item, editing, onStartEdit, onStopEdit, onEdit, onRemove, onSendNow, onPreviewImage }: QueueRowProps) {
  const [draft, setDraft] = useState(item.text);
  const ime = useImeGuard();
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (!editing) {
      ime.reset();
      if (restoreFocus.current) {
        restoreFocus.current = false;
        editButtonRef.current?.focus();
      }
    }
  }, [editing]);
  function startEdit() { ime.reset(); setDraft(item.text); onStartEdit(); }
  function save(fromKeyboard = false) {
    const next = draft.trim();
    if (!next) return;
    if (fromKeyboard) restoreFocus.current = true;
    if (next !== item.text) onEdit(item.id, next);
    onStopEdit();
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape") {
      if (ime.isComposing(event)) return;
      event.preventDefault();
      restoreFocus.current = true;
      onStopEdit();
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || ime.isImeEnter(event)) return;
    // 非组合回车不插入换行；只有通过守卫的那一次才保存。
    event.preventDefault();
    if (ime.isCommitEnter(event)) save(true);
  }
  const canEdit = item.canEdit ?? true;
  const canRemove = item.canRemove ?? true;
  const canSteer = item.canSteer ?? true;
  const showSteerButton = canSteer || canEdit || canRemove;
  return (
    <li className={styles.item}>
      {editing ? (
        <div className={styles.body}>
          <textarea
            className={styles.editor}
            aria-label="编辑待发消息"
            rows={1}
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
          />
          {item.attachments && item.attachments.length > 0 && (
            <MessageAttachments
              sessionId={item.sessionId ?? null}
              attachments={item.attachments}
              onPreviewImage={onPreviewImage}
              compact
            />
          )}
        </div>
      ) : (
        <>
          <div className={styles.body}>
            {item.text && <p className={styles.preview} title={item.text}>{item.text}</p>}
            {item.attachments && item.attachments.length > 0 && (
              <MessageAttachments
                sessionId={item.sessionId ?? null}
                attachments={item.attachments}
                onPreviewImage={onPreviewImage}
                compact
              />
            )}
          </div>
          {item.statusLabel && <small className={styles.status}>{item.statusLabel}</small>}
        </>
      )}
      <div className={styles.actions}>
        {editing ? (
          <>
            <Action label="保存" disabled={!draft.trim()} onClick={() => save()}><Icon d="M3.5 8.5l3 3 6-7" /></Action>
            <Action label="取消编辑" onClick={onStopEdit}><Icon d="M4 4l8 8M12 4l-8 8" /></Action>
          </>
        ) : (
          <>
            {item.onRetry && <Action label="重试" onClick={item.onRetry}><Icon d="M12.5 8a4.5 4.5 0 1 1-1.3-3.2L13 6.5M13 3.5v3h-3" /></Action>}
            {item.onDismiss && <Action label="关闭" onClick={item.onDismiss}><Icon d="M4 4l8 8M12 4l-8 8" /></Action>}
            {canEdit && <Action ref={editButtonRef} label="编辑" onClick={startEdit}><Icon d="M10.5 3.5l2 2L6 12H4v-2z" /></Action>}
            {canRemove && <Action label="移除" tone="danger" onClick={() => onRemove(item.id)}><Icon d="M4 4l8 8M12 4l-8 8" /></Action>}
            {showSteerButton && <Action label="立即发送" disabled={!canSteer} onClick={() => onSendNow(item.id)}><Icon d="M8 13V3M4 7l4-4 4 4" /></Action>}
          </>
        )}
      </div>
    </li>
  );
}

function Action({ ref, label, tone, disabled, onClick, children }: { ref?: Ref<HTMLButtonElement>; label: string; tone?: "danger"; disabled?: boolean; onClick(): void; children: ReactNode }) {
  return <button ref={ref} type="button" className={styles.action} data-tone={tone} aria-label={label} title={label} disabled={disabled} onClick={onClick}>{children}</button>;
}

function Icon({ d }: { d: string }) {
  return <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d={d} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}
