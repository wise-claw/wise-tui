import type { CodeReviewFinding, CodeReviewFindingStatus } from "../../types/codeReview";
import { codeReviewFindingListKey } from "../../utils/monacoCodeReviewFindingDecorations";

export type CodeReviewSeverityFilter =
  | "ALL"
  | "HIGH_PLUS"
  | "CRITICAL"
  | "HIGH"
  | "MEDIUM"
  | "LOW";

export type CodeReviewStatusFilter = "ALL" | "OPEN" | "RESOLVED" | "DISMISSED";

export type CodeReviewFindingEntry = {
  finding: CodeReviewFinding;
  index: number;
  key: string;
};

export type CodeReviewFindingFileGroup = {
  path: string;
  entries: CodeReviewFindingEntry[];
  highOrCritical: number;
  openCount: number;
};

export type CodeReviewFindingStatusCounts = {
  open: number;
  resolved: number;
  dismissed: number;
  total: number;
};

function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, "/") || "(unknown)";
}

export function normalizeCodeReviewFindingStatus(
  status: CodeReviewFinding["status"] | string | undefined,
): CodeReviewFindingStatus {
  if (status === "resolved" || status === "dismissed") return status;
  return "open";
}

export function countCodeReviewFindingStatuses(
  findings: ReadonlyArray<Pick<CodeReviewFinding, "status">>,
): CodeReviewFindingStatusCounts {
  const counts: CodeReviewFindingStatusCounts = {
    open: 0,
    resolved: 0,
    dismissed: 0,
    total: findings.length,
  };
  for (const finding of findings) {
    const status = normalizeCodeReviewFindingStatus(finding.status);
    counts[status] += 1;
  }
  return counts;
}

export function buildCodeReviewFindingEntries(
  findings: ReadonlyArray<CodeReviewFinding>,
): CodeReviewFindingEntry[] {
  return findings.map((finding, index) => ({
    finding,
    index,
    key: codeReviewFindingListKey(finding, index),
  }));
}

export function matchesCodeReviewSeverityFilter(
  severity: string,
  filter: CodeReviewSeverityFilter,
): boolean {
  switch (filter) {
    case "ALL":
      return true;
    case "HIGH_PLUS":
      return severity === "CRITICAL" || severity === "HIGH";
    case "CRITICAL":
    case "HIGH":
    case "MEDIUM":
    case "LOW":
      return severity === filter;
    default:
      return true;
  }
}

export function matchesCodeReviewStatusFilter(
  status: CodeReviewFinding["status"],
  filter: CodeReviewStatusFilter,
): boolean {
  if (filter === "ALL") return true;
  const normalized = normalizeCodeReviewFindingStatus(status);
  if (filter === "OPEN") return normalized === "open";
  if (filter === "RESOLVED") return normalized === "resolved";
  if (filter === "DISMISSED") return normalized === "dismissed";
  return true;
}

export function matchesCodeReviewSearchQuery(
  finding: Pick<CodeReviewFinding, "path" | "title" | "detail" | "fix">,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return (
    finding.path.toLowerCase().includes(needle) ||
    finding.title.toLowerCase().includes(needle) ||
    finding.detail.toLowerCase().includes(needle) ||
    finding.fix.toLowerCase().includes(needle)
  );
}

export function filterCodeReviewFindingEntries(
  entries: ReadonlyArray<CodeReviewFindingEntry>,
  filter: CodeReviewSeverityFilter,
  options?: {
    statusFilter?: CodeReviewStatusFilter;
    searchQuery?: string;
  },
): CodeReviewFindingEntry[] {
  const statusFilter = options?.statusFilter ?? "ALL";
  const searchQuery = options?.searchQuery?.trim() ?? "";
  return entries.filter((entry) => {
    if (!matchesCodeReviewSeverityFilter(String(entry.finding.severity), filter)) return false;
    if (!matchesCodeReviewStatusFilter(entry.finding.status, statusFilter)) return false;
    if (searchQuery && !matchesCodeReviewSearchQuery(entry.finding, searchQuery)) return false;
    return true;
  });
}

/** Group findings by file path; preserves first-seen file order. */
export function groupCodeReviewFindingsByFile(
  entries: ReadonlyArray<CodeReviewFindingEntry>,
): CodeReviewFindingFileGroup[] {
  const byPath = new Map<string, CodeReviewFindingEntry[]>();
  const order: string[] = [];

  for (const entry of entries) {
    const path = normalizePath(entry.finding.path);
    let list = byPath.get(path);
    if (!list) {
      list = [];
      byPath.set(path, list);
      order.push(path);
    }
    list.push(entry);
  }

  return order.map((path) => {
    const groupEntries = byPath.get(path) ?? [];
    return {
      path,
      entries: groupEntries,
      highOrCritical: groupEntries.filter((entry) => {
        const severity = String(entry.finding.severity);
        return severity === "CRITICAL" || severity === "HIGH";
      }).length,
      openCount: groupEntries.filter(
        (entry) => normalizeCodeReviewFindingStatus(entry.finding.status) === "open",
      ).length,
    };
  });
}

export function findCodeReviewEntryIndex(
  entries: ReadonlyArray<CodeReviewFindingEntry>,
  key: string | null | undefined,
): number {
  if (!key) return -1;
  return entries.findIndex((entry) => entry.key === key);
}
