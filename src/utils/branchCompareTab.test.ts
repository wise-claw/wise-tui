import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  branchCompareTabLabel,
  branchCompareTabTitle,
  createBranchCompareTabPath,
  isBranchCompareTabPath,
  pickDefaultCompareBranches,
  readRememberedBranchCompareSelection,
  writeRememberedBranchCompareSelection,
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

describe("remembered branch compare selection", () => {
  const globalScope = globalThis as { window?: { localStorage: Storage } };
  let previousWindow: { localStorage: Storage } | undefined;

  beforeEach(() => {
    previousWindow = globalScope.window;
    const storage = new Map<string, string>();
    const mock = {
      getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
      clear: () => storage.clear(),
      key: (index: number) => Array.from(storage.keys())[index] ?? null,
      get length() {
        return storage.size;
      },
    } as Storage;
    globalScope.window = { localStorage: mock };
  });

  afterEach(() => {
    globalScope.window = previousWindow;
  });

  test("roundtrips selection per repository with normalized path", () => {
    writeRememberedBranchCompareSelection("/repo/a/", {
      baseRef: "origin/develop",
      headRef: "master",
      mode: "two-dot",
    });
    expect(readRememberedBranchCompareSelection("/repo/a")).toEqual({
      baseRef: "origin/develop",
      headRef: "master",
      mode: "two-dot",
    });
    expect(readRememberedBranchCompareSelection("/repo/b")).toBeNull();
  });

  test("keeps repositories isolated and overwrites latest selection", () => {
    writeRememberedBranchCompareSelection("/repo/a", {
      baseRef: "main",
      headRef: "feat/x",
      mode: "three-dot",
    });
    writeRememberedBranchCompareSelection("/repo/b", {
      baseRef: "origin/main",
      headRef: "dev",
      mode: "three-dot",
    });
    writeRememberedBranchCompareSelection("/repo/a", {
      baseRef: "origin/develop",
      headRef: "master",
      mode: "three-dot",
    });
    expect(readRememberedBranchCompareSelection("/repo/a")?.baseRef).toBe("origin/develop");
    expect(readRememberedBranchCompareSelection("/repo/b")?.baseRef).toBe("origin/main");
  });

  test("ignores empty refs and corrupted storage", () => {
    writeRememberedBranchCompareSelection("/repo/a", {
      baseRef: "",
      headRef: "master",
      mode: "three-dot",
    });
    expect(readRememberedBranchCompareSelection("/repo/a")).toBeNull();
    globalScope.window!.localStorage.setItem("wise.branchCompare.lastSelection.v1", "{oops");
    expect(readRememberedBranchCompareSelection("/repo/a")).toBeNull();
    writeRememberedBranchCompareSelection("/repo/a", {
      baseRef: "main",
      headRef: "dev",
      mode: "three-dot",
    });
    expect(readRememberedBranchCompareSelection("/repo/a")?.baseRef).toBe("main");
  });

  test("normalizes unknown mode to three-dot", () => {
    globalScope.window!.localStorage.setItem(
      "wise.branchCompare.lastSelection.v1",
      JSON.stringify({ "/repo/a": { baseRef: "main", headRef: "dev", mode: "bogus" } }),
    );
    expect(readRememberedBranchCompareSelection("/repo/a")?.mode).toBe("three-dot");
  });
});
