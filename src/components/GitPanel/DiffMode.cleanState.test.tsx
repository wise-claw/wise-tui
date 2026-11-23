import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { GitStatusResponse } from "../../types";
import { DiffMode } from "./DiffMode";

const DOM_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "SVGElement",
  "Element",
  "Node",
  "DocumentFragment",
  "Event",
  "MouseEvent",
  "PointerEvent",
  "CustomEvent",
  "getComputedStyle",
  "ResizeObserver",
  "MutationObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "navigator",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let saved: Record<string, unknown> = {};
let domWindow: Window;
let root: Root;
let container: HTMLElement;

function makeStatus(overrides: Partial<GitStatusResponse> = {}): GitStatusResponse {
  return {
    branch: "main",
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    additions: 0,
    deletions: 0,
    ...overrides,
  };
}

const noop = () => {};

beforeEach(() => {
  for (const key of DOM_KEYS) saved[key] = (globalThis as Record<string, unknown>)[key];
  domWindow = new Window({ url: "http://localhost" });
  for (const key of DOM_KEYS) {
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
  await domWindow.happyDOM.abort();
  for (const key of DOM_KEYS) (globalThis as Record<string, unknown>)[key] = saved[key];
  saved = {};
});

test("工作区干净且有待推送提交时隐藏无效提交框，展示待推送操作卡片与提交历史入口", async () => {
  let historyOpened = 0;
  await act(async () =>
    root.render(
      <DiffMode
        repositoryPath="/tmp/wise-tui"
        status={makeStatus({ ahead: 1 })}
        loading={{}}
        errors={{}}
        onStage={noop}
        onUnstage={noop}
        onDiscard={noop}
        onStageAll={noop}
        onUnstageAll={noop}
        onDiscardAll={noop}
        onCommit={noop}
        onCommitAndPush={noop}
        onOpenHistory={() => { historyOpened += 1; }}
      />,
    ),
  );

  expect(container.querySelector(".git-commit-card")).toBeNull();
  const card = container.querySelector(".git-diff-mode__clean-card--ahead");
  expect(card).toBeTruthy();
  expect(card?.textContent).toContain("工作区干净");
  expect(card?.textContent).toContain("待推送 1");
  expect(card?.textContent).toContain("立即推送");

  const historyBtn = container.querySelector<HTMLButtonElement>(".git-diff-mode__clean-history-btn")!;
  expect(historyBtn).toBeTruthy();
  await act(async () => {
    historyBtn.click();
  });
  expect(historyOpened).toBe(1);
});

test("工作区完全干净且无待推送时收紧为单行状态与分支切换器，不重复展示提交历史按钮", async () => {
  await act(async () =>
    root.render(
      <DiffMode
        repositoryPath="/tmp/wise-tui"
        status={makeStatus({ ahead: 0 })}
        loading={{}}
        errors={{}}
        onStage={noop}
        onUnstage={noop}
        onDiscard={noop}
        onStageAll={noop}
        onUnstageAll={noop}
        onDiscardAll={noop}
        onCommit={noop}
        onCommitAndPush={noop}
        onOpenHistory={noop}
      />,
    ),
  );

  expect(container.querySelector(".git-commit-card")).toBeNull();
  expect(container.querySelector(".git-diff-mode__head")).toBeNull();
  expect(container.querySelector(".git-diff-mode__empty")?.textContent).toContain("工作区干净");
  expect(container.querySelector(".git-diff-mode__empty")?.textContent).toContain("main");
  expect(container.querySelector(".git-diff-mode__empty-history-link")).toBeNull();
});

test("存在未提交变更时立即展示完整提交卡片", async () => {
  await act(async () =>
    root.render(
      <DiffMode
        repositoryPath="/tmp/wise-tui"
        status={makeStatus({
          unstaged: [{ path: "src/App.tsx", status: "M", additions: 3, deletions: 1 }],
          additions: 3,
          deletions: 1,
        })}
        loading={{}}
        errors={{}}
        onStage={noop}
        onUnstage={noop}
        onDiscard={noop}
        onStageAll={noop}
        onUnstageAll={noop}
        onDiscardAll={noop}
        onCommit={noop}
        onCommitAndPush={noop}
      />,
    ),
  );

  expect(container.querySelector(".git-commit-card")).toBeTruthy();
  expect(container.querySelector(".git-diff-mode__clean-card")).toBeNull();
});
