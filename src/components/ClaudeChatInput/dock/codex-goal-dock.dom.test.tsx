import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { clearCodexThreadGoalStoreForTests, setCodexThreadGoalSnapshot } from "../../../stores/codexThreadGoalStore";
import { CodexGoalDock } from "./codex-goal-dock";

test("已保存的 active 目标在空闲时可以继续，执行时不重复开轮", async () => {
  const win = new Window();
  const globals = {
    window: win, document: win.document, Element: win.Element, Node: win.Node,
    HTMLElement: win.HTMLElement, SVGElement: win.SVGElement,
    getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const resume = mock(async () => {});
  const render = (busy: boolean) => act(async () => {
    root.render(<CodexGoalDock sessionId="tab" threadId="thr" repositoryPath="/repo"
      sessionBusy={busy} onResumeGoal={resume} />);
  });
  const resumeButton = () => Array.from(container.querySelectorAll("button"))
    .find(button => button.textContent?.replace(/\s/g, "") === "继续");
  try {
    setCodexThreadGoalSnapshot("tab", {
      threadId: "thr", objective: "完成登录页", status: "active", tokenBudget: null,
      tokensUsed: 100, timeUsedSeconds: 10, createdAt: 1, updatedAt: 2,
    });
    await render(false);
    expect(container.textContent).toContain("待继续");
    expect(resumeButton()).toBeDefined();
    await act(async () => resumeButton()?.click());
    expect(resume).toHaveBeenCalledWith("完成登录页", "/goal resume");
    await render(true);
    expect(container.textContent).toContain("进行中");
    expect(resumeButton()).toBeUndefined();
    expect(resume).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    clearCodexThreadGoalStoreForTests();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    await win.happyDOM.close();
  }
});
