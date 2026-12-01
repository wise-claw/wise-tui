import { diffLines, diffWordsWithSpace } from "diff";
import type { GitBranchCompareFile } from "../types";
import { highlightMarkdownCode } from "./markdownCodeHighlight";

// ── 1. Compact Changed File Tree (collapses single-child directories like GitHub/Alipay Code) ──

export interface BranchCompareTreeNode {
  /** Compact display label, e.g. `shared/src/main/java` for collapsed dir chains, or file name. */
  name: string;
  /** Full path for directories or files (unique key). */
  path: string;
  isDir: boolean;
  children?: BranchCompareTreeNode[];
  file?: GitBranchCompareFile;
  additions: number;
  deletions: number;
  fileCount: number;
  viewedCount: number;
}

export function buildCompactCompareFileTree(
  files: readonly GitBranchCompareFile[],
  viewedPaths?: ReadonlySet<string>,
): BranchCompareTreeNode[] {
  const root: BranchCompareTreeNode[] = [];
  const dirMap = new Map<string, BranchCompareTreeNode>();

  for (const file of files) {
    const parts = file.path.split("/").filter(Boolean);
    if (parts.length === 0) continue;

    let currentPath = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      const parentPath = currentPath;
      currentPath = currentPath ? `${currentPath}/${parts[i]}` : parts[i]!;
      if (!dirMap.has(currentPath)) {
        const dirNode: BranchCompareTreeNode = {
          name: parts[i]!,
          path: currentPath,
          isDir: true,
          children: [],
          additions: 0,
          deletions: 0,
          fileCount: 0,
          viewedCount: 0,
        };
        dirMap.set(currentPath, dirNode);
        const parent = parentPath ? dirMap.get(parentPath) : null;
        if (parent) {
          parent.children!.push(dirNode);
        } else {
          root.push(dirNode);
        }
      }
    }

    const fileName = parts[parts.length - 1]!;
    const isViewed = viewedPaths?.has(file.path) ? 1 : 0;
    const fileNode: BranchCompareTreeNode = {
      name: fileName,
      path: file.path,
      isDir: false,
      file,
      additions: file.additions,
      deletions: file.deletions,
      fileCount: 1,
      viewedCount: isViewed,
    };
    const parentDir = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
    const parent = parentDir ? dirMap.get(parentDir) : null;
    if (parent) {
      parent.children!.push(fileNode);
    } else {
      root.push(fileNode);
    }
  }

  function compactAndSort(nodes: BranchCompareTreeNode[]): BranchCompareTreeNode[] {
    const compacted = nodes.map((node) => {
      if (!node.isDir || !node.children) return node;
      let current = node;
      let mergedName = current.name;
      while (
        current.isDir &&
        current.children &&
        current.children.length === 1 &&
        current.children[0]!.isDir
      ) {
        const onlyChild = current.children[0]!;
        mergedName = `${mergedName}/${onlyChild.name}`;
        current = onlyChild;
      }
      const nextChildren = compactAndSort(current.children ?? []);
      let additions = 0;
      let deletions = 0;
      let fileCount = 0;
      let viewedCount = 0;
      for (const child of nextChildren) {
        additions += child.additions;
        deletions += child.deletions;
        fileCount += child.fileCount;
        viewedCount += child.viewedCount;
      }
      return {
        ...current,
        name: mergedName,
        children: nextChildren,
        additions,
        deletions,
        fileCount,
        viewedCount,
      };
    });

    compacted.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return compacted;
  }

  return compactAndSort(root);
}

export function collectCompareTreeDirPaths(nodes: readonly BranchCompareTreeNode[]): string[] {
  const dirs: string[] = [];
  const walk = (list: readonly BranchCompareTreeNode[]) => {
    for (const node of list) {
      if (node.isDir) {
        dirs.push(node.path);
        if (node.children) walk(node.children);
      }
    }
  };
  walk(nodes);
  return dirs;
}

export function flattenCompareTreeFileOrder(nodes: readonly BranchCompareTreeNode[]): GitBranchCompareFile[] {
  const files: GitBranchCompareFile[] = [];
  const walk = (list: readonly BranchCompareTreeNode[]) => {
    for (const node of list) {
      if (node.isDir) {
        if (node.children) walk(node.children);
      } else if (node.file) {
        files.push(node.file);
      }
    }
  };
  walk(nodes);
  return files;
}

// ── 2. Language Inference & Syntax Highlighting with Inline Diff Marks ──

