import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { animatePaneGridEntrance } from "./multiPaneEnterAnimation";

function setup(paneCount: number, reducedMotion = false) {
  const window = new Window();
  const saved = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window, document: window.document });
  window.matchMedia = () => ({ matches: reducedMotion }) as MediaQueryList;
  const container = document.createElement("div");
  container.animate = (() => ({})) as unknown as typeof container.animate;
  const calls: Array<{ delay: number; duration: number; fill: string; cancelled: boolean }> = [];
  for (let i = 0; i < paneCount; i += 1) {
    const pane = document.createElement("div");
    pane.className = "app-claude-sessions__pane";
    pane.animate = ((_frames: unknown, options: { delay: number; duration: number; fill: string }) => {
      const call = { delay: options.delay, duration: options.duration, fill: options.fill, cancelled: false };
      calls.push(call);
      return { cancel: () => { call.cancelled = true; } };
    }) as unknown as typeof pane.animate;
    container.append(pane);
  }
  const resizer = document.createElement("div");
  resizer.className = "app-claude-sessions__two-pane-resizer";
  container.append(resizer);
  document.body.append(container);
  return {
    container,
    calls,
    cleanup: () => {
      window.happyDOM.abort();
      Object.assign(globalThis, saved);
    },
  };
}

test("窗格按索引级联淡入，分隔条不参与动画", () => {
  const { container, calls, cleanup } = setup(4);
  try {
    const cancel = animatePaneGridEntrance(container);
    expect(calls.map((c) => c.delay)).toEqual([0, 55, 110, 165]);
    expect(calls.every((c) => c.duration === 260 && c.fill === "backwards")).toBe(true);
    expect(cancel).toBeFunction();
    cancel?.();
    expect(calls.every((c) => c.cancelled)).toBe(true);
  } finally {
    cleanup();
  }
});

test("级联延迟封顶，8 屏不会拖出长尾", () => {
  const { container, calls, cleanup } = setup(8);
  try {
    animatePaneGridEntrance(container);
    expect(calls.map((c) => c.delay)).toEqual([0, 55, 110, 165, 220, 275, 330, 330]);
  } finally {
    cleanup();
  }
});

test("减弱动效时不做动画", () => {
  const { container, calls, cleanup } = setup(2, true);
  try {
    expect(animatePaneGridEntrance(container)).toBeUndefined();
    expect(calls).toHaveLength(0);
  } finally {
    cleanup();
  }
});