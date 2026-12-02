import { useEffect, useRef, useState } from "react";
import styles from "./features/conversation/ConversationView.module.css";
import { projectTools } from "./session/tools.ts";
import { useConversation } from "./session/use-conversation.ts";
import { ApprovalDock } from "./features/conversation/ApprovalDock.tsx";
import { ImageLightbox, type LightboxImage } from "./features/conversation/AttachmentViews.tsx";
import { QueueDock } from "./features/conversation/QueueDock.tsx";
import { SubagentDrawer } from "./features/conversation/SubagentDrawer.tsx";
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
  const inspectedSubagent = conversation.inspectedSubagentId
    ? conversation.subagents.find((item) => item.subagentSessionId === conversation.inspectedSubagentId)
    : undefined;
  const drawerOpen = Boolean(conversation.selected && conversation.inspectedSubagentId);
  const shellClassName = sidebarOpen
    ? drawerOpen
      ? `shell ${styles.shell} ${styles["shell-with-drawer"]}`
      : `shell ${styles.shell}`
    : drawerOpen
      ? `shell shell-collapsed ${styles.shell} ${styles["shell-collapsed"]} ${styles["shell-collapsed-with-drawer"]}`
      : `shell shell-collapsed ${styles.shell} ${styles["shell-collapsed"]}`;
  return (
    <main className={shellClassName}>
      <SessionNavigation {...conversation} open={sidebarOpen} onToggle={() => toggleSidebar(false)} toggleRef={collapseBtnRef} />
      <section className={"conversation " + styles.conversation}>
        <ConversationHeader
          {...conversation}
          sidebarOpen={sidebarOpen}
          onOpenSidebar={() => toggleSidebar(true)}
          toggleRef={expandBtnRef}
          onOpenSubagent={conversation.openSubagent}
        />
        <MessageStream
          {...conversation}
          tools={activeTools}
          hasQueuedItems={conversation.queueItems.length > 0}
          onPreviewImage={setLightboxImage}
          onOpenSubagent={conversation.openSubagent}
        />
        <ApprovalDock
          tools={activeTools}
          sessionId={conversation.selected}
          enabled={conversation.state.sessionId === conversation.selected && conversation.state.status === "ready"}
          approvals={conversation.approvals}
          subagentApprovals={conversation.subagentApprovals}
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
          onPreviewImage={setLightboxImage}
        />
      </section>
      {drawerOpen && conversation.inspectedSubagentId && (
        <SubagentDrawer
          subagentSessionId={conversation.inspectedSubagentId}
          summary={inspectedSubagent}
          approvals={conversation.approvals}
          onClose={conversation.closeSubagent}
          onPreviewImage={setLightboxImage}
        />
      )}
      <ImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
    </main>
  );
}