const EXT_TO_HLJS_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  rs: "rust",
  go: "go",
  py: "python",
  rb: "ruby",
  php: "php",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  swift: "swift",
  dart: "dart",
  lua: "lua",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  css: "css",
  scss: "scss",
  less: "scss",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  vue: "xml",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  properties: "ini",
  sql: "sql",
  md: "markdown",
  markdown: "markdown",
  graphql: "graphql",
  gql: "graphql",
  diff: "diff",
  patch: "diff",
};

export function inferHighlightLanguage(filePath: string): string {
  const base = (filePath.split(/[/\\]/).pop() ?? "").toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = base.slice(dot + 1);
  return EXT_TO_HLJS_LANG[ext] ?? "";
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface InlineRange {
  start: number;
  end: number;
}

/**
 * 将字符偏移区间（inline word-diff 高亮）安全叠加到 highlight.js 产出的 HTML 字符串上。
 * 保持 HTML 标签结构完整，同时保留语法高亮与行内变更标记。
 */
export function applyInlineMarksToHighlightedHtml(
  highlightedHtml: string,
  ranges: readonly InlineRange[],
  markClass: string,
): string {
  if (ranges.length === 0 || !highlightedHtml) {
    return highlightedHtml;
  }

  const sorted = [...ranges]
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start);
  if (sorted.length === 0) return highlightedHtml;

  let out = "";
  let textPos = 0;
  let rangeIdx = 0;
  let inMark = false;
  let i = 0;
  const openTag = `<mark class="${markClass}">`;
  const closeTag = "</mark>";

  const len = highlightedHtml.length;
  while (i < len) {
    const ch = highlightedHtml[i]!;
    if (ch === "<") {
      const closeBracket = highlightedHtml.indexOf(">", i);
      if (closeBracket === -1) {
        out += highlightedHtml.slice(i);
        break;
      }
      const tag = highlightedHtml.slice(i, closeBracket + 1);
      if (inMark) {
        out += closeTag + tag + openTag;
      } else {
        out += tag;
      }
      i = closeBracket + 1;
      continue;
    }

    // Read one rendered character (may be an HTML entity like &lt; or &#x27;)
    let tokenEnd = i + 1;
    if (ch === "&") {
      const semi = highlightedHtml.indexOf(";", i + 1);
      if (semi !== -1 && semi - i <= 10) {
        tokenEnd = semi + 1;
      }
    }
    const token = highlightedHtml.slice(i, tokenEnd);

    while (rangeIdx < sorted.length && sorted[rangeIdx]!.end <= textPos) {
      rangeIdx += 1;
    }
    const activeRange = rangeIdx < sorted.length ? sorted[rangeIdx]! : null;
    const shouldMark = activeRange !== null && textPos >= activeRange.start && textPos < activeRange.end;

    if (shouldMark && !inMark) {
      out += openTag;
      inMark = true;
    } else if (!shouldMark && inMark) {
      out += closeTag;
      inMark = false;
    }

    out += token;
    textPos += 1;
    i = tokenEnd;
  }

  if (inMark) {
    out += closeTag;
  }

  return out;
}

const MAX_INLINE_DIFF_LINE_LEN = 4000;

export function computeInlineDiffRanges(
  oldLine: string,
  newLine: string,
): { oldRanges: InlineRange[]; newRanges: InlineRange[] } {
  if (
    !oldLine ||
    !newLine ||
    oldLine.length > MAX_INLINE_DIFF_LINE_LEN ||
    newLine.length > MAX_INLINE_DIFF_LINE_LEN
  ) {
    return { oldRanges: [], newRanges: [] };
  }
  const parts = diffWordsWithSpace(oldLine, newLine);
  const oldRanges: InlineRange[] = [];
  const newRanges: InlineRange[] = [];
  let oldOffset = 0;
  let newOffset = 0;
  let unchangedChars = 0;

  for (const part of parts) {
    const len = part.value.length;
    if (part.removed) {
      oldRanges.push({ start: oldOffset, end: oldOffset + len });
      oldOffset += len;
    } else if (part.added) {
      newRanges.push({ start: newOffset, end: newOffset + len });
      newOffset += len;
    } else {
      unchangedChars += len;
      oldOffset += len;
      newOffset += len;
    }
  }

  // If almost the entire line changed (<15% shared), skip noisy inline marks
  const maxLen = Math.max(oldLine.length, newLine.length);
  if (maxLen > 0 && unchangedChars / maxLen < 0.15) {
    return { oldRanges: [], newRanges: [] };
  }

  return { oldRanges, newRanges };
}

