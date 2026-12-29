import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  applyWorkspaceGitDirtyFromGitStatus,
  resetWorkspaceGitDirtyStoreForTests,
} from "../../stores/workspaceGitDirtyStore";
import {
  MultiRepoGitDirtyIndicator,
  RepositoryGitDirtyIndicator,
  formatGitDirtyTooltip,
} from "./RepositoryGitDirtyIndicator";

const DOM_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "SVGElement",
  "SVGSVGElement",
  "Element",
  "Node",
  "DocumentFragment",
  "ShadowRoot",
  "Event",
  "MouseEvent",
  "PointerEvent",
  "CustomEvent",
  "getComputedStyle",
  "ResizeObserver",
  "MutationObserver",
  "IntersectionObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "navigator",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let saved: Record<string, unknown> = {};
let domWindow: Window;
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  for (const key of DOM_KEYS) {
    saved[key] = (globalThis as Record<string, unknown>)[key];
  }
  domWindow = new Window({ url: "http://localhost" });
  for (const key of DOM_KEYS) {
    if (key === "IS_REACT_ACT_ENVIRONMENT") continue;
    (globalThis as Record<string, unknown>)[key] = (domWindow as unknown as Record<string, unknown>)[key];
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  resetWorkspaceGitDirtyStoreForTests();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetWorkspaceGitDirtyStoreForTests();
  await domWindow.happyDOM.abort();
  for (const key of DOM_KEYS) {
    (globalThis as Record<string, unknown>)[key] = saved[key];
  }
  saved = {};
});

describe("RepositoryGitDirtyIndicator", () => {
  test("renders nothing when repository is clean", async () => {
    await act(async () => {
      root.render(<RepositoryGitDirtyIndicator repositoryPath="/repo/clean" />);
    });

    expect(container.querySelector(".app-repository-git-dirty-badge")).toBeNull();
  });

  test("renders subtle dot reactively with Chinese tooltip and no visible count text", async () => {
    await act(async () => {
      root.render(<RepositoryGitDirtyIndicator repositoryPath="/repo/app" />);
    });

    expect(container.querySelector(".app-repository-git-dirty-badge")).toBeNull();

    await act(async () => {
      applyWorkspaceGitDirtyFromGitStatus("/repo/app", {
        staged: [{ path: "a.ts", status: "M", additions: 1, deletions: 0 }],
        unstaged: [
          { path: "b.ts", status: "M", additions: 2, deletions: 1 },
          { path: "c.ts", status: "?", additions: 3, deletions: 0 },
        ],
        branch: "main",
        additions: 6,
        deletions: 1,
        ahead: 0,
        behind: 0,
        upstream: null,
      });
    });

    const badge = container.querySelector(".app-repository-git-dirty-badge");
    expect(badge).toBeTruthy();
    expect(badge?.querySelector(".app-repository-git-dirty-badge__dot")).toBeTruthy();
    expect(badge?.textContent).toBe("");
    expect(badge?.getAttribute("data-changed-count")).toBe("3");
    expect(badge?.getAttribute("aria-label")).toBe("有 3 个文件变更（已暂存 1 · 未暂存 2）");

    // Verify reactive update keeps minimal dot without visible count text
    await act(async () => {
      applyWorkspaceGitDirtyFromGitStatus("/repo/app", {
        staged: [],
        unstaged: Array.from({ length: 105 }, (_, i) => ({
          path: `file-${i}.ts`,
          status: "M",
          additions: 1,
          deletions: 0,
        })),
        branch: "main",
        additions: 105,
        deletions: 0,
        ahead: 0,
        behind: 0,
        upstream: null,
      });
    });

    const updatedBadge = container.querySelector(".app-repository-git-dirty-badge");
    expect(updatedBadge?.textContent).toBe("");
    expect(updatedBadge?.getAttribute("data-changed-count")).toBe("105");
    expect(updatedBadge?.getAttribute("aria-label")).toBe("有 105 个文件变更（未暂存 105）");
  });

  test("MultiRepoGitDirtyIndicator aggregates changes across member repositories", async () => {
    await act(async () => {
      root.render(
        <MultiRepoGitDirtyIndicator repositoryPaths={["/repo/one", "/repo/two"]} />,
      );
    });
    expect(container.querySelector(".app-repository-git-dirty-badge")).toBeNull();

    await act(async () => {
      applyWorkspaceGitDirtyFromGitStatus("/repo/one", {
        staged: [{ path: "a.ts", status: "A", additions: 1, deletions: 0 }],
        unstaged: [],
        branch: "main",
        additions: 1,
        deletions: 0,
        ahead: 0,
        behind: 0,
        upstream: null,
      });
      applyWorkspaceGitDirtyFromGitStatus("/repo/two", {
        staged: [],
        unstaged: [
          { path: "b.ts", status: "M", additions: 2, deletions: 0 },
          { path: "c.ts", status: "?", additions: 1, deletions: 0 },
        ],
        branch: "main",
        additions: 3,
        deletions: 0,
        ahead: 0,
        behind: 0,
        upstream: null,
      });
    });

    const badge = container.querySelector(".app-repository-git-dirty-badge--multi");
    expect(badge).toBeTruthy();
    expect(badge?.querySelector(".app-repository-git-dirty-badge__dot")).toBeTruthy();
    expect(badge?.textContent).toBe("");
    expect(badge?.getAttribute("data-changed-count")).toBe("3");
    expect(badge?.getAttribute("aria-label")).toBe("有 3 个文件变更（已暂存 1 · 未暂存 2）");
  });

  test("formatGitDirtyTooltip formats staged-only, unstaged-only, and generic counts", () => {
    expect(
      formatGitDirtyTooltip({
        changedCount: 2,
        stagedCount: 2,
        unstagedCount: 0,
        isGitRepo: true,
      }),
    ).toBe("有 2 个文件变更（已暂存 2）");
    expect(
      formatGitDirtyTooltip({
        changedCount: 4,
        stagedCount: 0,
        unstagedCount: 4,
        isGitRepo: true,
      }),
    ).toBe("有 4 个文件变更（未暂存 4）");
    expect(
      formatGitDirtyTooltip({
        changedCount: 1,
        stagedCount: 0,
        unstagedCount: 0,
        isGitRepo: true,
      }),
    ).toBe("有 1 个文件变更");
  });
});
