import {
  probeProjectPaths,
  type ProbedProjectPath,
  type ProbedProjectPathKind,
} from "../services/projectRelativeFiles";

export interface ChatPathToken {
  /** 原始展示文案（含可选 `:line` / `:line-endLine` / `#L10-L20` 后缀） */
  displayText: string;
  /** 传给后端探测与打开的路径（已剥离行号后缀） */
  probePath: string;
  /** 可选跳转起始行号（1-based） */
  line: number | null;
  /** 可选跳转结束行号（1-based，大于等于 line 时有效） */
  endLine: number | null;
  start: number;
  end: number;
}

const MAX_PROBE_CANDIDATES = 160;
const PATH_PROBE_CACHE_TTL_MS = 15_000;
const PATH_PROBE_CACHE_MAX_ENTRIES = 2000;

/** 匹配可能是路径的连续 ASCII 片段（排除空白、引号、括号、花括号、中文标点等）。 */
const RAW_TOKEN_RE =
  /(?:https?:\/\/|wss?:\/\/|mailto:|file:\/\/|wise:\/\/)[^\s<>()[\]{}"'`]+|(?:~\/|\.\.?\/|\/)?[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\/?(?::\d+(?:[-:]\d+)?|#L\d+(?:-L?\d+)?)?/gi;

/** 仅允许常见的单层文件名扩展名，避免把 `e.g.` 或 `v1.2` 当成候选路径。 */
const ROOT_FILE_EXT_RE =
  /\.(?:md|mdx|txt|json|jsonc|ya?ml|toml|xml|ini|cfg|conf|env|lock|ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|zsh|bash|fish|sql|css|scss|less|html?|svg|png|jpe?g|webp|gif|pdf|gradle|properties|dockerfile|makefile)$/i;

const KNOWN_EXTENSIONLESS_FILES = new Set([
  "Dockerfile",
  "Makefile",
  "LICENSE",
  "README",
  "CHANGELOG",
]);

const TRAILING_PUNCT_RE = /[.,;:!?]+$/;
const LINE_SUFFIX_RE = /(?::(\d+)(?:(-)(\d+)|:(\d+))?|#L(\d+)(?:-L?(\d+))?)$/i;

function parsePathLineSuffix(cleaned: string): {
  probePath: string;
  line: number | null;
  endLine: number | null;
} {
  const lineMatch = LINE_SUFFIX_RE.exec(cleaned);
  if (!lineMatch) {
    return { probePath: cleaned, line: null, endLine: null };
  }
  const colonLineStr = lineMatch[1];
  const hashLineStr = lineMatch[5];
  const parsedLine = Number.parseInt(colonLineStr ?? hashLineStr ?? "", 10);
  if (!Number.isFinite(parsedLine) || parsedLine <= 0) {
    return { probePath: cleaned, line: null, endLine: null };
  }
  const endLineStr = lineMatch[2] === "-" ? lineMatch[3] : lineMatch[6];
  const parsedEndLine = endLineStr ? Number.parseInt(endLineStr, 10) : Number.NaN;
  const endLine =
    Number.isFinite(parsedEndLine) && parsedEndLine >= parsedLine ? parsedEndLine : null;
  return {
    probePath: cleaned.slice(0, lineMatch.index),
    line: parsedLine,
    endLine,
  };
}

function isSchemeUrl(token: string): boolean {
  return /^(?:https?|wss?|mailto|file|wise):/i.test(token);
}

function isPureNumericSlash(path: string): boolean {
  return /^\d+(?:\/\d+)+$/.test(path);
}

function looksLikePathCandidate(probePath: string): boolean {
  if (!probePath || probePath.length > 320) return false;
  if (probePath === "/" || probePath === "." || probePath === "..") return false;
  // 目录路径（以 `/` 结尾）无法在编辑器中打开，不作为可点击候选，避免标蓝误导。
  if (probePath.endsWith("/")) return false;
  if (probePath.includes("..")) return false;
  if (isPureNumericSlash(probePath)) return false;

  // 带目录分隔符（如 `src/App.tsx`、`~/foo`、`/Users/...`）
  if (probePath.includes("/")) {
    const segments = probePath.split("/").filter(Boolean);
    if (segments.length === 0) return false;
    // 排除纯数字或单字符噪音（如 `a/b` 虽可能不存在，但至少要求总长 >= 3）
    if (probePath.length < 3) return false;
    return true;
  }

  // 无 `/` 时：仅允许常见带扩展名文件（如 `README.md`、`package.json`）或已知无扩展名文件
  if (ROOT_FILE_EXT_RE.test(probePath)) {
    // 排除版本号如 `v1.2`（已被扩展名正则排除，再防纯数字前缀）
    if (/^\d+\.\d+$/.test(probePath)) return false;
    return true;
  }
  return KNOWN_EXTENSIONLESS_FILES.has(probePath);
}

/**
 * 从单段纯文本中提取可能的本地路径候选（含可选 `:line` / `:line-endLine` 后缀）。
 * 跳过 URL、花括号 glob（如 `src/{a,b}/`）及明显非路径片段。
 */
export function extractChatPathTokens(text: string): ChatPathToken[] {
  if (!text || (!text.includes("/") && !text.includes("."))) return [];

  const tokens: ChatPathToken[] = [];
  RAW_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = RAW_TOKEN_RE.exec(text)) !== null) {
    const raw = match[0];
    const start = match.index;
    let end = start + raw.length;

    if (isSchemeUrl(raw)) continue;

    // 紧邻前面是 `://`、字母数字或 `@`（例如 email 的域名或 URL 片段）时跳过
    if (start > 0) {
      const prevChar = text[start - 1]!;
      if (prevChar === "@" || prevChar === ":" || /[A-Za-z0-9_]/.test(prevChar)) {
        continue;
      }
    }

    // 紧邻后面是 `{`、`*`、`?` 时通常是 glob 模式（如 `src-tauri/src/{skills,mcp}/`），跳过
    if (end < text.length) {
      const nextChar = text[end]!;
      if (nextChar === "{" || nextChar === "*" || nextChar === "?") {
        continue;
      }
    }

    let cleaned = raw;
    // 剥离尾部标点（如句末的 `.` / `,` / `:` / `;`），保留行号与目录尾 `/`
    while (cleaned.length > 0 && TRAILING_PUNCT_RE.test(cleaned)) {
      // 如果末尾是 `:数字`，不要剥离
      if (LINE_SUFFIX_RE.test(cleaned)) break;
      cleaned = cleaned.slice(0, -1);
      end -= 1;
    }

    if (!cleaned) continue;

    const { probePath, line, endLine } = parsePathLineSuffix(cleaned);

    if (!looksLikePathCandidate(probePath)) continue;

    tokens.push({
      displayText: cleaned,
      probePath,
      line,
      endLine,
      start,
      end,
    });
  }

  return tokens;
}