export function highlightDiffLine(
  text: string,
  lang: string,
  inlineRanges?: readonly InlineRange[],
  markClass?: string,
): string {
  if (!text) return "";
  let baseHtml: string;
  if (lang && text.length <= 4000) {
    try {
      baseHtml = highlightMarkdownCode(text, lang).html;
    } catch {
      baseHtml = escapeHtml(text);
    }
  } else {
    baseHtml = escapeHtml(text);
  }
  if (inlineRanges && inlineRanges.length > 0 && markClass) {
    return applyInlineMarksToHighlightedHtml(baseHtml, inlineRanges, markClass);
  }
  return baseHtml;
}

// ── 3. Structured Diff Hunks + Expandable Context Gaps ──

export interface GapExpansionState {
  /** Number of extra lines expanded downward from the top of the gap. */
  top: number;
  /** Number of extra lines expanded upward from the bottom of the gap. */
  bottom: number;
  /** Fully expanded. */
  all?: boolean;
}

export type DiffOp =
  | { kind: "context"; oldLine: number; newLine: number; text: string }
  | { kind: "delete"; oldLine: number; text: string }
  | { kind: "add"; newLine: number; text: string };

export interface SplitDiffCell {
  kind: "context" | "delete" | "add" | "empty";
  lineNumber: number | null;
  text: string;
  html: string;
}

export type SplitDiffRenderItem =
  | {
      type: "row";
      key: string;
      left: SplitDiffCell;
      right: SplitDiffCell;
    }
  | {
      type: "gap";
      gapId: string;
      hiddenCount: number;
      /** Can expand 20 lines upward from the hunk below (`↑ 向上展开 20 行`). */
      canExpandUp: boolean;
      /** Can expand 20 lines downward from the hunk above (`↓ 向下展开 20 行`). */
      canExpandDown: boolean;
    };

export type UnifiedDiffRenderItem =
  | {
      type: "row";
      key: string;
      kind: "context" | "delete" | "add";
      oldLine: number | null;
      newLine: number | null;
      text: string;
      html: string;
    }
  | {
      type: "gap";
      gapId: string;
      hiddenCount: number;
      canExpandUp: boolean;
      canExpandDown: boolean;
    };

export interface ParsedDiffOps {
  ops: DiffOp[];
  additions: number;
  deletions: number;
  hasChanges: boolean;
}

function splitToRawLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  // Drop trailing empty element from final newline so line counts match git
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function computeDiffOps(oldText: string, newText: string): ParsedDiffOps {
  if (oldText === newText) {
    const lines = splitToRawLines(newText);
    return {
      ops: lines.map((text, index) => ({
        kind: "context" as const,
        oldLine: index + 1,
        newLine: index + 1,
        text,
      })),
      additions: 0,
      deletions: 0,
      hasChanges: false,
    };
  }

  const normalizedOld = oldText.replace(/\r\n/g, "\n");
  const normalizedNew = newText.replace(/\r\n/g, "\n");
  const changes = diffLines(normalizedOld, normalizedNew);

  const ops: DiffOp[] = [];
  let oldLine = 1;
  let newLine = 1;
  let additions = 0;
  let deletions = 0;

  for (const change of changes) {
    const chunkLines = splitToRawLines(change.value);
    if (change.added) {
      for (const text of chunkLines) {
        ops.push({ kind: "add", newLine: newLine++, text });
        additions += 1;
      }
    } else if (change.removed) {
      for (const text of chunkLines) {
        ops.push({ kind: "delete", oldLine: oldLine++, text });
        deletions += 1;
      }
    } else {
      for (const text of chunkLines) {
        ops.push({ kind: "context", oldLine: oldLine++, newLine: newLine++, text });
      }
    }
  }

  return {
    ops,
    additions,
    deletions,
    hasChanges: additions > 0 || deletions > 0,
  };
}

interface VisibleSegment {
  type: "ops";
  start: number;
  end: number;
}

interface GapSegment {
  type: "gap";
  gapId: string;
  start: number;
  end: number;
  position: "top" | "middle" | "bottom";
}

type DiffLayoutSegment = VisibleSegment | GapSegment;

/**
 * 将线性 DiffOp 序列切分为可见 hunk 与可折叠 gap，并应用用户的局部展开状态。
 */
