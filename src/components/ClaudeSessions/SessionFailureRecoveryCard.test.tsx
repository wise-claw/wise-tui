import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  WISE_UI_EVENT_APPLY_COMPOSER_COMMON_PHRASE,
  type ApplyComposerCommonPhraseDetail,
} from "../../constants/composerCommonPhraseEvents";
import type { ClaudeSession } from "../../types";
import {
  SessionFailureRecoveryCard,
  resolveSessionFailureSummary,
} from "./SessionFailureRecoveryCard";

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

function makeSession(overrides: Partial<ClaudeSession> = {}): ClaudeSession {
  return {
    id: "session-err-1",
    claudeSessionId: null,
    repositoryPath: "/Users/sjl/Documents/github/wise-tui",
    repositoryName: "wise-tui",
    model: "",
    status: "error",
    messages: [
      {
        id: 1,
        role: "user",
        content: "请快速梳理 wise-tui 的目录结构与核心模块入口",
        timestamp: 1000,
      },
    ],
    createdAt: 1000,
    pendingPrompt: "",
    turnTiming: { startedAt: 1000, completedAt: 3000 },
    ...overrides,
  };
}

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
  await act(async () => {
    root.unmount();
  });
  container.remove();
  await domWindow.happyDOM.close();
  for (const key of DOM_KEYS) (globalThis as Record<string, unknown>)[key] = saved[key];
});

test("非错误态会话不渲染失败恢复卡", async () => {
  await act(async () => {
    root.render(
      <SessionFailureRecoveryCard
        session={makeSession({ status: "idle" })}
        sessionExecutionEngine="codex"
      />,
    );
  });
  expect(container.querySelector("[data-testid='session-failure-recovery-card']")).toBeNull();
});

test("无回复报错会话展示兜底诊断说明，并支持一键重试、编辑重发与切换模型", async () => {
  const replayed: string[] = [];
  const applied: ApplyComposerCommonPhraseDetail[] = [];
  let switchedModel = 0;
  let createdNew = 0;

  const onApply = (event: Event) => {
    applied.push((event as CustomEvent<ApplyComposerCommonPhraseDetail>).detail);
  };
  window.addEventListener(WISE_UI_EVENT_APPLY_COMPOSER_COMMON_PHRASE, onApply);

  try {
    await act(async () => {
      root.render(
        <SessionFailureRecoveryCard
          session={makeSession()}
          sessionExecutionEngine="codex"
          onReplayUserMessage={(prompt) => replayed.push(prompt)}
          onSwitchModel={() => {
            switchedModel += 1;
          }}
          onCreateNewSession={() => {
            createdNew += 1;
          }}
        />,
      );
    });

    const card = container.querySelector("[data-testid='session-failure-recovery-card']");
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("本轮执行失败");
    expect(card?.textContent).toContain("未返回有效回复");
    expect(card?.textContent).toContain("耗时 2秒");

    const buttons = Array.from(card!.querySelectorAll("button"));
    const retryBtn = buttons.find((btn) => btn.textContent?.includes("重试上一条"))!;
    const editBtn = buttons.find((btn) => btn.textContent?.includes("编辑并重发"))!;
    const switchBtn = buttons.find((btn) => btn.textContent?.includes("切换模型"))!;
    const newBtn = buttons.find((btn) => btn.textContent?.includes("新建会话"))!;

    await act(async () => {
      retryBtn.click();
      editBtn.click();
      switchBtn.click();
      newBtn.click();
    });

    expect(replayed).toEqual(["请快速梳理 wise-tui 的目录结构与核心模块入口"]);
    expect(applied).toEqual([
      {
        sessionId: "session-err-1",
        phrase: {
          id: "failure-recovery-edit-resend",
          title: "编辑并重发",
          text: "请快速梳理 wise-tui 的目录结构与核心模块入口",
          action: "insert",
        },
      },
    ]);
    expect(switchedModel).toBe(1);
    expect(createdNew).toBe(1);
  } finally {
    window.removeEventListener(WISE_UI_EVENT_APPLY_COMPOSER_COMMON_PHRASE, onApply);
  }
});

test("长报错文案自动摘要并支持展开完整详情", async () => {
  const longError =
    "API Error: 401 unauthorized - token expired while calling upstream gateway.\n" +
    "x".repeat(220);
  const session = makeSession({
    messages: [
      { id: 1, role: "user", content: "分析目录结构", timestamp: 1000 },
      { id: 2, role: "system", content: longError, timestamp: 2000 },
    ],
  });

  const summary = resolveSessionFailureSummary(session);
  expect(summary.hasExplicitError).toBe(true);
  expect(summary.detailText).toBe(longError);

  await act(async () => {
    root.render(
      <SessionFailureRecoveryCard
        session={session}
        sessionExecutionEngine="claude"
      />,
    );
  });

  expect(container.querySelector(".app-session-failure-card__detail")).toBeNull();
  const toggleBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("展开详情"),
  )!;
  await act(async () => {
    toggleBtn.click();
  });

  const detail = container.querySelector(".app-session-failure-card__detail");
  expect(detail?.textContent).toBe(longError);
  expect(toggleBtn.textContent).toContain("收起详情");
});