/**
 * 解析整段行内代码（`` `...` ``）是否为单个候选路径。
 */
export function parseInlineCodePathToken(codeText: string): ChatPathToken | null {
  const trimmed = codeText.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const tokens = extractChatPathTokens(trimmed);
  if (tokens.length !== 1) return null;
  const only = tokens[0]!;
  if (only.start !== 0 || only.end !== trimmed.length) return null;
  return only;
}

/**
 * 解析 Markdown 链接 href（支持 `file:///abs/path#L10-L20` 与相对路径 `src/App.tsx#L10-L20`）。
 */
export function parseFileHrefPathToken(href: string): ChatPathToken | null {
  const trimmed = href.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (/^file:\/\//i.test(candidate)) {
    candidate = candidate.replace(/^file:\/\/(?:localhost)?/i, "");
    // Windows 形式 `/C:/foo` 转为 `C:/foo`
    if (/^\/[A-Za-z]:[/\\]/.test(candidate)) {
      candidate = candidate.slice(1);
    }
  } else if (isSchemeUrl(candidate)) {
    return null;
  }

  let decoded = candidate;
  try {
    decoded = decodeURIComponent(candidate);
  } catch {
    // 保留原样
  }

  const { probePath, line, endLine } = parsePathLineSuffix(decoded);
  if (!looksLikePathCandidate(probePath)) return null;

  return {
    displayText: decoded,
    probePath,
    line,
    endLine,
    start: 0,
    end: decoded.length,
  };
}

const FENCED_BLOCK_RE = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g;
const MARKDOWN_FILE_HREF_RE = /\]\((file:\/\/[^\s)]+)\)/gi;

