import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { ClaudeSession } from "../../types";

const rendered: string[] = [];
const prefetch = mock((_path: string, _id?: string) => {});
mock.module("../../services/repositorySessionPrefetch", () => ({ prefetchRepositorySession: prefetch }));
mock.module("../ProgressMonitorPanel/historySessionDrawerChrome", () => ({ getSessionPreview: (session: ClaudeSession) => session.id }));
mock.module("./WorkspaceSessionRowStatus", () => ({ WorkspaceSessionRowStatusSlot: () => null }));
mock.module("./CodexResidentSessionStatus", () => ({
  CodexResidentSessionStatus: ({ session }: { session: ClaudeSession }) => {
    rendered.push(session.id);
    return null;
  },
}));
mock.module("../../hooks/useWorkspaceSidebarRowPreviewLimit", () => ({ useWorkspaceSidebarRowPreviewLimit: () => 100 }));
mock.module("../../stores/sidebarSessionPreferencesStore", () => ({
  useSidebarSessionPreferences: () => ({}),
  resolveSidebarSessionTitle: (_preference: unknown, title: string) => title,
  sidebarSessionPreferenceKey: (_path: string, session: ClaudeSession) => session.id,
  updateSidebarSessionPreference: async () => {},
  getPinnedSidebarSessionIds: () => new Set<string>(),
}));
mock.module("antd", () => ({
  Dropdown: ({ children }: { children: ReactNode }) => children,
  Input: () => null, Modal: () => null, message: {},
}));
const { RepositoryWorkspaceSessionTree } = await import("./RepositoryWorkspaceSessionTree");

test("30 history rows reuse unchanged controls across selection and receive current callbacks", async () => {
  const window = new Window();
  const saved = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element };
  Object.assign(globalThis, { window, document: window.document, Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const sessions = Array.from({ length: 30 }, (_, i) => ({
    id: `history-${i}`, repositoryPath: "/test", repositoryName: "test", status: "idle",
    createdAt: i + 1, messages: [], model: "", prompt: "",
  })) as ClaudeSession[];
  let selected = "";
  const select = (id: string) => { selected = id; };
  const render = (active: string, onSelect = select) => root.render(<RepositoryWorkspaceSessionTree
    repositoryPath="/test" repositoryName="test" sessions={sessions} activeSessionId={active} onSelectSession={onSelect} />);
  try {
    await act(async () => render("history-0"));
    expect(rendered).toHaveLength(30);
    rendered.length = 0;
    await act(async () => render("history-1"));
    expect(rendered.sort()).toEqual(["history-0", "history-1"]);
    expect(container.querySelectorAll(".app-workspace-session-tree__row--active")).toHaveLength(1);
    const replacement = mock((id: string) => { selected = `updated:${id}`; });
    rendered.length = 0;
    await act(async () => render("history-1", replacement));
    expect(rendered).toHaveLength(0);
    await act(async () => (container.querySelector(".app-workspace-session-tree__row--active") as HTMLButtonElement).click());
    expect(selected).toBe("updated:history-1");
    const row = container.querySelector(".app-workspace-session-tree__row:not(.app-workspace-session-tree__row--active)")!;
    await act(async () => {
      row.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      row.dispatchEvent(new window.MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    expect(replacement).toHaveBeenCalledTimes(2); // 一次键盘激活，一次鼠标点击
    expect(selected).toBe("updated:history-29");
    const hover = () => row.dispatchEvent(new window.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    hover();
    row.dispatchEvent(new window.PointerEvent("pointerout", { bubbles: true }));
    await new Promise((done) => setTimeout(done, 100));
    expect(prefetch).not.toHaveBeenCalled();
    hover();
    await new Promise((done) => setTimeout(done, 100));
    expect(prefetch.mock.calls).toEqual([["/test", "history-29"]]);
    expect(replacement).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    window.happyDOM.abort();
    Object.assign(globalThis, saved);
  }
});
