import { afterEach, describe, expect, test } from "bun:test";
import {
  clearPaneEditorPanelContext,
  isWideAuxSurfaceActiveInPane,
  isWideCodeCompareActiveInPane,
  resetPaneEditorPanelContextStoreForTests,
  setPaneEditorPanelContext,
} from "./paneEditorPanelContextStore";

afterEach(() => {
  resetPaneEditorPanelContextStoreForTests();
});

describe("isWideCodeCompareActiveInPane", () => {
  test("returns false when pane has no editor context or active regular file", () => {
    expect(isWideCodeCompareActiveInPane(0)).toBe(false);

    setPaneEditorPanelContext(0, {
      activePath: "src/index.ts",
      tabs: [{ relativePath: "src/index.ts", content: "" }],
    });
    expect(isWideCodeCompareActiveInPane(0)).toBe(false);
  });

  test("returns true when active tab is a branch compare tab", () => {
    setPaneEditorPanelContext(0, {
      activePath: "__wise_branch_compare__::/repo",
      tabs: [
        { relativePath: "src/index.ts" },
        {
          relativePath: "__wise_branch_compare__::/repo",
          branchCompare: { repositoryPath: "/repo", baseRef: "develop", headRef: "main", mode: "three-dot" },
        },
      ],
    });
    expect(isWideCodeCompareActiveInPane(0)).toBe(true);
  });

  test("returns true for single-file git diff and commit compare tabs", () => {
    setPaneEditorPanelContext(0, {
      activePath: "src/a.ts",
      tabs: [{ relativePath: "src/a.ts", diffOriginal: "old" }],
    });
    expect(isWideCodeCompareActiveInPane(0)).toBe(true);

    setPaneEditorPanelContext(0, {
      activePath: "src/b.ts",
      tabs: [{ relativePath: "src/b.ts", gitDiffSection: "unstaged" }],
    });
    expect(isWideCodeCompareActiveInPane(0)).toBe(true);

    setPaneEditorPanelContext(0, {
      activePath: "src/c.ts",
      tabs: [{ relativePath: "src/c.ts", gitCommitSha: "abc123" }],
    });
    expect(isWideCodeCompareActiveInPane(0)).toBe(true);

    setPaneEditorPanelContext(0, {
      activePath: "src/d.ts",
      tabs: [{ relativePath: "src/d.ts", gitCommitCompare: { baseSha: "a", headSha: "b" } }],
    });
    expect(isWideCodeCompareActiveInPane(0)).toBe(true);
  });

  test("tracks active tab switches and context clearing per pane", () => {
    setPaneEditorPanelContext(1, {
      activePath: "src/index.ts",
      tabs: [
        { relativePath: "src/index.ts" },
        { relativePath: "__wise_branch_compare__::/repo", branchCompare: { baseRef: "main", headRef: "feat" } },
      ],
    });
    expect(isWideCodeCompareActiveInPane(1)).toBe(false);

    clearPaneEditorPanelContext(1);
    expect(isWideCodeCompareActiveInPane(1)).toBe(false);
    expect(isWideAuxSurfaceActiveInPane(1)).toBe(false);
  });

  test("isWideAuxSurfaceActiveInPane detects webPreview tabs immediately", () => {
    setPaneEditorPanelContext(0, {
      activePath: "about:blank",
      tabs: [{ relativePath: "about:blank", webPreview: { url: "about:blank", label: "新标签页" } }],
    });
    expect(isWideCodeCompareActiveInPane(0)).toBe(false);
    expect(isWideAuxSurfaceActiveInPane(0)).toBe(true);
  });
});
