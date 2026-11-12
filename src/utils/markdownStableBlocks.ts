/**
 * 流式长文分块：把已规范化的 Markdown 切成「稳定前缀块 + 增长尾块」。
 *
 * 全量重解析一条 30KB 回复约 20ms+，每次重建都掉帧。按块渲染后只有尾块重解析，
 * 前缀块源码不变 → React.memo 命中 → 跳过。
 *
 * 切点只取「安全顶层边界」：围栏外、非表格/列表/引用/HTML 续行，且两侧都是顶层块。
 * 跨块构造（引用式链接定义、脚注）会让分块改变语义，出现时整体退化为单块。
 */

/** 引用式定义 / 脚注：跨块作用域，分块会断链。 */
const REFERENCE_SCOPED_RE = /^[ \t]{0,3}(?:\[[^\]\n]+\]:|\[\^[^\]\n]+\]:)/m;

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:\s|$)/;
const TABLE_ROW_RE = /^\s{0,3}\|/;
const LIST_ITEM_RE = /^( *)(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const BLOCKQUOTE_RE = /^ {0,3}>/;
const HR_OR_SETEXT_RE = /^ {0,3}(?:[-*_][ \t]*){3,}$/;
const HTML_BLOCK_RE = /^ {0,3}<[A-Za-z!/]/;

/** 小于该长度的块与相邻块合并，避免过多 ReactMarkdown 实例（每个都要建 processor）。 */
const MIN_CHUNK_CHARS = 1800;

function isIndentedContinuation(line: string): boolean {
  return /^(?: {2,}|\t)/.test(line) && line.trim().length > 0;
}

/**
 * 只在「上一块已结束且下一行是明确的顶层块起点」处允许切分。
 * 返回可切分的行号集合（该行本身开启新块）。
 */
function findSafeBoundaryLines(lines: readonly string[]): Set<number> {
  const boundaries = new Set<number>();
  let fenceChar = "";
  let fenceLength = 0;
  let inFence = false;
  let prevNonBlank = "";
  let prevWasBlockStart = false;
  let blankRun = 0;
  let inTable = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (inFence) {
      const close = FENCE_RE.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLength && !close[2]!.trim()) {
        inFence = false;
        fenceChar = "";
        fenceLength = 0;
        prevNonBlank = line;
        prevWasBlockStart = true;
      }
      continue;
    }

    if (!trimmed) {
      blankRun += 1;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    const isTableLine = TABLE_ROW_RE.test(line) || (inTable && trimmed.includes("|"));
    if (isTableLine) inTable = true;
    else if (blankRun > 0) inTable = false;

    const startsTopLevelBlock =
      !isIndentedContinuation(line)
      && !LIST_ITEM_RE.test(line)
      && !BLOCKQUOTE_RE.test(line)
      && !HR_OR_SETEXT_RE.test(line)
      && !HTML_BLOCK_RE.test(line)
      && !isTableLine
      && (ATX_HEADING_RE.test(line) || Boolean(fence) || blankRun > 0);

    const prevIsSimpleBlock =
      prevWasBlockStart
      && !LIST_ITEM_RE.test(prevNonBlank)
      && !BLOCKQUOTE_RE.test(prevNonBlank)
      && !TABLE_ROW_RE.test(prevNonBlank)
      && !HTML_BLOCK_RE.test(prevNonBlank)
      && !isIndentedContinuation(prevNonBlank);

    if (blankRun > 0 && startsTopLevelBlock && prevIsSimpleBlock && !inTable) {
      boundaries.add(i);
    }

    if (fence) {
      inFence = true;
      fenceChar = fence[1]![0]!;
      fenceLength = fence[1]!.length;
    }
    prevNonBlank = line;
    prevWasBlockStart = !isIndentedContinuation(line);
    blankRun = 0;
  }

  return boundaries;
}

/**
 * 切分为稳定块。无法安全切分时返回 null（调用方按单块渲染，行为与分块前一致）。
 * 边界只依赖前缀内容，正文增长时已产出的块源码保持不变。
 */
export function splitMarkdownIntoStableBlocks(source: string): string[] | null {
  if (source.length < MIN_CHUNK_CHARS * 2) return null;
  if (REFERENCE_SCOPED_RE.test(source)) return null;

  const lines = source.split("\n");
  const boundaries = findSafeBoundaryLines(lines);
  if (boundaries.size === 0) return null;

  const chunks: string[] = [];
  let startLine = 0;
  let startChar = 0;
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    offset += lines[i]!.length + 1;
    if (!boundaries.has(i + 1)) continue;
    // 合并过小的相邻块；贪心从左到右，前缀切点不随正文增长而移动。
    if (offset - startChar < MIN_CHUNK_CHARS) continue;
    chunks.push(lines.slice(startLine, i + 1).join("\n"));
    startLine = i + 1;
    startChar = offset;
  }
  if (startLine < lines.length) chunks.push(lines.slice(startLine).join("\n"));
  return chunks.length > 1 ? chunks : null;
}