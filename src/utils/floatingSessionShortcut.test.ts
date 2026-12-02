import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  openFloatingSession,
  resetFloatingSessionStoreForTest,
  setFloatingSessionMinimized,
} from "../stores/floatingSessionStore";
import {
  isCloseWindowShortcut,
  shouldFloatingSessionHandleCloseShortcut,
  shouldYieldCloseShortcutToFloatingSession,
} from "./floatingSessionShortcut";

const dom = new Window({ url: "http://localhost/" });
const saved = new Map<string, PropertyDescriptor | undefined>();
const GLOBAL_KEYS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "KeyboardEvent",
];

beforeAll(() => {
  for (const key of GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value: (dom as unknown as Record<string, unknown>)[key],
      configurable: true,
      writable: true,
    });
  }
});

afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  dom.happyDOM.abort();
});

function dispatchKeyOn(
  target: EventTarget,
  init: KeyboardEventInit,
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

describe("floatingSessionShortcut", () => {
  beforeEach(() => {
    resetFloatingSessionStoreForTest();
    document.body.innerHTML = "";
  });

  test("isCloseWindowShortcut recognizes Cmd+W and Ctrl+W only without extra modifiers", () => {
    expect(isCloseWindowShortcut(new KeyboardEvent("keydown", { key: "w", metaKey: true }))).toBe(true);
    expect(isCloseWindowShortcut(new KeyboardEvent("keydown", { key: "W", ctrlKey: true }))).toBe(true);
    expect(isCloseWindowShortcut(new KeyboardEvent("keydown", { key: "∑", code: "KeyW", metaKey: true }))).toBe(true);
    expect(isCloseWindowShortcut(new KeyboardEvent("keydown", { key: "w", metaKey: true, shiftKey: true }))).toBe(false);
    expect(isCloseWindowShortcut(new KeyboardEvent("keydown", { key: "w", metaKey: true, altKey: true }))).toBe(false);
    expect(isCloseWindowShortcut(new KeyboardEvent("keydown", { key: "w" }))).toBe(false);
    expect(isCloseWindowShortcut(new KeyboardEvent("keydown", { key: "k", metaKey: true }))).toBe(false);
  });

  test("expanded floating window handles Cmd+W inside floating composer or on body", () => {
    const floatingRoot = document.createElement("div");
    floatingRoot.className = "wise-floating-session";
    const input = document.createElement("div");
    input.setAttribute("contenteditable", "true");
    input.tabIndex = 0;
    floatingRoot.appendChild(input);
    document.body.appendChild(floatingRoot);

    input.focus();
    const insideEvent = dispatchKeyOn(input, { key: "w", code: "KeyW", metaKey: true });
    expect(
      shouldFloatingSessionHandleCloseShortcut(insideEvent, {
        open: true,
        minimized: false,
        rootElement: floatingRoot,
      }),
    ).toBe(true);

    input.blur();
    const bodyEvent = dispatchKeyOn(document.body, { key: "w", code: "KeyW", metaKey: true });
    expect(
      shouldFloatingSessionHandleCloseShortcut(bodyEvent, {
        open: true,
        minimized: false,
        rootElement: floatingRoot,
      }),
    ).toBe(true);
  });

  test("expanded floating window yields when focus is inside terminal, file editor, or modal", () => {
    const floatingRoot = document.createElement("div");
    floatingRoot.className = "wise-floating-session";
    const terminal = document.createElement("section");
    terminal.className = "terminal-panel";
    const termInput = document.createElement("textarea");
    terminal.appendChild(termInput);

    const editor = document.createElement("div");
    editor.className = "app-file-editor-panel";
    const editorInput = document.createElement("textarea");
    editor.appendChild(editorInput);

    document.body.append(floatingRoot, terminal, editor);

    termInput.focus();
    const termEvent = dispatchKeyOn(termInput, { key: "w", code: "KeyW", metaKey: true });
    expect(
      shouldFloatingSessionHandleCloseShortcut(termEvent, {
        open: true,
        minimized: false,
        rootElement: floatingRoot,
      }),
    ).toBe(false);

    editorInput.focus();
    const editorEvent = dispatchKeyOn(editorInput, { key: "w", code: "KeyW", metaKey: true });
    expect(
      shouldFloatingSessionHandleCloseShortcut(editorEvent, {
        open: true,
        minimized: false,
        rootElement: floatingRoot,
      }),
    ).toBe(false);

    editorInput.blur();
    const modal = document.createElement("div");
    modal.className = "ant-modal-wrap";
    document.body.appendChild(modal);
    const modalEvent = dispatchKeyOn(document.body, { key: "w", code: "KeyW", metaKey: true });
    expect(
      shouldFloatingSessionHandleCloseShortcut(modalEvent, {
        open: true,
        minimized: false,
        rootElement: floatingRoot,
      }),
    ).toBe(false);
  });

  test("minimized pill only handles Cmd+W when focus/target is inside the pill", () => {
    const pill = document.createElement("div");
    pill.className = "wise-floating-session-pill";
    const closeBtn = document.createElement("button");
    pill.appendChild(closeBtn);
    document.body.appendChild(pill);

    const outsideEvent = dispatchKeyOn(document.body, { key: "w", code: "KeyW", metaKey: true });
    expect(
      shouldFloatingSessionHandleCloseShortcut(outsideEvent, {
        open: true,
        minimized: true,
        rootElement: pill,
      }),
    ).toBe(false);

    closeBtn.focus();
    const insideEvent = dispatchKeyOn(closeBtn, { key: "w", code: "KeyW", metaKey: true });
    expect(
      shouldFloatingSessionHandleCloseShortcut(insideEvent, {
        open: true,
        minimized: true,
        rootElement: pill,
      }),
    ).toBe(true);
  });

  test("center panels yield Cmd+W to an open floating session when appropriate", () => {
    const floatingRoot = document.createElement("div");
    floatingRoot.className = "wise-floating-session";
    const floatingInput = document.createElement("textarea");
    floatingRoot.appendChild(floatingInput);

    const memoPanel = document.createElement("div");
    memoPanel.className = "app-file-editor-panel app-workspace-memo-panel";
    const memoButton = document.createElement("button");
    memoPanel.appendChild(memoButton);

    document.body.append(memoPanel, floatingRoot);

    const bodyEventClosed = dispatchKeyOn(document.body, { key: "w", code: "KeyW", metaKey: true });
    expect(shouldYieldCloseShortcutToFloatingSession(bodyEventClosed)).toBe(false);

    openFloatingSession({ sessionId: "s1", repositoryId: 1 });

    // Focus inside floating window -> memo panel must yield
    floatingInput.focus();
    const floatingEvent = dispatchKeyOn(floatingInput, { key: "w", code: "KeyW", metaKey: true });
    expect(shouldYieldCloseShortcutToFloatingSession(floatingEvent)).toBe(true);

    // Focus on body with expanded floating window on top -> memo panel must yield
    floatingInput.blur();
    const bodyEventOpen = dispatchKeyOn(document.body, { key: "w", code: "KeyW", metaKey: true });
    expect(shouldYieldCloseShortcutToFloatingSession(bodyEventOpen)).toBe(true);

    // Focus explicitly inside memo panel -> memo panel handles its own Cmd+W
    memoButton.focus();
    const memoEvent = dispatchKeyOn(memoButton, { key: "w", code: "KeyW", metaKey: true });
    expect(shouldYieldCloseShortcutToFloatingSession(memoEvent)).toBe(false);

    // Minimized pill with focus on body -> memo panel does not yield
    memoButton.blur();
    setFloatingSessionMinimized(true);
    const bodyEventMinimized = dispatchKeyOn(document.body, { key: "w", code: "KeyW", metaKey: true });
    expect(shouldYieldCloseShortcutToFloatingSession(bodyEventMinimized)).toBe(false);
  });
});
