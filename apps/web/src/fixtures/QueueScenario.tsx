import { useState } from "react";
import { Button } from "../components/ui/Button.tsx";
import { QueueDock, type QueuedMessage } from "../features/conversation/QueueDock.tsx";
import styles from "./QueueScenario.module.css";

const samples: QueuedMessage[] = [
  { id: "q1", text: "先把上一步的测试结果整理成表格" },
  { id: "q2", text: "然后检查待发队列在窄屏下的省略与按钮可达性，这是一条故意写得很长的待发消息，用来验证单行预览不会撑破布局" },
  { id: "q3", text: "最后给出下一步建议" },
];

/** 夹具中的待发队列演示：本地状态模拟调用方，预设空/单条/多条并记录回调。 */
export function QueueScenario() {
  const [items, setItems] = useState<QueuedMessage[]>(samples);
  const [log, setLog] = useState<string[]>([]);
  const record = (line: string) => setLog((current) => [line, ...current].slice(0, 8));
  return (
    <main className={styles.page}>
      <h1>待发队列预览</h1>
      <div role="group" aria-label="队列条数" className={styles.presets}>
        <Button onClick={() => setItems([])}>空队列</Button>
        <Button onClick={() => setItems(samples.slice(0, 1))}>单条</Button>
        <Button onClick={() => setItems(samples)}>多条</Button>
      </div>
      <QueueDock
        items={items}
        onEdit={(id, text) => { setItems((current) => current.map((item) => (item.id === id ? { ...item, text } : item))); record(`编辑 ${id}：${text}`); }}
        onRemove={(id) => { setItems((current) => current.filter((item) => item.id !== id)); record(`移除 ${id}`); }}
        onSendNow={(id) => { setItems((current) => current.filter((item) => item.id !== id)); record(`立即发送 ${id}`); }}
      />
      <ol aria-label="回调记录" className={styles.log}>
        {log.map((line, index) => <li key={`${index}:${line}`}>{line}</li>)}
      </ol>
    </main>
  );
}
