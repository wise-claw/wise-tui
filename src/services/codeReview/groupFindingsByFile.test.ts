import { describe, expect, test } from "bun:test";
import type { CodeReviewFinding } from "../../types/codeReview";
import {
  buildCodeReviewFindingEntries,
  countCodeReviewFindingStatuses,
  filterCodeReviewFindingEntries,
  findCodeReviewEntryIndex,
  groupCodeReviewFindingsByFile,
} from "./groupFindingsByFile";

function finding(partial: Partial<CodeReviewFinding> & Pick<CodeReviewFinding, "path" | "title">): CodeReviewFinding {
  return {
    severity: "MEDIUM",
    confidence: "HIGH",
    line: 1,
    detail: "",
    fix: "",
    ...partial,
  };
}

describe("groupCodeReviewFindingsByFile", () => {
  test("groups preserving file order and filters severity", () => {
    const entries = buildCodeReviewFindingEntries([
      finding({ path: "b.ts", title: "b1", severity: "LOW" }),
      finding({ path: "a.ts", title: "a1", severity: "HIGH" }),
      finding({ path: "b.ts", title: "b2", severity: "CRITICAL" }),
    ]);
    const groups = groupCodeReviewFindingsByFile(entries);
    expect(groups.map((group) => group.path)).toEqual(["b.ts", "a.ts"]);
    expect(groups[0]?.entries).toHaveLength(2);
    expect(groups[0]?.highOrCritical).toBe(1);
    expect(groups[0]?.openCount).toBe(2);

    const filtered = filterCodeReviewFindingEntries(entries, "HIGH_PLUS");
    expect(filtered.map((entry) => entry.finding.title)).toEqual(["a1", "b2"]);
    expect(findCodeReviewEntryIndex(filtered, filtered[1]!.key)).toBe(1);
  });

  test("filters by status and search query and counts statuses", () => {
    const list = [
      finding({ path: "src/auth.ts", title: "missing token check", severity: "HIGH" }),
      finding({ path: "src/ui.tsx", title: "stale closure", severity: "MEDIUM", status: "resolved" }),
      finding({ path: "src/net.ts", title: "retry noise", severity: "LOW", status: "dismissed" }),
    ];
    expect(countCodeReviewFindingStatuses(list)).toEqual({
      open: 1,
      resolved: 1,
      dismissed: 1,
      total: 3,
    });
    const entries = buildCodeReviewFindingEntries(list);
    expect(
      filterCodeReviewFindingEntries(entries, "ALL", { statusFilter: "OPEN" }).map(
        (e) => e.finding.path,
      ),
    ).toEqual(["src/auth.ts"]);
    expect(
      filterCodeReviewFindingEntries(entries, "ALL", { statusFilter: "RESOLVED" }).map(
        (e) => e.finding.path,
      ),
    ).toEqual(["src/ui.tsx"]);
    expect(
      filterCodeReviewFindingEntries(entries, "ALL", { searchQuery: "closure" }).map(
        (e) => e.finding.title,
      ),
    ).toEqual(["stale closure"]);
  });
});
