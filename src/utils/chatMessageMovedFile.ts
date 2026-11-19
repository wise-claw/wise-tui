/**
 * 会话消息文件行「文件被移动后仍能打开」的候选挑选逻辑（纯函数，无 IO）。
 *
 * AI 在会话里可能先用 Write 生成文件 A，随后用 mv / 重命名把它挪到 B；
 * 消息里记录的仍是旧路径 A。点击时若 A 已不存在，就在仓库内按文件名搜索，
 * 用这里的规则从搜索结果里挑出最可能是 B 的路径。
 */

export interface MovedFileCandidate {
  path: string;
  isDir: boolean;
}

function normalizePath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
}

/** 取路径末段文件名（大小写无关比较时先用它做精确匹配）。 */
export function chatMessageFileBasename(relativePath: string): string {
  const norm = normalizePath(relativePath);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function directorySegments(relativePath: string): string[] {
  const norm = normalizePath(relativePath);
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return [];
  return norm.slice(0, idx).split("/").filter(Boolean);
}

/**
 * 从仓库搜索候选中挑出「原文件被移动后的新位置」。
 *
 * 规则：
 * 1. 只要 basename 精确相同（不区分大小写）的文件，目录项直接排除 —— 移动通常不改名，
 *    这样能避免打开同名同目录之外的无关文件；
 * 2. 候选唯一 → 直接返回；
 * 3. 多个候选 → 按与原路径的目录重合度打分（共同目录段 + 共同前/后缀目录），
 *    分数最高且严格领先时返回；打平则放弃猜测，交回调用方给出「找不到」提示。
 */
export function pickMovedFileCandidate(
  originalRelativePath: string,
  candidates: readonly MovedFileCandidate[],
): string | null {
  const targetBase = chatMessageFileBasename(originalRelativePath).toLowerCase();
  if (!targetBase) return null;

  const originalDirs = directorySegments(originalRelativePath);
  const originalDirSet = new Set(originalDirs.map((segment) => segment.toLowerCase()));

  const exactPaths = candidates
    .filter((candidate) => !candidate.isDir)
    .map((candidate) => normalizePath(candidate.path))
    .filter((path) => path && chatMessageFileBasename(path).toLowerCase() === targetBase);

  const unique = Array.from(new Set(exactPaths));
  if (unique.length === 0) return null;
  if (unique.length === 1) return unique[0]!;

  const scored = unique.map((path) => {
    const dirs = directorySegments(path);
    let overlap = 0;
    for (const dir of dirs) {
      if (originalDirSet.has(dir.toLowerCase())) overlap += 1;
    }
    let prefix = 0;
    while (
      prefix < dirs.length &&
      prefix < originalDirs.length &&
      dirs[prefix]!.toLowerCase() === originalDirs[prefix]!.toLowerCase()
    ) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < dirs.length &&
      suffix < originalDirs.length &&
      dirs[dirs.length - 1 - suffix]!.toLowerCase() ===
        originalDirs[originalDirs.length - 1 - suffix]!.toLowerCase()
    ) {
      suffix += 1;
    }
    return { path, score: overlap * 2 + prefix * 3 + suffix * 3 };
  });
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  // 平局不猜：打开错文件比提示「找不到」更糟。
  if (scored.length >= 2 && scored[0]!.score === scored[1]!.score) return null;
  return scored[0]!.path;
}
