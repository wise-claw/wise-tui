import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, Children, cloneElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as realAntd from "antd/lib/index.js";
import { publishClaudeSessions } from "../../stores/claudeSessionsLiveStore";
import type { ClaudeSession } from "../../types";

// 相邻 lifecycle/pinned 测试会 mock.module("antd") 且跨文件泄漏；这里自带忠实的 Dropdown
// 替身（保留其余真实导出），让本测试在整目录批量运行时也确定通过，且不破坏依赖 App 的相邻测试。
mock.module("antd", () => ({
  ...realAntd,
  Dropdown: ({ children, open, onOpenChange, popupRender }: { children: ReactElement; open?: boolean; onOpenChange?: (open: boolean, info: { source: string }) => void; popupRender?: (node: ReactNode) => ReactNode }) => {
    const child = Children.only(children) as ReactElement<{ onClick?: (event: unknown) => void }>;
    return <>
      {cloneElement(child, { onClick: (event: unknown) => { child.props.onClick?.(event); onOpenChange?.(!open, { source: "trigger" }); } })}
      {open ? popupRender?.(null) : null}
    </>;
  },
}));
const { WorkspaceSessionSummary } = await import("./WorkspaceSessionSwitcher");

const keys = ["window", "document", "HTMLElement", "SVGElement", "SVGSVGElement", "Element", "Node", "DocumentFragment", "ShadowRoot", "Event", "MouseEvent", "PointerEvent", "CustomEvent", "getComputedStyle", "ResizeObserver", "MutationObserver", "IntersectionObserver", "requestAnimationFrame", "cancelAnimationFrame", "navigator", "IS_REACT_ACT_ENVIRONMENT"] as const;
let saved: Record<string, unknown> = {};
let domWindow: Window;
let root: Root;
let container: HTMLElement;

const session = (id: string, status: ClaudeSession["status"], extra: Partial<ClaudeSession> = {}): ClaudeSession => ({
  id, status, claudeSessionId: `claude-${id}`, repositoryName: "wise", repositoryPath: "/wise", model: "", messages: [], createdAt: 0, pendingPrompt: "", ...extra,
});

beforeEach(() => {
  for (const key of keys) saved[key] = (globalThis as Record<string, unknown>)[key];
  domWindow = new Window({ url: "http://localhost" });
  for (const key of keys) {
    if (key === "IS_REACT_ACT_ENVIRONMENT") continue;
    (globalThis as Record<string, unknown>)[key] = (domWindow as unknown as Record<string, unknown>)[key];
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.querySelectorAll(".app-left-sidebar").forEach(node => node.remove());
  await domWindow.happyDOM.abort();
  for (const key of keys) (globalThis as Record<string, unknown>)[key] = saved[key];
  saved = {};
});

function mockLeftSidebar(width: number) {
  const sidebar = document.createElement("div");
  sidebar.className = "app-left-sidebar";
  sidebar.getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: 600, width, height: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  document.body.append(sidebar);
}

function seedSessions() {
  const running = session("run", "running", { messages: [{ id: 1, role: "user", content: "构建登录页", parts: [], timestamp: 1 }] });
  publishClaudeSessions([running, session("done", "running")]);
  publishClaudeSessions([running, session("done", "completed", { messages: [{ id: 2, role: "user", content: "修复样式", parts: [], timestamp: 2 }] })]);
}

test("opens a dropdown matched to the left sidebar width and jumps to a session", async () => {
  mockLeftSidebar(300);
  seedSessions();
  const selected: string[] = [];
  await act(async () => root.render(
    <WorkspaceSessionSummary sessions={[]} activeSessionId={null} onSelectSession={id => selected.push(id)} />,
  ));
  const trigger = container.querySelector<HTMLButtonElement>(".workspace-session-summary__trigger")!;
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  await act(async () => trigger.click());
  const panel = document.querySelector<HTMLElement>(".workspace-session-summary-panel")!;
  expect(panel).toBeTruthy();
  expect(panel.style.width).toBe("300px");
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(panel.textContent).toContain("运行中 1");
  expect(panel.textContent).toContain("构建登录页");
  await act(async () => panel.querySelector<HTMLButtonElement>(".workspace-session-switcher-row")!.click());
  expect(selected).toEqual(["run"]);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

test("switches to completed group and expands the activity panel in the sidebar", async () => {
  mockLeftSidebar(260);
  seedSessions();
  const opened: string[] = [];
  await act(async () => root.render(
    <WorkspaceSessionSummary sessions={[]} activeSessionId={null} onOpenGroup={group => opened.push(group)} />,
  ));
  const trigger = container.querySelector<HTMLButtonElement>(".workspace-session-summary__trigger")!;
  await act(async () => trigger.click());
  const panel = document.querySelector<HTMLElement>(".workspace-session-summary-panel")!;
  expect(panel.style.width).toBe("260px");
  const completedTab = [...panel.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent?.includes("已完成"))!;
  await act(async () => completedTab.click());
  expect(panel.textContent).toContain("修复样式");
  await act(async () => panel.querySelector<HTMLButtonElement>(".workspace-session-summary-panel__open")!.click());
  expect(opened).toEqual(["completed"]);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});
