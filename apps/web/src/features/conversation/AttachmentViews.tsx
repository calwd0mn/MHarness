import { useEffect, useRef } from "react";
import {
  attachmentDownloadUrl,
  formatAttachmentBytes,
  type DisplayAttachment,
  type DraftAttachment,
} from "../../session/attachments.ts";
import styles from "./AttachmentViews.module.css";

/** 原图 Lightbox 预览载荷。 */
export interface LightboxImage {
  readonly src: string;
  readonly alt: string;
}

/** `DraftAttachmentBar` 属性定义。 */
export interface DraftAttachmentBarProps {
  readonly attachments: readonly DraftAttachment[];
  readonly blockingReason?: string;
  /** 欢迎态建会话进行中时禁用附件移除与重试按钮，避免竞态修改。 */
  readonly disabled?: boolean;
  readonly onRemove: (id: string) => void;
  readonly onRetry: (id: string) => void;
}

/**
 * 渲染输入框上方的草稿附件栏：图片显示 64×64 缩略图，通用文件显示紧凑芯片，
 * 附带上传进度/状态、失败单条重试、移除按钮，以及阻断提交时的内联状态提示。
 * @returns 空附件列表时返回 `null`。
 */
export function DraftAttachmentBar({
  attachments,
  blockingReason,
  disabled = false,
  onRemove,
  onRetry,
}: DraftAttachmentBarProps) {
  if (attachments.length === 0) return null;

  return (
    <div className={styles["draft-bar"]}>
      <ul className={styles["draft-list"]} aria-label="草稿附件">
        {attachments.map((item) => {
          const statusText =
            item.status === "queued"
              ? "等待上传"
              : item.status === "uploading"
                ? `上传中 ${item.progress}%`
                : item.status === "ready"
                  ? "已就绪"
                  : (item.error ?? "上传失败");
          return (
            <li
              key={item.id}
              className={
                item.status === "error"
                  ? `${styles["draft-item"]} ${styles["draft-item-error"]}`
                  : styles["draft-item"]
              }
            >
              {item.isImage && item.previewUrl ? (
                <img
                  className={styles["draft-thumb"]}
                  src={item.previewUrl}
                  alt={item.name}
                />
              ) : (
                <span className={styles["file-badge"]} aria-hidden="true">
                  文件
                </span>
              )}
              <div className={styles["draft-meta"]}>
                <span className={styles["draft-name"]} title={item.name}>
                  {item.name}
                </span>
                <small className={styles["draft-status"]}>
                  {formatAttachmentBytes(item.size)} · {statusText}
                </small>
              </div>
              <div className={styles["draft-actions"]}>
                {item.status === "error" && (
                  <button
                    type="button"
                    className={styles["draft-btn"]}
                    aria-label={`重试 ${item.name}`}
                    disabled={disabled}
                    onClick={() => onRetry(item.id)}
                  >
                    重试
                  </button>
                )}
                <button
                  type="button"
                  className={styles["draft-btn"]}
                  aria-label={`移除 ${item.name}`}
                  disabled={disabled}
                  onClick={() => onRemove(item.id)}
                >
                  移除
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {blockingReason && (
        <p className={styles["blocking-notice"]} role="status">
          {blockingReason}
        </p>
      )}
    </div>
  );
}

/** `MessageAttachments` 属性定义。 */
export interface MessageAttachmentsProps {
  readonly sessionId: string | null;
  readonly attachments: readonly DisplayAttachment[];
  readonly onPreviewImage?: (image: LightboxImage) => void;
  readonly compact?: boolean;
}

/**
 * 渲染消息流与待发队列中的图片缩略图与通用文件芯片。
 * 本地未落盘占位图片优先使用暂态 `previewUrl`，权威图片与通用文件均通过会话作用域授权 URL 加载与下载。
 * @returns 空附件列表时返回 `null`。
 */
export function MessageAttachments({
  sessionId,
  attachments,
  onPreviewImage,
  compact = false,
}: MessageAttachmentsProps) {
  if (attachments.length === 0) return null;

  return (
    <div className={compact ? `${styles["message-attachments"]} ${styles["compact"]}` : styles["message-attachments"]}>
      {attachments.map((item, index) => {
        if (item.type === "image") {
          const localUrl = "previewUrl" in item ? item.previewUrl : undefined;
          const src = localUrl ?? (sessionId ? attachmentDownloadUrl(sessionId, item.attachment.attachmentId) : "");
          if (!src) return null;
          const alt = item.attachment.name ?? "图片附件";
          return (
            <button
              key={`${item.attachment.attachmentId}-${index}`}
              type="button"
              className={compact ? `${styles["image-thumb-btn"]} ${styles["image-thumb-compact"]}` : styles["image-thumb-btn"]}
              aria-label={`预览图片 ${alt}`}
              onClick={() => onPreviewImage?.({ src, alt })}
            >
              <img className={styles["image-thumb"]} src={src} alt={alt} />
            </button>
          );
        }

        const href = sessionId ? attachmentDownloadUrl(sessionId, item.attachment.attachmentId) : undefined;
        return (
          <a
            key={`${item.attachment.attachmentId}-${index}`}
            className={styles["file-chip"]}
            href={href}
            download={item.attachment.name}
          >
            <span className={styles["file-chip-name"]} title={item.attachment.name}>
              {item.attachment.name}
            </span>
            <small className={styles["file-chip-size"]}>
              {formatAttachmentBytes(item.attachment.bytes)}
            </small>
          </a>
        );
      })}
    </div>
  );
}

/** `ImageLightbox` 属性定义。 */
export interface ImageLightboxProps {
  readonly image: LightboxImage | null;
  readonly onClose: () => void;
}

/**
 * 原图 Lightbox 模态预览组件：打开时自动聚焦关闭按钮，支持按 `Escape` 或点击背景遮罩关闭，
 * 将 `Tab` / `Shift+Tab` 焦点锁定在模态框内部，并在关闭后恢复触发元素焦点。
 */
export function ImageLightbox({ image, onClose }: ImageLightboxProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!image) return;
    const active = document.activeElement;
    previousFocusRef.current = active instanceof HTMLElement ? active : null;
    closeButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        const container = dialogRef.current;
        const focusables = container
          ? Array.from(
              container.querySelectorAll<HTMLElement>(
                'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
              ),
            )
          : [];
        if (focusables.length === 0) {
          closeButtonRef.current?.focus();
          return;
        }
        const currentIndex = focusables.indexOf(document.activeElement as HTMLElement);
        const nextIndex = event.shiftKey
          ? (currentIndex <= 0 ? focusables.length - 1 : currentIndex - 1)
          : (currentIndex < 0 || currentIndex >= focusables.length - 1 ? 0 : currentIndex + 1);
        focusables[nextIndex]?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      previousFocusRef.current?.focus();
      previousFocusRef.current = null;
    };
  }, [image]);

  if (!image) return null;

  return (
    <div
      ref={dialogRef}
      className={styles["lightbox-backdrop"]}
      role="dialog"
      aria-modal="true"
      aria-label={image.alt}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onCloseRef.current();
        }
      }}
    >
      <div className={styles["lightbox-panel"]}>
        <button
          ref={closeButtonRef}
          type="button"
          className={styles["lightbox-close"]}
          aria-label="关闭预览"
          onClick={() => onCloseRef.current()}
        >
          关闭
        </button>
        <img className={styles["lightbox-image"]} src={image.src} alt={image.alt} />
      </div>
    </div>
  );
}
