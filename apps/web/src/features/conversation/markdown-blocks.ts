export interface MarkdownBlockSplit {
  closed: string[];
  active: string;
}

const OPEN_FENCE = /^ {0,3}(?:> ?)*[ \t]*(`{3,}|~{3,})(.*)$/;

function isClosingFence(line: string, marker: string, length: number): boolean {
  const match = /^ {0,3}(?:> ?)*[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  return match[1][0] === marker && match[1].length >= length;
}

function nextNonBlankLine(lines: readonly string[], fromIndex: number): string | undefined {
  for (let i = fromIndex; i < lines.length; i++) {
    const line = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
    if (!/^[ \t]*$/.test(line)) return line;
  }
  return undefined;
}

/**
 * 将流式 Markdown 按顶层块边界切分为已闭合前缀块与末尾活跃块。
 * 围栏代码块（含引用块/缩进列表内围栏）内部的空行不触发切分；未闭合围栏保留在活跃块中；
 * 单个末尾换行不构成空行，且后续为缩进续段或连续引用时不拆分当前块。
 * @param source - 当前累计的 Markdown 正文。
 * @returns closed 为已闭合的顶层块，active 为仍可能继续增长的末尾块。
 */
export function splitMarkdownBlocks(source: string): MarkdownBlockSplit {
  if (!source) return { closed: [], active: "" };
  const lines = source.split("\n");
  const closed: string[] = [];
  let current: string[] = [];
  let fenceMarker: string | null = null;
  let fenceLength = 0;

  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index];
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (fenceMarker !== null) {
      current.push(rawLine);
      if (isClosingFence(line, fenceMarker, fenceLength)) {
        fenceMarker = null;
        fenceLength = 0;
      }
      continue;
    }

    if (/^[ \t]*$/.test(line)) {
      if (index < lines.length - 1) {
        if (current.length > 0) {
          const upcoming = nextNonBlankLine(lines, index + 1);
          const currentFirst = current[0].endsWith("\r") ? current[0].slice(0, -1) : current[0];
          const continuesIndented = upcoming !== undefined && /^(?: {2,}|\t)/.test(upcoming);
          const continuesQuote = upcoming !== undefined && /^ {0,3}>/.test(currentFirst) && /^ {0,3}>/.test(upcoming);
          if (continuesIndented || continuesQuote) {
            current.push(rawLine);
          } else {
            closed.push(current.join("\n"));
            current = [];
          }
        }
      } else if (current.length > 0) {
        // 单个末尾换行（source 以 "\n" 结尾）：保留在当前活跃块中，避免未形成空行时提前冻结。
        current.push(rawLine);
      }
      continue;
    }

    const open = OPEN_FENCE.exec(line);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fenceMarker = open[1][0];
      fenceLength = open[1].length;
    }
    current.push(rawLine);
  }

  return {
    closed,
    active: current.join("\n"),
  };
}