function buildLayoutSegments(
  ops: readonly DiffOp[],
  contextLines: number,
  gapExpansions: Readonly<Record<string, GapExpansionState>>,
): DiffLayoutSegment[] {
  const n = ops.length;
  if (n === 0) return [];

  const changeIndices: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (ops[i]!.kind !== "context") {
      changeIndices.push(i);
    }
  }
  if (changeIndices.length === 0) {
    return [{ type: "ops", start: 0, end: n }];
  }

  // Merge base visible windows [idx - contextLines, idx + contextLines + 1)
  const windows: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const s = Math.max(0, idx - contextLines);
    const e = Math.min(n, idx + contextLines + 1);
    const last = windows[windows.length - 1];
    if (last && s <= last.end) {
      last.end = Math.max(last.end, e);
    } else {
      windows.push({ start: s, end: e });
    }
  }

  const segments: DiffLayoutSegment[] = [];
  let cursor = 0;

  for (let w = 0; w < windows.length; w += 1) {
    const win = windows[w]!;
    if (cursor < win.start) {
      const rawStart = cursor;
      const rawEnd = win.start;
      const gapId = `gap-${rawStart}-${rawEnd}`;
      const position: "top" | "middle" = w === 0 ? "top" : "middle";
      const expansion = gapExpansions[gapId];
      pushExpandedGap(segments, gapId, rawStart, rawEnd, position, expansion);
    }
    pushOpsSegment(segments, win.start, win.end);
    cursor = win.end;
  }

  if (cursor < n) {
    const rawStart = cursor;
    const rawEnd = n;
    const gapId = `gap-${rawStart}-${rawEnd}`;
    const expansion = gapExpansions[gapId];
    pushExpandedGap(segments, gapId, rawStart, rawEnd, "bottom", expansion);
  }

  return segments;
}

function pushOpsSegment(segments: DiffLayoutSegment[], start: number, end: number): void {
  if (start >= end) return;
  const last = segments[segments.length - 1];
  if (last && last.type === "ops" && last.end === start) {
    last.end = end;
  } else {
    segments.push({ type: "ops", start, end });
  }
}

function pushExpandedGap(
  segments: DiffLayoutSegment[],
  gapId: string,
  rawStart: number,
  rawEnd: number,
  position: "top" | "middle" | "bottom",
  expansion?: GapExpansionState,
): void {
  const totalHidden = rawEnd - rawStart;
  if (totalHidden <= 0) return;

  if (expansion?.all) {
    pushOpsSegment(segments, rawStart, rawEnd);
    return;
  }

  const expandTop = Math.max(0, expansion?.top ?? 0);
  const expandBottom = Math.max(0, expansion?.bottom ?? 0);
  if (expandTop + expandBottom >= totalHidden) {
    pushOpsSegment(segments, rawStart, rawEnd);
    return;
  }

  const hiddenStart = rawStart + expandTop;
  const hiddenEnd = rawEnd - expandBottom;

  if (expandTop > 0) {
    pushOpsSegment(segments, rawStart, hiddenStart);
  }
  segments.push({
    type: "gap",
    gapId,
    start: hiddenStart,
    end: hiddenEnd,
    position,
  });
  if (expandBottom > 0) {
    pushOpsSegment(segments, hiddenEnd, rawEnd);
  }
}

export interface RenderedDiffModel {
  splitItems: SplitDiffRenderItem[];
  unifiedItems: UnifiedDiffRenderItem[];
}

