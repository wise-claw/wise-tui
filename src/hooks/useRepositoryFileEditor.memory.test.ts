import { describe, expect, test } from "bun:test";
import {
  collectReleasableInactiveTextTabPaths,
  type FileEditorTab,
} from "./useRepositoryFileEditor";

function makeTab(overrides: Partial<FileEditorTab> & { relativePath: string }): FileEditorTab {
  return {
    rootPath: "/repo",
    content: "const a = 1;",
    originalContent: "const a = 1;",
    loading: false,
    saving: false,
    error: null,
    ...overrides,
  };
}

describe("collectReleasableInactiveTextTabPaths", () => {
  test("keeps active tab, dirty tabs, and up to maxWarmInactive recent tabs", () => {
    const tabs: FileEditorTab[] = [
      makeTab({ relativePath: "a.ts" }),
      makeTab({ relativePath: "b.ts" }),
      makeTab({ relativePath: "c.ts" }),
      makeTab({ relativePath: "dirty.ts", content: "edited", originalContent: "orig" }),
      makeTab({ relativePath: "active.ts" }),
    ];

    const released = collectReleasableInactiveTextTabPaths({
      tabs,
      activePath: "active.ts",
      maxWarmInactive: 2,
      recentOrder: ["active.ts", "c.ts", "a.ts", "b.ts"],
      getPendingContent: () => undefined,
    });

    expect(released).toEqual(["b.ts"]);
  });

  test("releases all clean inactive text tabs when maxWarmInactive is 0 while preserving dirty and special tabs", () => {
    const tabs: FileEditorTab[] = [
      makeTab({ relativePath: "a.ts" }),
      makeTab({ relativePath: "b.ts" }),
      makeTab({ relativePath: "pending.ts" }),
      makeTab({ relativePath: "released.ts", content: "", originalContent: "", contentReleased: true }),
      makeTab({ relativePath: "diff.ts", diffOriginal: "old" }),
      makeTab({ relativePath: "active.ts" }),
    ];

    const released = collectReleasableInactiveTextTabPaths({
      tabs,
      activePath: "active.ts",
      maxWarmInactive: 0,
      getPendingContent: (path) => (path === "pending.ts" ? "unsaved" : undefined),
    });

    expect(released).toEqual(["a.ts", "b.ts"]);
  });

  test("always releases large inactive clean tabs even within maxWarmInactive", () => {
    const huge = "x".repeat(600_000);
    const tabs: FileEditorTab[] = [
      makeTab({ relativePath: "huge.ts", content: huge, originalContent: huge }),
      makeTab({ relativePath: "small.ts" }),
      makeTab({ relativePath: "active.ts" }),
    ];

    const released = collectReleasableInactiveTextTabPaths({
      tabs,
      activePath: "active.ts",
      maxWarmInactive: 3,
      recentOrder: ["active.ts", "huge.ts", "small.ts"],
      getPendingContent: () => undefined,
    });

    expect(released).toEqual(["huge.ts"]);
  });
});
