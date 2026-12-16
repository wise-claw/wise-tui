import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ClaudeSession } from "../../types";
import { SessionTitleTrigger } from "./SessionTitleTrigger";

const DOM_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "SVGElement",
  "ShadowRoot",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "PointerEvent",
  "getComputedStyle",
  "matchMedia",
  "IS_REACT_ACT_ENVIRONMENT",
  "__TAURI_INTERNALS__",
  "isTauri",
] as const;

let saved: Record<string, unknown> = {};
let domWindow: Window;
let root: Root;
let container: HTMLElement;
let invoked: Array<{ cmd: string; args?: unknown }> = [];

const SAMPLE_SESSION = {
  id: "session-1",
  repositoryPath: "/tmp/repo",
  repositoryName: "repo",
  diskPreview: "测试会话标题",
  createdAt: 1,
  updatedAt: 1,
} as unknown as ClaudeSession;

beforeEach(() => {
  invoked = [];
  for (const key of DOM_KEYS) saved[key] = (globalThis as Record<string, unknown>)[key];
  domWindow = new Window({ url: "http://localhost" });
  for (const key of DOM_KEYS) {
    if (
      key === "IS_REACT_ACT_ENVIRONMENT" ||
      key === "__TAURI_INTERNALS__" ||
      key === "isTauri" ||
      key === "matchMedia"
    ) {
      continue;
    }
    (globalThis as Record<string, unknown>)[key] = (domWindow as unknown as Record<string, unknown>)[key];
  }
  const matchMedia = () => ({
    matches: false,
    media: "",
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
  (window as unknown as Record<string, unknown>).matchMedia = matchMedia;
  (globalThis as unknown as Record<string, unknown>).matchMedia = matchMedia;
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
  (globalThis as unknown as Record<string, unknown>).isTauri = true;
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

test("按住会话标题拖动达到阈值后触发窗口拖动且不弹出重命名弹窗", async () => {
  await act(async () => {
    root.render(<SessionTitleTrigger session={SAMPLE_SESSION} />);
  });
  const btn = container.querySelector<HTMLButtonElement>(".app-topbar-session-title")!;
  expect(btn).toBeTruthy();
  expect(btn.textContent).toContain("测试会话标题");
  // 挂载会加载标题偏好，下面只检查拖动手势发出的 IPC。
  invoked = [];

  await act(async () => {
    btn.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 100, clientY: 20 }),
    );
    window.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, button: 0, clientX: 112, clientY: 20 }),
    );
    window.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 112, clientY: 20 }),
    );
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, clientX: 112, clientY: 20 }));
  });

  expect(invoked.map((item) => item.cmd)).toEqual([
    "start_overlay_window_drag",
    "set_overlay_drag_cursor",
    "end_overlay_window_drag",
    "set_overlay_drag_cursor",
  ]);
  expect(document.querySelector(".ant-modal")).toBeNull();
});

test("静止点击会话标题仍正常弹出重命名弹窗且不触发窗口拖动", async () => {
  await act(async () => {
    root.render(<SessionTitleTrigger session={SAMPLE_SESSION} />);
  });
  const btn = container.querySelector<HTMLButtonElement>(".app-topbar-session-title")!;

  await act(async () => {
    btn.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 100, clientY: 20 }),
    );
    window.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 101, clientY: 20 }),
    );
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, clientX: 101, clientY: 20 }));
  });

  expect(invoked.some((item) => item.cmd === "start_overlay_window_drag")).toBe(false);
  expect(document.querySelector(".ant-modal")).toBeTruthy();
});