export function buildRenderedDiffModel(params: {
  ops: readonly DiffOp[];
  filePath: string;
  contextLines?: number;
  gapExpansions?: Readonly<Record<string, GapExpansionState>>;
}): RenderedDiffModel {
  const { ops, filePath, contextLines = 3, gapExpansions = {} } = params;
  const lang = inferHighlightLanguage(filePath);
  const segments = buildLayoutSegments(ops, contextLines, gapExpansions);

  const splitItems: SplitDiffRenderItem[] = [];
  const unifiedItems: UnifiedDiffRenderItem[] = [];

  for (const segment of segments) {
    if (segment.type === "gap") {
      const hiddenCount = segment.end - segment.start;
      const canExpandUp = segment.position === "top" || segment.position === "middle";
      const canExpandDown = segment.position === "bottom" || segment.position === "middle";
      const gapItem = {
        type: "gap" as const,
        gapId: segment.gapId,
        hiddenCount,
        canExpandUp,
        canExpandDown,
      };
      splitItems.push(gapItem);
      unifiedItems.push(gapItem);
      continue;
    }

    let i = segment.start;
    while (i < segment.end) {
      const op = ops[i]!;
      if (op.kind === "context") {
        const html = highlightDiffLine(op.text, lang);
        const key = `ctx-${op.oldLine}-${op.newLine}`;
        splitItems.push({
          type: "row",
          key,
          left: { kind: "context", lineNumber: op.oldLine, text: op.text, html },
          right: { kind: "context", lineNumber: op.newLine, text: op.text, html },
        });
        unifiedItems.push({
          type: "row",
          key,
          kind: "context",
          oldLine: op.oldLine,
          newLine: op.newLine,
          text: op.text,
          html,
        });
        i += 1;
        continue;
      }

      // Collect contiguous delete + add block to align split pairs & inline word highlights
      const deletes: Array<Extract<DiffOp, { kind: "delete" }>> = [];
      const adds: Array<Extract<DiffOp, { kind: "add" }>> = [];
      while (i < segment.end && ops[i]!.kind === "delete") {
        deletes.push(ops[i] as Extract<DiffOp, { kind: "delete" }>);
        i += 1;
      }
      while (i < segment.end && ops[i]!.kind === "add") {
        adds.push(ops[i] as Extract<DiffOp, { kind: "add" }>);
        i += 1;
      }

      const pairCount = Math.max(deletes.length, adds.length);
      const delHtmls: string[] = [];
      const addHtmls: string[] = [];

      for (let p = 0; p < pairCount; p += 1) {
        const delOp = deletes[p];
        const addOp = adds[p];
        if (delOp && addOp) {
          const { oldRanges, newRanges } = computeInlineDiffRanges(delOp.text, addOp.text);
          const delHtml = highlightDiffLine(delOp.text, lang, oldRanges, "bc-inline-del");
          const addHtml = highlightDiffLine(addOp.text, lang, newRanges, "bc-inline-add");
          delHtmls.push(delHtml);
          addHtmls.push(addHtml);
          splitItems.push({
            type: "row",
            key: `pair-${delOp.oldLine}-${addOp.newLine}`,
            left: { kind: "delete", lineNumber: delOp.oldLine, text: delOp.text, html: delHtml },
            right: { kind: "add", lineNumber: addOp.newLine, text: addOp.text, html: addHtml },
          });
        } else if (delOp) {
          const delHtml = highlightDiffLine(delOp.text, lang);
          delHtmls.push(delHtml);
          splitItems.push({
            type: "row",
            key: `del-${delOp.oldLine}`,
            left: { kind: "delete", lineNumber: delOp.oldLine, text: delOp.text, html: delHtml },
            right: { kind: "empty", lineNumber: null, text: "", html: "" },
          });
        } else if (addOp) {
          const addHtml = highlightDiffLine(addOp.text, lang);
          addHtmls.push(addHtml);
          splitItems.push({
            type: "row",
            key: `add-${addOp.newLine}`,
            left: { kind: "empty", lineNumber: null, text: "", html: "" },
            right: { kind: "add", lineNumber: addOp.newLine, text: addOp.text, html: addHtml },
          });
        }
      }

      for (let d = 0; d < deletes.length; d += 1) {
        const delOp = deletes[d]!;
        unifiedItems.push({
          type: "row",
          key: `u-del-${delOp.oldLine}`,
          kind: "delete",
          oldLine: delOp.oldLine,
          newLine: null,
          text: delOp.text,
          html: delHtmls[d]!,
        });
      }
      for (let a = 0; a < adds.length; a += 1) {
        const addOp = adds[a]!;
        unifiedItems.push({
          type: "row",
          key: `u-add-${addOp.newLine}`,
          kind: "add",
          oldLine: null,
          newLine: addOp.newLine,
          text: addOp.text,
          html: addHtmls[a]!,
        });
      }
    }
  }

  return { splitItems, unifiedItems };
}

export const DIFF_EXPAND_STEP_LINES = 20;

export function applyGapExpandAction(
  prev: Readonly<Record<string, GapExpansionState>>,
  gapId: string,
  action: "up" | "down" | "all",
): Record<string, GapExpansionState> {
  const current = prev[gapId] ?? { top: 0, bottom: 0 };
  if (action === "all") {
    return { ...prev, [gapId]: { ...current, all: true } };
  }
  if (action === "up") {
    return { ...prev, [gapId]: { ...current, bottom: current.bottom + DIFF_EXPAND_STEP_LINES } };
  }
  return { ...prev, [gapId]: { ...current, top: current.top + DIFF_EXPAND_STEP_LINES } };
}
