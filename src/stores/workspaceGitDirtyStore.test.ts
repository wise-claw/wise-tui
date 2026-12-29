import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { GitStatusResponse, GitWorkspaceDirtyStatus } from "../types";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

let gitChangedHandler: ((event: { payload?: { path?: string } }) => void) | null = null;
const unlistenMock = mock(() => undefined);
const listenMock = mock(
  async (_event: string, handler: (event: { payload?: { path?: string } }) => void) => {
    gitChangedHandler = handler;
    return unlistenMock;
  },
);

mock.module("@tauri-apps/api/event", () => ({
  listen: listenMock,
}));

const {
  acquireWorkspaceGitDirtyPaths,
  applyWorkspaceGitDirtyFromGitStatus,
  resetWorkspaceGitDirtyStoreForTests,
  setWorkspaceGitDirtyFetcherForTests,
  useWorkspaceGitDirty,
} = await import("./workspaceGitDirtyStore");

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
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  gitChangedHandler = null;
  listenMock.mockClear();
  unlistenMock.mockClear();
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

function Probe({ path, onRender }: { path: string; onRender: (count: number) => void }) {
  const dirty = useWorkspaceGitDirty(path);
  onRender(dirty.changedCount);
  return createElement("span", { "data-path": path }, dirty.changedCount);
}

describe("workspaceGitDirtyStore", () => {
  test("batch scan updates per-path state and only notifies the affected path listener", async () => {
    let scanCount = 0;
    const fetcher = mock(async (paths: readonly string[]): Promise<GitWorkspaceDirtyStatus[]> => {
      scanCount += 1;
      return paths.map((path) =>
        path === "/repo/a"
          ? { path, isGitRepo: true, changedCount: scanCount === 1 ? 3 : 5, stagedCount: 1, unstagedCount: scanCount === 1 ? 2 : 4 }
          : { path, isGitRepo: false, changedCount: 0, stagedCount: 0, unstagedCount: 0 },
      );
    });
    setWorkspaceGitDirtyFetcherForTests(fetcher);

    const rendersA: number[] = [];
    const rendersB: number[] = [];
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(Probe, { path: "/repo/a", onRender: (c) => rendersA.push(c) }),
          createElement(Probe, { path: "/repo/b", onRender: (c) => rendersB.push(c) }),
        ),
      );
    });

    let release!: () => void;
    await act(async () => {
      release = acquireWorkspaceGitDirtyPaths(["/repo/a", "/repo/b/"]);
      await waitMs(170);
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(rendersA).toEqual([0, 3]);
    expect(rendersB).toEqual([0]);

    // Subsequent update to /repo/a only notifies /repo/a listener, not /repo/b
    await act(async () => {
      gitChangedHandler?.({ payload: { path: "/repo/a" } });
      await waitMs(200);
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(rendersA).toEqual([0, 3, 5]);
    expect(rendersB).toEqual([0]);

    release();
  });

  test("sequence guard prevents slow batch scan from overwriting newer git_status result", async () => {
    const slow = deferred<GitWorkspaceDirtyStatus[]>();
    const fetcher = mock(() => slow.promise);
    setWorkspaceGitDirtyFetcherForTests(fetcher);

    const renders: number[] = [];
    await act(async () => {
      root.render(
        createElement(Probe, { path: "/repo/a", onRender: (c) => renders.push(c) }),
      );
    });

    let release!: () => void;
    await act(async () => {
      release = acquireWorkspaceGitDirtyPaths(["/repo/a"]);
      await waitMs(170);
    });

    // While batch scan is in flight, a commit completes and full status reports 0 changes.
    await act(async () => {
      const cleanStatus: GitStatusResponse = {
        staged: [],
        unstaged: [],
        branch: "main",
        additions: 0,
        deletions: 0,
        ahead: 1,
        behind: 0,
        upstream: "origin/main",
      };
      applyWorkspaceGitDirtyFromGitStatus("/repo/a/", cleanStatus);
    });

    // Stale batch scan finishes later claiming 4 dirty files — must be ignored.
    await act(async () => {
      slow.resolve([
        { path: "/repo/a", isGitRepo: true, changedCount: 4, stagedCount: 1, unstagedCount: 3 },
      ]);
      await waitMs(20);
    });

    expect(renders.at(-1)).toBe(0);
    release();
  });

  test("deduplicates files that are both staged and modified in applyWorkspaceGitDirtyFromGitStatus", async () => {
    const renders: number[] = [];
    await act(async () => {
      root.render(
        createElement(Probe, { path: "/repo/mix", onRender: (c) => renders.push(c) }),
      );
    });

    await act(async () => {
      applyWorkspaceGitDirtyFromGitStatus("/repo/mix", {
        staged: [
          { path: "src/a.ts", status: "M", additions: 1, deletions: 0 },
          { path: "src/b.ts", status: "A", additions: 2, deletions: 0 },
        ],
        unstaged: [
          { path: "src/a.ts", status: "M", additions: 3, deletions: 1 },
          { path: "src/c.ts", status: "?", additions: 5, deletions: 0 },
        ],
        branch: "main",
        additions: 11,
        deletions: 1,
        ahead: 0,
        behind: 0,
        upstream: null,
      });
    });

    expect(renders).toEqual([0, 3]);
  });

  test("git-changed triggers targeted refresh for tracked paths and ignores untracked paths", async () => {
    const calls: string[][] = [];
    setWorkspaceGitDirtyFetcherForTests(async (paths) => {
      calls.push([...paths]);
      return paths.map((path) => ({
        path,
        isGitRepo: true,
        changedCount: calls.length,
        stagedCount: 0,
        unstagedCount: calls.length,
      }));
    });

    const release = acquireWorkspaceGitDirtyPaths(["/repo/tracked"]);
    await waitMs(170);
    expect(calls).toEqual([["/repo/tracked"]]);
    expect(gitChangedHandler).toBeTruthy();

    // Untracked path should be ignored
    gitChangedHandler?.({ payload: { path: "/repo/other" } });
    await waitMs(200);
    expect(calls).toEqual([["/repo/tracked"]]);

    // Tracked path (with trailing slash) triggers targeted refresh
    gitChangedHandler?.({ payload: { path: "/repo/tracked/" } });
    await waitMs(200);
    expect(calls).toEqual([["/repo/tracked"], ["/repo/tracked"]]);

    release();
    expect(unlistenMock).toHaveBeenCalledTimes(1);
  });

  test("releasing all leases tears down listeners cleanly including pending listen promise", async () => {
    const delayedListen = deferred<() => void>();
    const lateUnlisten = mock(() => undefined);
    listenMock.mockImplementationOnce(() => delayedListen.promise);

    const release = acquireWorkspaceGitDirtyPaths(["/repo/temp"]);
    release();

    delayedListen.resolve(lateUnlisten);
    await waitMs(20);
    expect(lateUnlisten).toHaveBeenCalledTimes(1);
  });
});
