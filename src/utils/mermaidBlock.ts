const MERMAID_FENCE_LANGS = new Set(["mermaid", "mermaidjs", "mmd", "flowchart", "graph", "diagram"]);

const MERMAID_DIAGRAM_START_RE =
  /^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie(?:Title)?|gitGraph|mindmap|timeline|sankey(?:-beta)?|block(?:-beta)?|quadrantChart|xychart-(?:beta|v2)|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|requirementDiagram|architecture-(?:beta|v2)|packet(?:-beta)?|kanban|zenuml|radar(?:-beta)?|treemap(?:-beta)?)\b/i;

const FLOWCHART_DIRECTION_RE = /^(?:flowchart|graph)\s+(?:TB|TD|BT|RL|LR)\b/i;

const PROGRAMMING_FENCE_LANG_RE =
  /^(?:python|py|javascript|js|typescript|ts|tsx|jsx|ruby|rb|go|golang|rust|rs|java|kotlin|kt|swift|php|c\+\+|cpp|c#|cs|sql|bash|sh|zsh|fish|powershell|ps1|json|yaml|yml|html|css|scss|less|dockerfile|makefile|lua|r|scala|perl|vue|svelte)\b/i;

/** 跳过前导空行、YAML frontmatter（`--- ... ---`）、`%%` 注释/指令与无障碍标题，定位图表声明首行。 */
function stripMermaidLeadingMetadata(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length && !lines[i]!.trim()) i += 1;
  if (i < lines.length && lines[i]!.trim() === "---") {
    let end = i + 1;
    while (end < lines.length && lines[end]!.trim() !== "---") end += 1;
    if (end < lines.length) {
      i = end + 1;
    }
  }
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("%%") || /^acc(?:Title|Descr)\s*:/i.test(trimmed)) {
      i += 1;
      continue;
    }
    break;
  }
  return lines.slice(i).join("\n").trim();
}

/** 围栏 info 字符串是否应视为 Mermaid 图表语言。 */
export function isMermaidFenceLanguage(lang: string): boolean {
  const trimmed = lang.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (MERMAID_FENCE_LANGS.has(lower)) return true;
  // 模型常把方向写进 info，如 ```flowchart TB
  if (/^(?:flowchart|graph)\b/i.test(trimmed)) return true;
  return false;
}

function isProgrammingFenceLanguage(lang: string): boolean {
  const trimmed = lang.trim();
  if (!trimmed) return false;
  return PROGRAMMING_FENCE_LANG_RE.test(trimmed);
}

/** 文本（跳过前导指令 / frontmatter 后）首行是否像 Mermaid 图表声明。 */
export function looksLikeMermaidSource(text: string): boolean {
  const effective = stripMermaidLeadingMetadata(text);
  const firstLine = effective.split("\n")[0]?.trim() ?? "";
  return MERMAID_DIAGRAM_START_RE.test(firstLine);
}

function hasMermaidDiagramBody(text: string): boolean {
  const body = stripMermaidLeadingMetadata(text);
  if (!body) return false;
  const firstLine = body.split("\n")[0]?.trim() ?? "";
  if (FLOWCHART_DIRECTION_RE.test(firstLine)) return true;
  if (/^(?:flowchart|graph)\b/i.test(firstLine)) return true;
  if (body.includes("subgraph") || /-->|==>|---/.test(body)) return true;
  return body.split("\n").length >= 2;
}

function isMermaidBlockContinuationLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("%%")) return true;
  if (/^(?:subgraph|end|classDef|class|style|linkStyle|click|direction)\b/i.test(trimmed)) {
    return true;
  }
  // 图表声明行本身（嵌入块的首行）必须保留。
  if (MERMAID_DIAGRAM_START_RE.test(trimmed)) return true;
  if (/^(?:#+\s|[-*+]\s|\d+\.\s)/.test(trimmed)) return false;
  // 节点闭合后粘上 Markdown 标题：`]## 1. …` —— 不得当作流程图续行。
  if (lineHasGluedMarkdownHeading(trimmed)) return false;
  if (/-->|<--|---|==>|:::/.test(trimmed)) return true;
  if (/[\[\(\{]/.test(trimmed)) return true;
  if (/^\s/.test(line)) return true;
  return false;
}

function lineHasGluedMarkdownHeading(line: string): boolean {
  return /(?:\]|\)|\})\s*#{1,6}\s/.test(line) || /"\]\s*#{1,6}\s/.test(line);
}

/**
 * 把粘在节点闭合符后的 ATX 标题拆到下一行。
 * 模型常输出 `J[…/401]## 1. 登录态`，Mermaid 会把 `##` 吃进同一语句。
 */
export function unglueTrailingMarkdownHeadings(source: string): string {
  return source
    .replace(/("\])(#{1,6}\s)/g, "$1\n$2")
    .replace(/(\]|\)|\})(#{1,6}\s)/g, "$1\n$2");
}

/** 一行是否像流程图结束后误吞的 Markdown 正文（标题优先）。 */
export function isMermaidTrailingMarkdownLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return /^#{1,6}\s/.test(trimmed);
}

/**
 * 从可能混入后续 Markdown 的 Mermaid 源码中切出纯流程图与尾部正文。
 * 用于：整段裸 flowchart 被包进围栏、或围栏未闭合吞掉 `##` 标题等场景。
 */
export function splitMermaidSourceAndTrailingMarkdown(source: string): {
  mermaid: string;
  trailingMarkdown: string;
} {
  const unglued = unglueTrailingMarkdownHeadings(source);
  const lines = unglued.split("\n");
  let cutAt = lines.length;
  for (let i = 1; i < lines.length; i++) {
    if (isMermaidTrailingMarkdownLine(lines[i]!)) {
      cutAt = i;
      break;
    }
  }
  return {
    mermaid: lines.slice(0, cutAt).join("\n").trimEnd(),
    trailingMarkdown: lines.slice(cutAt).join("\n").replace(/^\n+/, ""),
  };
}

function pushMermaidFence(out: string[], mermaid: string, trailingMarkdown?: string): void {
  out.push("```mermaid", mermaid, "```");
  if (trailingMarkdown?.trim()) {
    out.push(trailingMarkdown);
  }
}

/** 围栏 code block 是否应渲染为 Mermaid 图表。 */
export function shouldRenderFencedBlockAsMermaid(codeText: string, lang: string): boolean {
  const body = codeText.trim();
  if (!body || !looksLikeMermaidSource(body)) return false;
  if (isProgrammingFenceLanguage(lang)) return false;
  const { mermaid } = splitMermaidSourceAndTrailingMarkdown(body);
  if (!looksLikeMermaidSource(mermaid)) return false;
  if (isMermaidFenceLanguage(lang)) return true;
  return hasMermaidDiagramBody(mermaid);
}

/** 将 Markdown 正文中嵌入的裸 Mermaid 块包成围栏。 */
export function wrapEmbeddedMermaidBlocks(text: string): string {
  if (!text.trim() || text.trim().startsWith("```")) return text;

  const lines = text.split("\n");
  const out: string[] = [];
  let inFence = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmedLine = line.trim();

    if (trimmedLine.startsWith("```")) {
      inFence = !inFence;
      out.push(line);
      i += 1;
      continue;
    }

    if (inFence) {
      out.push(line);
      i += 1;
      continue;
    }

    if (!looksLikeMermaidSource(trimmedLine)) {
      out.push(line);
      i += 1;
      continue;
    }

    const blockLines: string[] = [];
    let trailingFromGluedLine: string | null = null;
    i += 1;

    const consumeLine = (raw: string): boolean => {
      const glued = splitMermaidSourceAndTrailingMarkdown(raw);
      if (glued.trailingMarkdown && glued.mermaid.trim()) {
        blockLines.push(glued.mermaid);
        trailingFromGluedLine = glued.trailingMarkdown;
        return false;
      }
      if (isMermaidTrailingMarkdownLine(raw)) {
        return false;
      }
      if (!isMermaidBlockContinuationLine(raw)) {
        return false;
      }
      blockLines.push(raw);
      return true;
    };

    // 首行：可能本身就粘了标题。
    if (!consumeLine(line)) {
      const blockText = blockLines.join("\n").trimEnd();
      if (blockText && shouldRenderFencedBlockAsMermaid(blockText, "mermaid")) {
        pushMermaidFence(out, blockText, trailingFromGluedLine ?? undefined);
      } else {
        out.push(line);
      }
      continue;
    }

    while (i < lines.length) {
      const next = lines[i] ?? "";
      if (next.trim().startsWith("```")) break;
      if (!consumeLine(next)) {
        if (trailingFromGluedLine) {
          i += 1;
        }
        break;
      }
      i += 1;
    }

    const blockText = blockLines.join("\n").trimEnd();
    const split = splitMermaidSourceAndTrailingMarkdown(blockText);
    if (shouldRenderFencedBlockAsMermaid(split.mermaid, "mermaid")) {
      const trailing = [split.trailingMarkdown, trailingFromGluedLine].filter(Boolean).join("\n");
      pushMermaidFence(out, split.mermaid, trailing || undefined);
    } else {
      out.push(...blockLines);
      if (trailingFromGluedLine) out.push(trailingFromGluedLine);
    }
  }

  return out.join("\n");
}

/** 整段或嵌入的裸 Mermaid 源码包成围栏，便于 marked 解析。 */
export function wrapMermaidBlocksInMarkdown(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return text;
  if (trimmed.startsWith("```")) return text;

  // 整段以 flowchart 开头时，必须先切开尾部 Markdown，避免把 `##` 标题吞进围栏。
  if (looksLikeMermaidSource(trimmed)) {
    const { mermaid, trailingMarkdown } = splitMermaidSourceAndTrailingMarkdown(trimmed);
    if (shouldRenderFencedBlockAsMermaid(mermaid, "mermaid")) {
      if (!trailingMarkdown.trim()) {
        return `\`\`\`mermaid\n${mermaid}\n\`\`\``;
      }
      return `\`\`\`mermaid\n${mermaid}\n\`\`\`\n\n${trailingMarkdown}`;
    }
  }

  return wrapEmbeddedMermaidBlocks(text);
}

/** @deprecated 使用 {@link wrapMermaidBlocksInMarkdown} */
export function wrapBareMermaidBlock(text: string): string {
  return wrapMermaidBlocksInMarkdown(text);
}
