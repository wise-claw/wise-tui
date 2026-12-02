import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ClaudeSession, Repository } from "../../types";
import {
  getFloatingSessionOpen,
  openFloatingSession,
  resetFloatingSessionStoreForTest,
  setFloatingSessionMinimized,
} from "../../stores/floatingSessionStore";
import { FloatingSessionWindow, type FloatingSessionWindowProps } from "./FloatingSessionWindow";

const dom = new Window({ url: "http://localhost/" });
const saved = new Map<string, PropertyDescriptor | undefined>();
const GLOBAL_KEYS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "SVGElement",
  "Element",
  "Node",
  "ShadowRoot",
  "KeyboardEvent",
  "MessageEvent",
  "MouseEvent",
  "PointerEvent",
  "getComputedStyle",
  "ResizeObserver",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
];

beforeAll(() => {
  for (const key of GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value =
      key === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : (dom as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
});

afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  dom.happyDOM.abort();
});

const mockRepo: Repository = {
  id: 1,
  name: "wise-tui",
  path: "/repo/wise-tui",
  branch: "main",
  hasChanges: false,
  ahead: 0,
  behind: 0,
};

const mockSession: ClaudeSession = {
  id: "float-sess-1",
  claudeSessionId: null,
  repositoryPath: "/repo/wise-tui",
  repositoryName: "wise-tui",
  model: "",
  status: "idle",
  messages: [],
  createdAt: 1700000000000,
  pendingPrompt: "",
  threadName: "独立浮窗测试",
};

function makeProps(overrides: Partial<FloatingSessionWindowProps> = {}): FloatingSessionWindowProps {
  return {
    sessions: [],
    repositories: [],
    projects: [],
    activeRepository: undefined,
    onCreateFloatingSession: async () => null,
    onExecuteSession: () => true,
    onCancelSession: () => undefined,
    onUpdateSessionModel: () => undefined,
    onUpdateSessionConnectionKind: () => undefined,
    onRespondToQuestion: () => undefined,
    onDismissQuestion: () => undefined,
    onRespondToPermission: () => undefined,
    onToggleTodo: () => undefined,
    onClearFollowups: () => undefined,
    onClearRevertItems: () => undefined,
    onSendFollowup: () => undefined,
    onRestoreRevert: () => undefined,
    ...overrides,
  };
}

function mountFloatingWindow(overrides: Partial<FloatingSessionWindowProps> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root!: Root;
  act(() => {
    root = createRoot(container);
  });
  act(() => {
    root.render(<FloatingSessionWindow {...makeProps(overrides)} />);
  });
  return {
    container,
    unmount() {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("FloatingSessionWindow Cmd+W shortcut", () => {
  beforeEach(() => {
    resetFloatingSessionStoreForTest();
    document.body.innerHTML = "";
  });

  test("Cmd+W closes expanded floating window when focus is inside it", () => {
    openFloatingSession({ sessionId: mockSession.id, repositoryId: mockRepo.id });
    const mounted = mountFloatingWindow();

    const dialog = mounted.container.querySelector(".wise-floating-session") as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(getFloatingSessionOpen()).toBe(true);

    dialog.focus();
    const event = new KeyboardEvent("keydown", {
      key: "w",
      code: "KeyW",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(getFloatingSessionOpen()).toBe(false);
    mounted.unmount();
  });

  test("Ctrl+W closes expanded floating window when focus is on body", () => {
    openFloatingSession({ sessionId: mockSession.id, repositoryId: mockRepo.id });
    const mounted = mountFloatingWindow();

    const event = new KeyboardEvent("keydown", {
      key: "w",
      code: "KeyW",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.body.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(getFloatingSessionOpen()).toBe(false);
    mounted.unmount();
  });

  test("Cmd+W does not close floating window when focus is inside terminal panel", () => {
    openFloatingSession({ sessionId: mockSession.id, repositoryId: mockRepo.id });
    const mounted = mountFloatingWindow();

    const terminal = document.createElement("section");
    terminal.className = "terminal-panel";
    const termInput = document.createElement("textarea");
    terminal.appendChild(termInput);
    document.body.appendChild(terminal);
    termInput.focus();

    const event = new KeyboardEvent("keydown", {
      key: "w",
      code: "KeyW",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      termInput.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(getFloatingSessionOpen()).toBe(true);
    mounted.unmount();
  });

  test("Cmd+W does not close minimized floating pill when focus is outside", () => {
    openFloatingSession({ sessionId: mockSession.id, repositoryId: mockRepo.id });
    setFloatingSessionMinimized(true);
    const mounted = mountFloatingWindow({ sessions: [mockSession], repositories: [mockRepo], activeRepository: mockRepo });

    const event = new KeyboardEvent("keydown", {
      key: "w",
      code: "KeyW",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.body.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(getFloatingSessionOpen()).toBe(true);
    mounted.unmount();
  });

  test("pointerdown on floating header moves focus from file editor to floating window so Cmd+W closes it", () => {
    openFloatingSession({ sessionId: null, repositoryId: null });
    const mounted = mountFloatingWindow();

    const editor = document.createElement("div");
    editor.className = "app-file-editor-panel";
    const editorInput = document.createElement("textarea");
    editor.appendChild(editorInput);
    document.body.appendChild(editor);
    editorInput.focus();

    const header = mounted.container.querySelector(".wise-floating-session__header") as HTMLElement;
    const dialog = mounted.container.querySelector(".wise-floating-session") as HTMLElement;
    expect(header).toBeTruthy();
    expect(dialog).toBeTruthy();

    act(() => {
      header.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, pointerId: 1, bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(dialog);

    const event = new KeyboardEvent("keydown", {
      key: "w",
      code: "KeyW",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(getFloatingSessionOpen()).toBe(false);
    mounted.unmount();
  });
});
