import { useEffect, useRef, useState } from "react";
import styles from "./features/conversation/ConversationView.module.css";
import { projectTools } from "./session/tools.ts";
import { useConversation } from "./session/use-conversation.ts";
import { ApprovalDock } from "./features/conversation/ApprovalDock.tsx";
import { ImageLightbox, type LightboxImage } from "./features/conversation/AttachmentViews.tsx";
import { QueueDock } from "./features/conversation/QueueDock.tsx";
import { SessionNavigation, ConversationHeader, MessageStream, Composer } from "./features/conversation/ConversationView.tsx";

/** 渲染会话页面并在卸载时释放订阅。 */
export function App() {
  const conversation = useConversation();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);
  const collapseBtnRef = useRef<HTMLButtonElement>(null);
  const expandBtnRef = useRef<HTMLButtonElement>(null);
  const restoreSidebarFocus = useRef(false);
  useEffect(() => {
    if (!restoreSidebarFocus.current) return;
    restoreSidebarFocus.current = false;
    (sidebarOpen ? collapseBtnRef : expandBtnRef).current?.focus();
  }, [sidebarOpen]);
  function toggleSidebar(next: boolean) {
    restoreSidebarFocus.current = true;
    setSidebarOpen(next);
  }
  const activeTools = conversation.state.sessionId === conversation.selected ? projectTools(conversation.state.records) : [];
  return (
    <main className={sidebarOpen ? "shell " + styles.shell : "shell shell-collapsed " + styles.shell + " " + styles["shell-collapsed"]}>
      <SessionNavigation {...conversation} open={sidebarOpen} onToggle={() => toggleSidebar(false)} toggleRef={collapseBtnRef} />
      <section className={"conversation " + styles.conversation}>
        <ConversationHeader {...conversation} sidebarOpen={sidebarOpen} onOpenSidebar={() => toggleSidebar(true)} toggleRef={expandBtnRef} />
        <MessageStream
          {...conversation}
          tools={activeTools}
          hasQueuedItems={conversation.queueItems.length > 0}
          onPreviewImage={setLightboxImage}
        />
        <ApprovalDock
          tools={activeTools}
          sessionId={conversation.selected}
          enabled={conversation.state.sessionId === conversation.selected && conversation.state.status === "ready"}
          approvals={conversation.approvals}
        />
        <QueueDock
          key={conversation.selected ?? "none"}
          items={conversation.queueItems}
          onEdit={conversation.editInboxItem}
          onRemove={conversation.removeInboxItem}
          onSendNow={conversation.steerInboxItem}
          onPreviewImage={setLightboxImage}
        />
        <Composer
          {...conversation}
          canQueueWhenRunning={true}
          onQueue={conversation.queueMessage}
          onAttachmentBlocked={conversation.notifyAttachmentBlocked}
        />
      </section>
      <ImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
    </main>
  );
}
