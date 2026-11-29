import { Button } from "../../components/ui/Button.tsx";
import { isValidElement, memo, useMemo, useState, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import styles from "./AssistantMarkdown.module.css";
import { splitMarkdownBlocks } from "./markdown-blocks.ts";

const remarkPlugins = [remarkGfm];

function safeLink(url: string): boolean {
  return /^(https?:\/\/|mailto:|#)/i.test(url);
}

function extractCodeMeta(children: ReactNode): { code: string; lang: string } {
  if (!isValidElement<{ children?: ReactNode; className?: string }>(children)) {
    return { code: "", lang: "" };
  }
  const raw = children.props.children;
  const code = typeof raw === "string"
    ? raw
    : Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string").join("") : "";
  const match = /language-([^\s]+)/.exec(children.props.className ?? "");
  return { code, lang: match ? match[1] : "" };
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [feedback, setFeedback] = useState("");
  const { code, lang } = extractCodeMeta(children);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setFeedback("已复制");
    } catch {
      setFeedback("复制失败");
    }
  }
  return (
    <div className={styles.code}>
      <div className={styles.codeHeader} data-code-lang={lang}>
        <span className={styles.codeLang}>{lang || "代码"}</span>
        <div className={styles.codeActions}>
          {feedback && <span className={styles.codeFeedback} role="status">{feedback}</span>}
          <Button type="button" className={styles.copyButton} onClick={() => void copy()}>
            复制
          </Button>
        </div>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

const components: Components = {
  a: ({ href, children }) =>
    href ? (
      <a
        href={href}
        target={/^https?:\/\//i.test(href) ? "_blank" : undefined}
        rel={/^https?:\/\//i.test(href) ? "noreferrer noopener" : undefined}
      >
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  table: ({ children }) => (
    <div className={styles.tableWrap}>
      <table>{children}</table>
    </div>
  ),
  img: ({ alt }) => <>{alt}</>,
};

function transformUrl(url: string): string {
  return safeLink(url) ? url : "";
}

const MarkdownBlock = memo(function MarkdownBlock({ text }: { text: string }) {
  return (
    <Markdown skipHtml remarkPlugins={remarkPlugins} urlTransform={transformUrl} components={components}>
      {text}
    </Markdown>
  );
});

/** 将助手正文解析为安全 GFM Markdown，并为代码块提供语言顶栏与复制反馈。
 * 流式阶段按顶层块边界冻结前序已闭合块，仅重解析尾部活跃块；结算后整篇完整渲染。
 * @param props - text 为助手正文；streaming 为真时启用块级冻结。原始 HTML 不执行，仅允许 HTTP(S)、mailto 和页内链接。
 * @returns 可阅读的 Markdown 内容及代码复制操作。
 */
export const AssistantMarkdown = memo(function AssistantMarkdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const split = useMemo(() => (streaming ? splitMarkdownBlocks(text) : null), [streaming, text]);

  if (!split) {
    return (
      <div className={styles.markdown}>
        <MarkdownBlock text={text} />
      </div>
    );
  }

  return (
    <div className={styles.markdown}>
      {split.closed.map((block, index) => (
        <MarkdownBlock key={`closed-${index}`} text={block} />
      ))}
      {split.active && <MarkdownBlock key="active" text={split.active} />}
    </div>
  );
});
