import { describe, expect, test } from "bun:test";
import {
  WISE_WORKSPACE_EXPAND_RUNNING_REPOSITORIES_REQUESTED,
  matchWorkspaceExpandRunningRepositoriesShortcut,
  requestWorkspaceExpandRunningRepositories,
} from "./workspaceSidebarUiEvents";

const baseKey = (
  overrides: Partial<Parameters<typeof matchWorkspaceExpandRunningRepositoriesShortcut>[0]> = {},
) => ({
  code: "KeyA",
  key: "a",
  altKey: true,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  isComposing: false,
  defaultPrevented: false,
  ...overrides,
});

describe("workspaceSidebarUiEvents", () => {
  test("matches Alt+A, Alt+a, and macOS Option+A (key='å')", () => {
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey())).toBe(true);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ key: "A" }))).toBe(true);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ key: "å" }))).toBe(true);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ code: "", key: "a" }))).toBe(true);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ code: "", key: "A" }))).toBe(true);
  });

  test("rejects modified, prevented, composing, or unrelated keys", () => {
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ altKey: false }))).toBe(false);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ metaKey: true }))).toBe(false);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ ctrlKey: true }))).toBe(false);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ shiftKey: true }))).toBe(false);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ metaKey: true, altKey: false }))).toBe(false);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ ctrlKey: true, altKey: false }))).toBe(false);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ isComposing: true }))).toBe(false);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ defaultPrevented: true }))).toBe(false);
    expect(matchWorkspaceExpandRunningRepositoriesShortcut(baseKey({ code: "KeyB", key: "b" }))).toBe(false);
  });

  test("requestWorkspaceExpandRunningRepositories dispatches window custom event", () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const target = new EventTarget();
    (globalThis as { window?: unknown }).window = target;
    let called = 0;
    const listener = () => {
      called += 1;
    };
    target.addEventListener(WISE_WORKSPACE_EXPAND_RUNNING_REPOSITORIES_REQUESTED, listener);
    try {
      requestWorkspaceExpandRunningRepositories();
      expect(called).toBe(1);
    } finally {
      target.removeEventListener(WISE_WORKSPACE_EXPAND_RUNNING_REPOSITORIES_REQUESTED, listener);
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
