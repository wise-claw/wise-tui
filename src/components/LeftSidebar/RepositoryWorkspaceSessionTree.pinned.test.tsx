import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { ClaudeSession } from "../../types";

mock.module("../ProgressMonitorPanel/historySessionDrawerChrome", () => ({ getSessionPreview: (session: ClaudeSession) => session.id }));
mock.module("./WorkspaceSessionRowStatus", () => ({ WorkspaceSessionRowStatusSlot: () => null }));
mock.module("./CodexResidentSessionStatus", () => ({ CodexResidentSessionStatus: () => null }));
mock.module("../../hooks/useWorkspaceSidebarRowPreviewLimit", () => ({ useWorkspaceSidebarRowPreviewLimit: () => 3 }));
let preferences: Record<string, { pinned?: boolean }> = {};
mock.module("../../stores/sidebarSessionPreferencesStore", () => ({
  useSidebarSessionPreferences: () => preferences,
  resolveSidebarSessionTitle: (_preference: unknown, title: string) => title,
  sidebarSessionPreferenceKey: (_path: string, session: ClaudeSession) => session.id,
  updateSidebarSessionPreference: async () => {},
  getPinnedSidebarSessionIds: () => new Set(Object.entries(preferences).filter(([, v]) => v.pinned).map(([k]) => k)),
}));
mock.module("antd", () => ({
  Dropdown: ({ children }: { children: ReactNode }) => children,
  Input: () => null, Modal: () => null, message: {},
}));
const { RepositoryWorkspaceSessionTree } = await import("./RepositoryWorkspaceSessionTree");

const sessions = Array.from({ length: 6 }, (_, i) => ({
  id: `s${i}`, repositoryPath: "/test", repositoryName: "test", status: "idle",
  createdAt: 100 - i, messages: [], model: "", prompt: "",
})) as ClaudeSession[];

function rowTitles(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll(".app-workspace-session-tree__title")).map((el) => el.textContent ?? "");
}

test("置顶会话不占默认展示行数：置顶行之外仍展示满限额，更多只统计未置顶", async () => {
  const window = new Window();
  const saved = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element };
  Object.assign(globalThis, { window, document: window.document, Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (activeSessionId: string | null = null) => root.render(<RepositoryWorkspaceSessionTree
    repositoryPath="/test" repositoryName="test" sessions={sessions} activeSessionId={activeSessionId} />);
  try {
    preferences = { s5: { pinned: true } };
    await act(async () => render());
    // 最旧的 s5 被置顶：应置顶显示，且 s0/s1/s2 三条未置顶仍占满默认限额。
    expect(rowTitles(container)).toEqual(["s5", "s0", "s1", "s2"]);
    expect(container.querySelectorAll(".app-workspace-session-tree__pin")).toHaveLength(1);
    expect(container.querySelector(".app-workspace-session-tree__more")).not.toBeNull();

    await act(async () => (container.querySelector(".app-workspace-session-tree__more") as HTMLButtonElement).click());
    // 追加 3 行只作用于未置顶：5 条未置顶全部展示后「更多」消失。
    expect(rowTitles(container)).toEqual(["s5", "s0", "s1", "s2", "s3", "s4"]);
    expect(container.querySelector(".app-workspace-session-tree__more")).toBeNull();

    preferences = {};
    await act(async () => render("s0"));
    // 取消置顶不回收已展开的行数：6 条未置顶全部可见，「更多」保持消失。
    expect(rowTitles(container)).toEqual(["s0", "s1", "s2", "s3", "s4", "s5"]);
    expect(container.querySelector(".app-workspace-session-tree__more")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    window.happyDOM.abort();
    Object.assign(globalThis, saved);
  }
});

test("全部置顶时不再出现更多入口", async () => {
  const window = new Window();
  const saved = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element };
  Object.assign(globalThis, { window, document: window.document, Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    preferences = Object.fromEntries(sessions.map((session) => [session.id, { pinned: true }]));
    await act(async () => root.render(<RepositoryWorkspaceSessionTree
      repositoryPath="/test" repositoryName="test" sessions={sessions} activeSessionId={null} />));
    expect(rowTitles(container)).toHaveLength(6);
    expect(container.querySelector(".app-workspace-session-tree__more")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    window.happyDOM.abort();
    Object.assign(globalThis, saved);
  }
});