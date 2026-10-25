import { describe, expect, test } from "bun:test";
import { areLeftSidebarPropsEqual } from "./leftSidebarPropsEqual";
import type { LeftSidebarProps } from "./types";

function baseProps(overrides: Partial<LeftSidebarProps> = {}): LeftSidebarProps {
  return {
    dark: false,
    collapsed: false,
    projects: [],
    activeProjectId: null,
    repositories: [],
    activeRepositoryId: null,
    onOpenAuthor: () => undefined,
    onProjectSelect: () => undefined,
    onCreateProject: () => undefined,
    onUpdateProject: () => undefined,
    onDeleteProject: () => undefined,
    pinnedProjectIds: [],
    onTogglePinProject: () => undefined,
    onDetachRepositoryFromProject: () => undefined,
    sessions: [],
    sessionsStructureKey: "n:0",
    sessionsLiveRef: { current: [] },
    repositoryMainSessionBindings: {},
    activeSessionId: null,
    onSelectSession: () => undefined,
    ...overrides,
  };
}

describe("areLeftSidebarPropsEqual", () => {
  test("updates the tools entry when the focused execution environment changes", () => {
    const shared = baseProps({ executionToolsEngine: "claude", executionToolsRepositoryPath: "/repo/a" });
    expect(areLeftSidebarPropsEqual(shared, { ...shared, executionToolsEngine: "codex-rpc" })).toBe(false);
    expect(areLeftSidebarPropsEqual(shared, { ...shared, executionToolsSessionId: "another-session" })).toBe(false);
    expect(areLeftSidebarPropsEqual(shared, { ...shared, executionToolsRepositoryPath: "/repo/b" })).toBe(false);
  });

  test("ignores sessions reference when structure key matches", () => {
    const shared = baseProps();
    const prev = { ...shared, sessions: [{ id: "a" } as LeftSidebarProps["sessions"][number]] };
    const next = { ...shared, sessions: [{ id: "b" } as LeftSidebarProps["sessions"][number]] };
    expect(areLeftSidebarPropsEqual(prev, next)).toBe(true);
  });

  test("detects structure key changes", () => {
    const prev = baseProps({ sessionsStructureKey: "n:0" });
    const next = baseProps({ sessionsStructureKey: "n:1" });
    expect(areLeftSidebarPropsEqual(prev, next)).toBe(false);
  });

  test("busts when active session changes and workspace list is visible", () => {
    const shared = baseProps({
      activeRepositoryId: 7,
      activeWorkspaceFocus: "repository",
      showLeftSidebarMonitorPanel: false,
      showLeftSidebarWorkspaceList: true,
    });
    const prev = { ...shared, activeSessionId: "session-a" };
    const next = { ...shared, activeSessionId: "session-b" };
    expect(areLeftSidebarPropsEqual(prev, next)).toBe(false);
  });

  test("ignores active session changes when workspace list and monitor are hidden", () => {
    const shared = baseProps({
      activeRepositoryId: 7,
      activeWorkspaceFocus: "repository",
      showLeftSidebarMonitorPanel: false,
      showLeftSidebarWorkspaceList: false,
    });
    const prev = { ...shared, activeSessionId: "session-a" };
    const next = { ...shared, activeSessionId: "session-b" };
    expect(areLeftSidebarPropsEqual(prev, next)).toBe(true);
  });

  test("re-renders when standalone directory discovers child Git repositories", () => {
    const shared = baseProps({
      activeRepositoryId: 7,
      repositories: [{ id: 7, path: "/work/parent", name: "parent" } as LeftSidebarProps["repositories"][number]],
    });
    const prev = { ...shared, repositoryChildrenByParentPath: {} };
    const next = { ...shared, repositoryChildrenByParentPath: { "/work/parent": [8, 9] } };
    expect(areLeftSidebarPropsEqual(prev, next)).toBe(false);
  });
});
