import { describe, expect, test } from "bun:test";
import {
  branchCompareTabLabel,
  branchCompareTabTitle,
  createBranchCompareTabPath,
  isBranchCompareTabPath,
  pickDefaultCompareBranches,
} from "./branchCompareTab";
import type { GitBranchEntry } from "../types";

function makeBranch(overrides: Partial<GitBranchEntry> & { name: string }): GitBranchEntry {
  return {
    isRemote: false,
    isCurrent: false,
    lastCommitTimestamp: 1700000000,
    lastCommitSummary: "commit",
    author: "dev",
    ...overrides,
  };
}

describe("branchCompareTab helpers", () => {
  test("createBranchCompareTabPath normalizes slashes and roundtrips predicate", () => {
    const a = createBranchCompareTabPath("/Users/dev/project/");
    const b = createBranchCompareTabPath("/Users/dev/project");
    expect(a).toBe(b);
    expect(isBranchCompareTabPath(a)).toBe(true);
    expect(isBranchCompareTabPath("src/App.tsx")).toBe(false);
  });

  test("branchCompareTabLabel formats active pair or fallback", () => {
    expect(branchCompareTabLabel({ baseRef: "main", headRef: "feat/diff" })).toBe("main ↔ feat/diff");
    expect(
      branchCompareTabLabel({
        baseRef: "origin/main",
        headRef: "origin/docs/ch2-preserved-thinking",
      }),
    ).toBe("main ↔ ch2-preserved-thin…");
    expect(branchCompareTabLabel({ baseRef: "", headRef: "", repositoryName: "wise-tui" })).toBe("分支对比 · wise-tui");
    expect(branchCompareTabLabel({ baseRef: "", headRef: "" })).toBe("分支对比");
  });

  test("branchCompareTabTitle includes diff mode and repository info", () => {
    const title = branchCompareTabTitle({
      baseRef: "main",
      headRef: "feat/x",
      mode: "three-dot",
      repositoryPath: "/repo",
      repositoryName: "wise",
    });
    expect(title).toContain("PR 变更");
    expect(title).toContain("main → feat/x");
    expect(title).toContain("wise");
  });

  test("pickDefaultCompareBranches prefers main/master against current feature branch", () => {
    const branches = [
      makeBranch({ name: "feat/compare", isCurrent: true }),
      makeBranch({ name: "feat/other" }),
      makeBranch({ name: "main" }),
      makeBranch({ name: "origin/main", isRemote: true }),
    ];
    expect(pickDefaultCompareBranches(branches)).toEqual({
      baseRef: "main",
      headRef: "feat/compare",
    });
  });

  test("pickDefaultCompareBranches falls back to other local/remote when already on main", () => {
    const branches = [
      makeBranch({ name: "main", isCurrent: true }),
      makeBranch({ name: "release/1.0" }),
      makeBranch({ name: "origin/main", isRemote: true }),
    ];
    expect(pickDefaultCompareBranches(branches)).toEqual({
      baseRef: "release/1.0",
      headRef: "main",
    });
  });

  test("pickDefaultCompareBranches avoids matching origin/<head> when another remote exists", () => {
    const branches = [
      makeBranch({ name: "feat/a", isCurrent: true }),
      makeBranch({ name: "origin/feat/a", isRemote: true }),
      makeBranch({ name: "origin/release", isRemote: true }),
    ];
    expect(pickDefaultCompareBranches(branches)).toEqual({
      baseRef: "origin/release",
      headRef: "feat/a",
    });
  });
});
