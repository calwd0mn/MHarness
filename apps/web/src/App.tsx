import { useEffect, useRef, useState } from "react";
import styles from "./features/conversation/ConversationView.module.css";
import { useConversation } from "./session/use-conversation.ts";
import { SessionNavigation, ConversationHeader, MessageStream, Composer } from "./features/conversation/ConversationView.tsx";

/** 渲染会话页面并在卸载时释放订阅。 */
export function App() {
  const conversation = useConversation();
  const [sidebarOpen, setSidebarOpen] = useState(true);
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
  return (
    <main className={sidebarOpen ? "shell " + styles.shell : "shell shell-collapsed " + styles.shell + " " + styles["shell-collapsed"]}>
      <SessionNavigation {...conversation} open={sidebarOpen} onToggle={() => toggleSidebar(false)} toggleRef={collapseBtnRef} />
      <section className={"conversation " + styles.conversation}>
        <ConversationHeader {...conversation} sidebarOpen={sidebarOpen} onOpenSidebar={() => toggleSidebar(true)} toggleRef={expandBtnRef} />
        <MessageStream {...conversation} />
        <Composer {...conversation} />
      </section>
    </main>
  );
}
