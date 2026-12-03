import type { GitBranchEntry } from "../types";

export type BranchCompareDiffMode = "three-dot" | "two-dot";

export interface BranchCompareTabState {
  repositoryPath: string;
  repositoryName?: string;
  baseRef: string;
  headRef: string;
  mode: BranchCompareDiffMode;
  refreshNonce?: number;
}

export const BRANCH_COMPARE_TAB_PREFIX = "wise-branch-compare://";

function normalizeRepoKey(repositoryPath: string): string {
  return repositoryPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

export function createBranchCompareTabPath(repositoryPath: string): string {
  const normalized = normalizeRepoKey(repositoryPath);
  return `${BRANCH_COMPARE_TAB_PREFIX}${encodeURIComponent(normalized || "repo")}`;
}

export function isBranchCompareTabPath(path: string): boolean {
  return path.startsWith(BRANCH_COMPARE_TAB_PREFIX);
}

function compactBranchRefForTab(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed) return "";
  const withoutOrigin = trimmed.startsWith("origin/") ? trimmed.slice("origin/".length) : trimmed;
  if (withoutOrigin.length <= 20) return withoutOrigin;
  const lastSlash = withoutOrigin.lastIndexOf("/");
  if (lastSlash > 0 && lastSlash < withoutOrigin.length - 1) {
    const tail = withoutOrigin.slice(lastSlash + 1);
    if (tail.length <= 20) return tail;
    return `${tail.slice(0, 18)}…`;
  }
  return `${withoutOrigin.slice(0, 18)}…`;
}

export function branchCompareTabLabel(
  state: Pick<BranchCompareTabState, "baseRef" | "headRef" | "repositoryName">,
): string {
  const base = compactBranchRefForTab(state.baseRef);
  const head = compactBranchRefForTab(state.headRef);
  if (base && head) {
    return `${base} ↔ ${head}`;
  }
  if (state.repositoryName?.trim()) {
    return `分支对比 · ${state.repositoryName.trim()}`;
  }
  return "分支对比";
}

export function branchCompareTabTitle(
  state: Pick<BranchCompareTabState, "baseRef" | "headRef" | "repositoryName" | "repositoryPath" | "mode">,
): string {
  const base = state.baseRef.trim();
  const head = state.headRef.trim();
  const modeLabel = state.mode === "three-dot" ? "PR 变更 (...)" : "分支全量 (..)";
  const repoLabel = state.repositoryName?.trim() || state.repositoryPath.trim();
  if (base && head) {
    return repoLabel
      ? `分支对比（${modeLabel}）：${base} → ${head} · ${repoLabel}`
      : `分支对比（${modeLabel}）：${base} → ${head}`;
  }
  return repoLabel ? `分支对比 · ${repoLabel}` : "分支对比";
}

const REMEMBERED_SELECTION_STORAGE_KEY = "wise.branchCompare.lastSelection.v1";

export interface RememberedBranchCompareSelection {
  baseRef: string;
  headRef: string;
  mode: BranchCompareDiffMode;
}

/** 读取某仓库上次选择的基准/对比分支（跨会话记忆）；无记录或数据损坏时返回 null。 */
export function readRememberedBranchCompareSelection(
  repositoryPath: string,
): RememberedBranchCompareSelection | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(REMEMBERED_SELECTION_STORAGE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, Partial<RememberedBranchCompareSelection>>;
    if (!map || typeof map !== "object") return null;
    const entry = map[normalizeRepoKey(repositoryPath)];
    if (
      !entry ||
      typeof entry.baseRef !== "string" ||
      typeof entry.headRef !== "string" ||
      !entry.baseRef.trim() ||
      !entry.headRef.trim()
    ) {
      return null;
    }
    return {
      baseRef: entry.baseRef,
      headRef: entry.headRef,
      mode: entry.mode === "two-dot" ? "two-dot" : "three-dot",
    };
  } catch {
    return null;
  }
}

/** 记住某仓库当前选择的基准/对比分支与对比模式，供下次打开对比页时恢复。 */
export function writeRememberedBranchCompareSelection(
  repositoryPath: string,
  selection: RememberedBranchCompareSelection,
): void {
  if (typeof window === "undefined") return;
  if (!selection.baseRef.trim() || !selection.headRef.trim()) return;
  try {
    const raw = window.localStorage.getItem(REMEMBERED_SELECTION_STORAGE_KEY);
    let parsed: unknown = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      /* 损坏数据按空记录重建 */
    }
    const map: Record<string, RememberedBranchCompareSelection> =
      parsed && typeof parsed === "object" ? (parsed as Record<string, RememberedBranchCompareSelection>) : {};
    map[normalizeRepoKey(repositoryPath)] = selection;
    window.localStorage.setItem(REMEMBERED_SELECTION_STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

const PREFERRED_LOCAL_BASE_NAMES = ["main", "master", "develop", "dev"];
const PREFERRED_REMOTE_BASE_NAMES = [
  "origin/main",
  "origin/master",
  "origin/develop",
  "origin/dev",
];

/**
 * 打开分支对比且未显式指定分支时，智能推算默认的「基准分支」与「对比分支」：
 * - headRef 默认当前分支（没有则取第一个本地分支）
 * - baseRef 优先匹配常见本地主干 → 其它本地分支 → 常见远端主干（避开 origin/<head>）→ 其它远端分支 → origin/<head>
 */
export function pickDefaultCompareBranches(
  branches: readonly GitBranchEntry[],
  currentBranchHint?: string | null,
): { baseRef: string; headRef: string } {
  if (branches.length === 0) {
    const hint = currentBranchHint?.trim() ?? "";
    return { baseRef: "", headRef: hint };
  }

  const localBranches = branches.filter((item) => !item.isRemote);
  const remoteBranches = branches.filter((item) => item.isRemote);
  const currentEntry =
    localBranches.find((item) => item.isCurrent) ??
    (currentBranchHint?.trim()
      ? branches.find((item) => item.name === currentBranchHint.trim())
      : undefined) ??
    localBranches[0] ??
    branches[0]!;

  const headRef = currentEntry.name;
  const sameTrackingRemote = `origin/${headRef}`;

  for (const preferred of PREFERRED_LOCAL_BASE_NAMES) {
    const match = localBranches.find((item) => item.name === preferred && item.name !== headRef);
    if (match) {
      return { baseRef: match.name, headRef };
    }
  }

  const otherLocal = localBranches.find((item) => item.name !== headRef);
  if (otherLocal) {
    return { baseRef: otherLocal.name, headRef };
  }

  for (const preferred of PREFERRED_REMOTE_BASE_NAMES) {
    const match = remoteBranches.find(
      (item) => item.name === preferred && item.name !== headRef && item.name !== sameTrackingRemote,
    );
    if (match) {
      return { baseRef: match.name, headRef };
    }
  }

  const distinctRemote =
    remoteBranches.find((item) => item.name !== headRef && item.name !== sameTrackingRemote) ??
    remoteBranches.find((item) => item.name !== headRef);
  if (distinctRemote) {
    return { baseRef: distinctRemote.name, headRef };
  }

  return { baseRef: headRef, headRef };
}