/**
 * 从 Markdown 源码中提取所有去重后的候选探测路径（跳过围栏代码块，保留正文、表格、行内代码与 `file://` 链接）。
 */
export function extractUniqueProbePathsFromMarkdown(markdown: string): string[] {
  if (!markdown || (!markdown.includes("/") && !markdown.includes("."))) return [];

  const withoutFences = markdown.replace(FENCED_BLOCK_RE, "\n");
  const seen = new Set<string>();
  for (const token of extractChatPathTokens(withoutFences)) {
    seen.add(token.probePath);
    if (seen.size >= MAX_PROBE_CANDIDATES) break;
  }
  if (seen.size < MAX_PROBE_CANDIDATES) {
    MARKDOWN_FILE_HREF_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MARKDOWN_FILE_HREF_RE.exec(withoutFences)) !== null) {
      const token = parseFileHrefPathToken(match[1] ?? "");
      if (token) {
        seen.add(token.probePath);
        if (seen.size >= MAX_PROBE_CANDIDATES) break;
      }
    }
  }
  return [...seen];
}

interface CacheEntry {
  kind: ProbedProjectPathKind | null;
  expiresAt: number;
}

const probeCache = new Map<string, CacheEntry>();

function makeCacheKey(repositoryPath: string | null, probePath: string): string {
  return `${repositoryPath ?? ""}\0${probePath}`;
}

function getCachedKind(
  repositoryPath: string | null,
  probePath: string,
  now: number,
): ProbedProjectPathKind | null | undefined {
  const key = makeCacheKey(repositoryPath, probePath);
  const entry = probeCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    probeCache.delete(key);
    return undefined;
  }
  return entry.kind;
}

function setCachedKind(
  repositoryPath: string | null,
  probePath: string,
  kind: ProbedProjectPathKind | null,
  now: number,
): void {
  if (probeCache.size >= PATH_PROBE_CACHE_MAX_ENTRIES) {
    const oldestKey = probeCache.keys().next().value;
    if (oldestKey !== undefined) probeCache.delete(oldestKey);
  }
  probeCache.set(makeCacheKey(repositoryPath, probePath), {
    kind,
    expiresAt: now + PATH_PROBE_CACHE_TTL_MS,
  });
}

export function clearChatMessagePathProbeCache(): void {
  probeCache.clear();
}

export type PathProbeFn = (
  repositoryPath: string | null | undefined,
  paths: string[],
) => Promise<ProbedProjectPath[]>;

/**
 * 同步读取缓存中已命中的路径结果；若全部命中则返回 Map，否则返回 null 以便触发异步批量探测。
 */
export function readCachedResolvedChatPaths(
  repositoryPath: string | null,
  candidates: readonly string[],
  now = Date.now(),
): { resolved: Map<string, ProbedProjectPathKind>; missing: string[] } {
  const resolved = new Map<string, ProbedProjectPathKind>();
  const missing: string[] = [];
  for (const candidate of candidates) {
    const cached = getCachedKind(repositoryPath, candidate, now);
    if (cached === undefined) {
      missing.push(candidate);
    } else if (cached !== null) {
      resolved.set(candidate, cached);
    }
  }
  return { resolved, missing };
}

/**
 * 批量探测候选路径存在性（带短时 LRU 缓存，避免虚拟列表滚动重复 IPC）。
 */
export async function resolveExistingChatPaths(
  repositoryPath: string | null,
  candidates: readonly string[],
  probeFn: PathProbeFn = probeProjectPaths,
): Promise<Map<string, ProbedProjectPathKind>> {
  if (candidates.length === 0) return new Map();

  const now = Date.now();
  const { resolved, missing } = readCachedResolvedChatPaths(repositoryPath, candidates, now);
  if (missing.length === 0) return resolved;

  try {
    const found = await probeFn(repositoryPath, missing);
    const foundMap = new Map<string, ProbedProjectPathKind>();
    for (const item of found) {
      foundMap.set(item.path, item.kind);
    }
    const writeNow = Date.now();
    for (const candidate of missing) {
      const kind = foundMap.get(candidate) ?? null;
      setCachedKind(repositoryPath, candidate, kind, writeNow);
      if (kind !== null) {
        resolved.set(candidate, kind);
      }
    }
  } catch {
    // 探测失败时静默降级为纯文本，不污染聊天渲染。
  }

  return resolved;
}
