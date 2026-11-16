import type { GitBlameLineEntry } from "../types";

/** 行内注解最多展示多少字符的提交摘要，避免超长 summary 撑爆视口。 */
export const GIT_BLAME_INLINE_SUMMARY_MAX_CHARS = 72;

/** blame 结果缓存上限（按 仓库::路径::revision 键控）。 */
export const GIT_BLAME_CACHE_MAX_ENTRIES = 24;

/** 与 HEAD 内容不一致的行（脏文件改动 / 新增行）统一文案。 */
export const GIT_BLAME_UNCOMMITTED_TEXT = "未提交的更改";

/** 未提交行的悬停说明。 */
export const GIT_BLAME_UNCOMMITTED_TOOLTIP =
  "此行与 HEAD 不一致：当前内容尚未提交，提交后才会显示改动人 / 时间";

export function formatBlameRelativeTime(timestampSeconds: number, nowMs: number): string {
  const diff = nowMs / 1000 - timestampSeconds;
  if (!Number.isFinite(diff) || diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  if (diff < 86400 * 365) return `${Math.floor(diff / (86400 * 30))} 个月前`;
  return `${Math.floor(diff / (86400 * 365))} 年前`;
}

export function truncateBlameSummary(summary: string): string {
  const trimmed = summary.trim();
  if (trimmed.length <= GIT_BLAME_INLINE_SUMMARY_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, GIT_BLAME_INLINE_SUMMARY_MAX_CHARS - 1)}…`;
}

/** VSCode GitLens 风格行尾注解：`作者, 4 个月前 • 提交摘要`。 */
export function formatBlameInlineText(entry: GitBlameLineEntry, nowMs: number): string {
  const head = `${entry.author}, ${formatBlameRelativeTime(entry.timestamp, nowMs)}`;
  const summary = truncateBlameSummary(entry.summary);
  return summary ? `${head} • ${summary}` : head;
}

/**
 * 行尾注解的悬停提示：改动人 / 绝对时间 / 提交摘要 / 短 sha + 操作提示。
 * `absoluteTime` 由调用方格式化（组件层用 GitPanel 的统一日期格式），保持本模块无 UI 依赖。
 */
export function formatBlameTooltip(args: { entry: GitBlameLineEntry; absoluteTime: string }): string {
  const { entry, absoluteTime } = args;
  const lines = [`${entry.author} · ${absoluteTime}`, entry.summary.trim() || "无提交说明", `${entry.sha.slice(0, 8)} · 点击查看提交详情`];
  return lines.join("\n");
}

export function buildBlameLineMap(lines: GitBlameLineEntry[]): Map<number, GitBlameLineEntry> {
  const map = new Map<number, GitBlameLineEntry>();
  for (const entry of lines) {
    map.set(entry.line, entry);
  }
  return map;
}

/** gutter 整列追溯里的一行标签：只在「提交块起点」出现，避免同一提交刷满整列。 */
export interface BlameGutterRow {
  line: number;
  sha: string;
  text: string;
}

/**
 * 把逐行 blame 折叠成 gutter 标签行：连续同一提交只保留块首那一行，
 * 与 GitLens 的 file blame annotation 表现一致。
 * `lines` 允许乱序，内部按行号升序处理。
 */
export function buildBlameGutterRows(lines: GitBlameLineEntry[], nowMs: number): BlameGutterRow[] {
  const ordered = [...lines].sort((a, b) => a.line - b.line);
  const rows: BlameGutterRow[] = [];
  let previousSha = "";
  for (const entry of ordered) {
    if (entry.sha === previousSha) continue;
    previousSha = entry.sha;
    rows.push({ line: entry.line, sha: entry.sha, text: formatBlameInlineText(entry, nowMs) });
  }
  return rows;
}

export type BlameLineAnnotation =
  | { kind: "commit"; text: string; entry: GitBlameLineEntry }
  | { kind: "uncommitted"; text: string };

/**
 * 光标行的注解决策：
 * - 行内容与 HEAD blame 一致 → 展示该提交（内容比对可容忍脏文件中未变的行）。
 * - 行内容不一致 / 脏文件中超出 blame 范围的新行 → 「未提交的更改」。
 * - 干净文件却无 blame 行（后端行数上限截断等）→ 不展示。
 */
export function resolveBlameLineAnnotation(args: {
  entry: GitBlameLineEntry | undefined;
  lineContent: string;
  fileDirty: boolean;
  nowMs: number;
}): BlameLineAnnotation | null {
  const { entry, lineContent, fileDirty, nowMs } = args;
  if (entry && entry.content === lineContent) {
    return { kind: "commit", text: formatBlameInlineText(entry, nowMs), entry };
  }
  if (entry || fileDirty) {
    return { kind: "uncommitted", text: GIT_BLAME_UNCOMMITTED_TEXT };
  }
  return null;
}

export function gitBlameCacheKey(repoPath: string, relativePath: string, revision: string): string {
  return `${repoPath}::${relativePath}::${revision}`;
}

const blameCache = new Map<string, GitBlameLineEntry[]>();

const inflightBlameLoads = new Map<string, Promise<GitBlameLineEntry[]>>();

/**
 * 取 blame（缓存优先，未命中则拉一次）。
 * 同一个 `key` 的并发请求会共享同一个 Promise：行内追溯与 gutter 整列追溯同时挂载时只走一次 IPC。
 * 失败不缓存（下次可重试），并清理 in-flight 记录。
 */
export async function getOrLoadGitBlame(
  key: string,
  load: () => Promise<GitBlameLineEntry[]>,
): Promise<GitBlameLineEntry[]> {
  const cached = getCachedGitBlame(key);
  if (cached) return cached;
  const inflight = inflightBlameLoads.get(key);
  if (inflight) return inflight;

  const task = load()
    .then((lines) => {
      setCachedGitBlame(key, lines);
      return lines;
    })
    .finally(() => {
      inflightBlameLoads.delete(key);
    });
  inflightBlameLoads.set(key, task);
  return task;
}

export function getCachedGitBlame(key: string): GitBlameLineEntry[] | undefined {
  const hit = blameCache.get(key);
  if (hit) {
    // LRU：命中即刷新热度。
    blameCache.delete(key);
    blameCache.set(key, hit);
  }
  return hit;
}

export function setCachedGitBlame(key: string, lines: GitBlameLineEntry[]): void {
  blameCache.delete(key);
  blameCache.set(key, lines);
  while (blameCache.size > GIT_BLAME_CACHE_MAX_ENTRIES) {
    const oldest = blameCache.keys().next().value;
    if (oldest === undefined) break;
    blameCache.delete(oldest);
  }
}

export function clearGitBlameCache(): void {
  blameCache.clear();
}
