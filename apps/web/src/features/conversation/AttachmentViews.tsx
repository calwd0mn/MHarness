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
  /** 已弃用：阻断提交状态由发送按钮禁用态与附件蒙版表达，不再渲染底部整行提示文案。 */
  readonly blockingReason?: string;
  /** 欢迎态建会话进行中时禁用附件移除与重试按钮，避免竞态修改。 */
  readonly disabled?: boolean;
  readonly onRemove: (id: string) => void;
  readonly onRetry: (id: string) => void;
  /** 单击草稿区图片缩略图时的原图预览回调。 */
  readonly onPreviewImage?: (image: LightboxImage) => void;
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path
        d="M3 3l6 6M9 3l-6 6"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

function RetryIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M12.5 8a4.5 4.5 0 1 1-1.32-3.18M12.5 3.5v2.75H9.75"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4.5 2.5h4.75L12.5 5.75V13.5h-8v-11Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path d="M9 2.5V6h3.5" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
    </svg>
  );
}

function CircularProgress({
  progress,
  indeterminate,
  size = 32,
  label,
}: {
  readonly progress: number;
  readonly indeterminate: boolean;
  readonly size?: number;
  readonly label: string;
}) {
  const strokeWidth = size >= 28 ? 3 : 2.25;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, Math.round(progress)));
  // 排队或 0% 时保留一小段可见弧并配合旋转动画，避免进度环看起来静止。
  const effectiveRatio = indeterminate || clamped === 0 ? 0.25 : clamped / 100;
  const dashOffset = circumference * (1 - effectiveRatio);
  return (
    <svg
      className={
        indeterminate || clamped === 0
          ? `${styles["progress-ring"]} ${styles["progress-ring-spin"]}`
          : styles["progress-ring"]
      }
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
    >
      <circle
        className={styles["progress-track"]}
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        strokeWidth={strokeWidth}
      />
      <circle
        className={styles["progress-indicator"]}
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
      />
    </svg>
  );
}

/**
 * 渲染输入框上方的紧凑草稿附件栏：图片显示 64×64 圆角缩略图，上传中覆以半透明蒙版与居中圆形进度条，
 * 成功后移除蒙版，悬停或聚焦时在右上角显示圆形移除按钮并在上方气泡仅展示文件名（失败态展示失败原因与重试入口）；
 * 通用文件显示仅含文件名的紧凑芯片并复用一致交互。
 * @returns 空附件列表时返回 `null`。
 */
export function DraftAttachmentBar({
  attachments,
  disabled = false,
  onRemove,
  onRetry,
  onPreviewImage,
}: DraftAttachmentBarProps) {
  if (attachments.length === 0) return null;

  return (
    <div className={styles["draft-bar"]}>
      <ul className={styles["draft-list"]} aria-label="草稿附件">
        {attachments.map((item) => {
          const isUploading = item.status === "queued" || item.status === "uploading";
          const isError = item.status === "error";
          const tooltipId = `draft-tooltip-${item.id}`;
          const tooltipText = isError ? (item.error ?? "上传失败") : item.name;
          const progressLabel = item.status === "queued"
            ? `等待上传 ${item.name}`
            : `上传中 ${item.name} ${item.progress}%`;

          if (item.isImage && item.previewUrl) {
            return (
              <li
                key={item.id}
                className={
                  isError
                    ? `${styles["draft-item"]} ${styles["draft-image-item"]} ${styles["draft-item-error"]}`
                    : `${styles["draft-item"]} ${styles["draft-image-item"]}`
                }
              >
                <div className={styles["draft-thumb-frame"]}>
                  <button
                    type="button"
                    className={styles["draft-thumb-trigger"]}
                    aria-label={`预览图片 ${item.name}`}
                    aria-describedby={tooltipId}
                    onClick={() => onPreviewImage?.({ src: item.previewUrl!, alt: item.name })}
                  >
                    <img
                      className={styles["draft-thumb"]}
                      src={item.previewUrl}
                      alt={item.name}
                    />
                  </button>
                  {isUploading && (
                    <div className={styles["upload-mask"]}>
                      <CircularProgress
                        progress={item.progress}
                        indeterminate={item.status === "queued"}
                        size={32}
                        label={progressLabel}
                      />
                    </div>
                  )}
                  {isError && (
                    <div className={`${styles["upload-mask"]} ${styles["upload-mask-error"]}`}>
                      <button
                        type="button"
                        className={styles["draft-retry-icon"]}
                        aria-label={`重试 ${item.name}`}
                        title="重试上传"
                        disabled={disabled}
                        onClick={() => onRetry(item.id)}
                      >
                        <RetryIcon />
                      </button>
                    </div>
                  )}
                </div>
                <span id={tooltipId} className={styles["draft-tooltip"]} role="tooltip">
                  <span className={styles["draft-tooltip-text"]}>{tooltipText}</span>
                </span>
                <button
                  type="button"
                  className={styles["draft-remove"]}
                  aria-label={`移除 ${item.name}`}
                  title={`移除 ${item.name}`}
                  disabled={disabled}
                  onClick={() => onRemove(item.id)}
                >
                  <CloseIcon />
                </button>
              </li>
            );
          }

          return (
            <li
              key={item.id}
              className={
                isError
                  ? `${styles["draft-item"]} ${styles["draft-file-item"]} ${styles["draft-item-error"]}`
                  : `${styles["draft-item"]} ${styles["draft-file-item"]}`
              }
            >
              <div className={styles["draft-file-body"]} tabIndex={0} aria-describedby={tooltipId}>
                <span className={styles["draft-file-leading"]}>
                  {isUploading ? (
                    <CircularProgress
                      progress={item.progress}
                      indeterminate={item.status === "queued"}
                      size={18}
                      label={progressLabel}
                    />
                  ) : isError ? (
                    <button
                      type="button"
                      className={styles["draft-file-retry"]}
                      aria-label={`重试 ${item.name}`}
                      title="重试上传"
                      disabled={disabled}
                      onClick={() => onRetry(item.id)}
                    >
                      <RetryIcon />
                    </button>
                  ) : (
                    <FileIcon />
                  )}
                </span>
                <span className={styles["draft-name"]}>
                  {item.name}
                </span>
              </div>
              <span id={tooltipId} className={styles["draft-tooltip"]} role="tooltip">
                <span className={styles["draft-tooltip-text"]}>{tooltipText}</span>
              </span>
              <button
                type="button"
                className={styles["draft-remove"]}
                aria-label={`移除 ${item.name}`}
                title={`移除 ${item.name}`}
                disabled={disabled}
                onClick={() => onRemove(item.id)}
              >
                <CloseIcon />
              </button>
            </li>
          );
        })}
      </ul>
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
