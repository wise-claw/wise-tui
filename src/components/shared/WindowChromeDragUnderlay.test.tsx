import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { WindowChromeDragUnderlay } from "./WindowChromeDragUnderlay";

const DOM_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "PointerEvent",
  "IS_REACT_ACT_ENVIRONMENT",
  "__TAURI_INTERNALS__",
  "isTauri",
] as const;

let saved: Record<string, unknown> = {};
let domWindow: Window;
let root: Root;
let container: HTMLElement;
let invoked: Array<{ cmd: string; args?: unknown }> = [];

beforeEach(() => {
  invoked = [];
  for (const key of DOM_KEYS) saved[key] = (globalThis as Record<string, unknown>)[key];
  domWindow = new Window({ url: "http://localhost" });
  for (const key of DOM_KEYS) {
    if (key === "IS_REACT_ACT_ENVIRONMENT" || key === "__TAURI_INTERNALS__" || key === "isTauri") continue;
    (globalThis as Record<string, unknown>)[key] = (domWindow as unknown as Record<string, unknown>)[key];
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const tauriInternals = {
    invoke: async (cmd: string, args?: unknown) => {
      invoked.push({ cmd, args });
      return null;
    },
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
  };
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = tauriInternals;
  (window as unknown as Record<string, unknown>).isTauri = true;
  (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = tauriInternals;
  (globalThis as Record<string, unknown>).isTauri = true;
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

test("左键按下优先触发 start_overlay_window_drag，松开后触发 end_overlay_window_drag", async () => {
  await act(async () => {
    root.render(<WindowChromeDragUnderlay className="test-drag-underlay" />);
  });
  const el = container.querySelector<HTMLDivElement>(".test-drag-underlay")!;
  expect(el).toBeTruthy();

  await act(async () => {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1 }));
  });
  expect(invoked.map((item) => item.cmd)).toEqual([
    "start_overlay_window_drag",
    "set_overlay_drag_cursor",
  ]);

  await act(async () => {
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
  });
  expect(invoked.some((item) => item.cmd === "end_overlay_window_drag")).toBe(true);
});

test("双击顶栏拖区不触发拖动而是触发窗口最大化切换", async () => {
  await act(async () => {
    root.render(<WindowChromeDragUnderlay className="test-drag-underlay" />);
  });
  const el = container.querySelector<HTMLDivElement>(".test-drag-underlay")!;

  await act(async () => {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 2 }));
    el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, button: 0, detail: 2 }));
  });

  expect(invoked.some((item) => item.cmd === "start_overlay_window_drag")).toBe(false);
  expect(invoked.some((item) => item.cmd === "plugin:window|toggle_maximize")).toBe(true);
});

test("连续第二次按下后若发生移动（>=4px）会立即转为拖动窗口", async () => {
  await act(async () => {
    root.render(<WindowChromeDragUnderlay className="test-drag-underlay" />);
  });
  const el = container.querySelector<HTMLDivElement>(".test-drag-underlay")!;

  await act(async () => {
    el.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 2, clientX: 100, clientY: 16 }),
    );
    window.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 110, clientY: 16 }),
    );
  });

  expect(invoked.some((item) => item.cmd === "start_overlay_window_drag")).toBe(true);
});

test("单次按下并拖动过程中不会重复派发 start_overlay_window_drag", async () => {
  await act(async () => {
    root.render(<WindowChromeDragUnderlay className="test-drag-underlay" />);
  });
  const el = container.querySelector<HTMLDivElement>(".test-drag-underlay")!;

  await act(async () => {
    el.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 100, clientY: 16 }),
    );
    window.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 120, clientY: 16 }),
    );
    window.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 160, clientY: 20 }),
    );
  });

  expect(invoked.filter((item) => item.cmd === "start_overlay_window_drag")).toHaveLength(1);
});
