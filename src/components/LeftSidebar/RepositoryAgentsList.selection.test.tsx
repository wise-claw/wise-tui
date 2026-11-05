import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { App } from "antd";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { closeRepositoryGroup, getGroupNavigationSnapshot } from "../../stores/collabGroupNavigationStore";
import type { CollabAgentSummary } from "../../types/collaboration";
import { RepositoryAgentsList } from "./RepositoryAgentsList";

const keys = ["window", "document", "HTMLElement", "SVGElement", "Element", "Node", "Event", "MouseEvent", "getComputedStyle", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"] as const;
let saved: Record<string, unknown> = {};
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  for (const key of keys) saved[key] = (globalThis as Record<string, unknown>)[key];
  const win = new Window({ url: "http://localhost" });
  for (const key of keys) {
    if (key === "IS_REACT_ACT_ENVIRONMENT") continue;
    (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  closeRepositoryGroup();
  container.remove();
  for (const key of keys) (globalThis as Record<string, unknown>)[key] = saved[key];
  saved = {};
});

test("clicking a bound agent activates the matching repository and highlights only that row", () => {
  const agent = { id: "agent", name: "前端", scope: "repository", status: "enabled", bindings: [
    { repositoryId: 1, projectId: "p1", status: "active" },
    { repositoryId: 2, projectId: "p2", status: "active" },
  ] } as CollabAgentSummary;
  const activated: number[] = [];
  act(() => root.render(<App>
    <RepositoryAgentsList agents={[agent]} repositoryId={1} onActivate={() => activated.push(1)} />
    <RepositoryAgentsList agents={[agent]} repositoryId={2} onActivate={() => activated.push(2)} />
  </App>));
  const buttons = container.querySelectorAll<HTMLButtonElement>('button[title="打开 前端"]');
  expect(buttons).toHaveLength(2);
  act(() => buttons[1]!.click());
  expect(activated).toEqual([2]);
  expect(getGroupNavigationSnapshot()).toMatchObject({ globalAgentId: "agent", agentRepositoryId: 2, agentProjectContext: "p2" });
  expect(buttons[0]!.classList.contains("repository-group-row--active")).toBe(false);
  expect(buttons[1]!.classList.contains("repository-group-row--active")).toBe(true);
});
