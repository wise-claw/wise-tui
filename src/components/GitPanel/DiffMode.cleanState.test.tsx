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

test("工作区完全干净且无待推送时展示居中图标 Hero 与快捷操作入口", async () => {
  let pulled = 0;
  let historyOpened = 0;
  await act(async () =>
    root.render(
      <DiffMode
        repositoryPath="/tmp/wise-tui"
        status={makeStatus({ ahead: 0, behind: 2 })}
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
        onPull={() => { pulled += 1; }}
        onOpenHistory={() => { historyOpened += 1; }}
        onOpenBranchCompare={noop}
      />,
    ),
  );

  expect(container.querySelector(".git-commit-card")).toBeNull();
  expect(container.querySelector(".git-diff-mode__head")).toBeNull();
  const hero = container.querySelector(".git-diff-mode__empty.git-diff-mode__empty--hero");
  expect(hero).toBeTruthy();
  expect(hero?.querySelector(".git-diff-mode__empty-brand")).toBeTruthy();
  expect(hero?.textContent).toContain("工作区干净");
  expect(hero?.textContent).toContain("main");
  expect(hero?.textContent).toContain("落后 2");

  const quickButtons = Array.from(container.querySelectorAll<HTMLButtonElement>(".git-diff-mode__quick-btn"));
  expect(quickButtons.map((btn) => btn.textContent?.trim())).toEqual(["拉取 2", "历史", "评审"]);
  expect(quickButtons[0]?.className).toContain("git-diff-mode__quick-btn--primary");

  await act(async () => {
    quickButtons[0]?.click();
    quickButtons[1]?.click();
  });
  expect(pulled).toBe(1);
  expect(historyOpened).toBe(1);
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

test("本地分支尚未关联远端且工作区干净时展示统一的同步卡片与提交历史入口", async () => {
  let historyOpened = 0;
  let commitAndPushed = 0;
  await act(async () =>
    root.render(
      <DiffMode
        repositoryPath="/tmp/wise-tui"
        status={makeStatus({ branch: "master", upstream: null, ahead: 0 })}
        loading={{}}
        errors={{}}
        onStage={noop}
        onUnstage={noop}
        onDiscard={noop}
        onStageAll={noop}
        onUnstageAll={noop}
        onDiscardAll={noop}
        onCommit={noop}
        onCommitAndPush={() => { commitAndPushed += 1; }}
        onOpenHistory={() => { historyOpened += 1; }}
      />,
    ),
  );

  expect(container.querySelector(".git-commit-card")).toBeNull();
  const card = container.querySelector(".git-diff-mode__clean-card--publish");
  expect(card).toBeTruthy();
  expect(card?.textContent).toContain("本地分支未同步");
  expect(card?.textContent).toContain("新分支");
  expect(card?.textContent).toContain("master");
  expect(card?.textContent).toContain("同步到远端");

  const publishBtn = container.querySelector<HTMLButtonElement>(".git-diff-mode__clean-push-btn")!;
  expect(publishBtn).toBeTruthy();
  await act(async () => {
    publishBtn.click();
  });
  expect(commitAndPushed).toBe(1);

  const historyBtn = container.querySelector<HTMLButtonElement>(".git-diff-mode__clean-history-btn")!;
  expect(historyBtn).toBeTruthy();
  await act(async () => {
    historyBtn.click();
  });
  expect(historyOpened).toBe(1);
});

test("头部推送进行中时，待推送卡片的立即推送按钮同步禁用并展示推送中", async () => {
  await act(async () =>
    root.render(
      <DiffMode
        repositoryPath="/tmp/wise-tui"
        status={makeStatus({ ahead: 2 })}
        loading={{ push: true }}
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

  const pushBtn = container.querySelector<HTMLButtonElement>(".git-diff-mode__clean-push-btn")!;
  expect(pushBtn).toBeTruthy();
  expect(pushBtn.disabled).toBe(true);
  expect(pushBtn.textContent).toContain("推送中...");
});
