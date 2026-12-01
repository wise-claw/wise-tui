import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { RepositoryFileEditorPanel } from "./RepositoryFileEditorPanel";
import type { FileEditorTab } from "../hooks/useRepositoryFileEditor";
import { markPaneActive, resetActivePaneIndex } from "../stores/activePaneIndexStore";
import {
  beginKeyShortcutCapture,
  resetKeyShortcutCaptureLockForTests,
} from "../utils/keyShortcutCaptureLock";

const dom = new Window({ url: "http://localhost/" });
const saved = new Map<string, PropertyDescriptor | undefined>();
const GLOBAL_KEYS = [
  "window", "document", "navigator", "HTMLElement", "SVGElement", "Element", "Node", "ShadowRoot",
  "KeyboardEvent", "MessageEvent", "MouseEvent", "getComputedStyle", "ResizeObserver",
  "matchMedia", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
];
beforeAll(() => {
  for (const key of GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value = key === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
});
afterEach(() => {
  resetActivePaneIndex();
  resetKeyShortcutCaptureLockForTests();
});
afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  dom.happyDOM.abort();
});

function makeTab(relativePath = "README.md"): FileEditorTab {
  const content = "# wise-workflow\n\nwise workflow";
  return { relativePath, rootPath: "/repo", content, originalContent: content, loading: false };
}

function renderPanel(options: { withChatMain?: boolean; parked?: boolean; paneIndex?: number } = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const parkedClass = options.parked ? " app-workspace-layer--parked" : "";
  // 模拟真实结构：左侧边栏 + 顶栏在 `.app-claude-chat-main` 之外，会话消息/输入栏与文件面板在其内部。
  const wrapper = options.withChatMain
    ? `<div class="ant-app">
         <div class="app-main-layout">
           <aside class="app-left-sidebar"><button class="sidebar-btn" type="button">文件树</button></aside>
           <div class="app-main-chat-with-right-pane${parkedClass}">
             <div class="app-claude-topbar">顶栏</div>
             <div class="app-claude-chat-main">
               <div class="app-claude-chat-workbench has-aux-rail">
                 <div class="app-claude-chat-messages-pane">消息区</div>
                 <aside class="app-claude-chat-aux-rail"><div class="mount"></div></aside>
               </div>
               <div class="app-claude-chat-bottom"><div class="ProseMirror" contenteditable="true" tabindex="0">草稿</div></div>
             </div>
           </div>
         </div>
       </div>`
    : `<div class="mount"></div>`;
  container.innerHTML = wrapper;
  const mount = container.querySelector(".mount") as HTMLElement;
  let root!: Root;
  act(() => { root = createRoot(mount); });
  act(() => {
    root.render(
      <RepositoryFileEditorPanel
        paneIndex={options.paneIndex ?? 0}
        activePath="README.md"
        activeSessionId={null}
        dark={false}
        dirty={false}
        repositoryPath="/repo"
        saving={false}
        tabs={[makeTab()]}
        onActivePathChange={() => {}}
        onClosePanel={() => {}}
        onCloseTab={() => {}}
        onReloadTab={() => {}}
        onSave={() => {}}
        onTabContentChange={() => {}}
        mdPreviewByPath={{}}
        onMdPreviewTabChange={() => {}}
      />,
    );
  });
  return { container, root };
}

function click(container: HTMLElement, label: string) {
  const button = container.querySelector(`[aria-label="${label}"]`) as HTMLElement | null;
  expect(button).toBeTruthy();
  act(() => { button?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

function escapeEvent() {
  return new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
}

function cmdBEvent(overrides: KeyboardEventInit = {}) {
  return new KeyboardEvent("keydown", {
    key: "b",
    code: "KeyB",
    metaKey: true,
    bubbles: true,
    cancelable: true,
    ...overrides,
  });
}

test("全屏按钮给面板加全屏类名，Esc 退出", () => {
  const { container, root } = renderPanel();
  const panel = container.querySelector(".app-file-editor-panel") as HTMLElement;
  expect(panel.classList.contains("app-file-editor-panel--fullscreen")).toBe(false);

  click(container, "全屏");
  expect(panel.classList.contains("app-file-editor-panel--fullscreen")).toBe(true);
  // 按钮自身切换成退出态，便于再点一次收回。
  expect(container.querySelector('[aria-label="退出全屏"]')).toBeTruthy();

  act(() => { document.body.dispatchEvent(escapeEvent()); });
  expect(panel.classList.contains("app-file-editor-panel--fullscreen")).toBe(false);

  act(() => { root.unmount(); });
  container.remove();
});

test("全屏时挂到 .app-claude-chat-main：仅覆盖左侧会话消息与输入栏，保留左边栏与顶栏", () => {
  const { container, root } = renderPanel({ withChatMain: true });
  const antApp = container.querySelector(".ant-app") as HTMLElement;
  const chatMain = container.querySelector(".app-claude-chat-main") as HTMLElement;
  const mount = container.querySelector(".mount") as HTMLElement;
  expect(mount.querySelector(".app-file-editor-panel")).toBeTruthy();

  click(container, "全屏");
  // 面板离开右侧栏挂载点，成为 `.app-claude-chat-main` 的直接子节点，不挂到 `.ant-app`。
  expect(mount.querySelector(".app-file-editor-panel")).toBeNull();
  expect(antApp.querySelector(":scope > .app-file-editor-panel")).toBeNull();
  const panel = chatMain.querySelector(":scope > .app-file-editor-panel") as HTMLElement;
  expect(panel).toBeTruthy();
  expect(panel.classList.contains("app-file-editor-panel--fullscreen")).toBe(true);

  act(() => { document.body.dispatchEvent(escapeEvent()); });
  // 退出后回到原挂载点。
  expect(chatMain.querySelector(":scope > .app-file-editor-panel")).toBeNull();
  expect(mount.querySelector(".app-file-editor-panel")).toBeTruthy();

  act(() => { root.unmount(); });
  container.remove();
});

test("Cmd+B / Ctrl+B 在焦点不在文件面板内时也能切换全屏，且进入时使被遮住的会话输入框失焦", () => {
  const { container, root } = renderPanel({ withChatMain: true });
  const chatMain = container.querySelector(".app-claude-chat-main") as HTMLElement;
  const composer = container.querySelector(".ProseMirror") as HTMLElement;
  const sidebarBtn = container.querySelector(".sidebar-btn") as HTMLElement;

  // 1) 焦点在会话输入框（非文件面板内）：按 Cmd+B 进入全屏，并主动让被遮住的输入框失焦。
  composer.focus();
  expect(document.activeElement).toBe(composer);
  const enterEvent = cmdBEvent();
  act(() => { composer.dispatchEvent(enterEvent); });
  expect(enterEvent.defaultPrevented).toBe(true);
  const fullscreenPanel = chatMain.querySelector(":scope > .app-file-editor-panel") as HTMLElement;
  expect(fullscreenPanel?.classList.contains("app-file-editor-panel--fullscreen")).toBe(true);
  expect(document.activeElement).not.toBe(composer);

  // 2) 焦点在左侧边栏（同样不在文件面板内）：再按 Ctrl+B 退出全屏。
  sidebarBtn.focus();
  const exitEvent = cmdBEvent({ metaKey: false, ctrlKey: true });
  act(() => { sidebarBtn.dispatchEvent(exitEvent); });
  expect(exitEvent.defaultPrevented).toBe(true);
  expect(chatMain.querySelector(":scope > .app-file-editor-panel")).toBeNull();
  const restoredPanel = container.querySelector(".app-file-editor-panel") as HTMLElement;
  expect(restoredPanel.classList.contains("app-file-editor-panel--fullscreen")).toBe(false);

  act(() => { root.unmount(); });
  container.remove();
});

test("弹窗、快捷键录制、富文本编辑器、停泊层或终端 Ctrl+B 下不误触发全屏", () => {
  const { container, root } = renderPanel({ withChatMain: true });
  const chatMain = container.querySelector(".app-claude-chat-main") as HTMLElement;

  // 弹窗打开
  const modalWrap = document.createElement("div");
  modalWrap.className = "ant-modal-wrap";
  document.body.appendChild(modalWrap);
  act(() => { document.body.dispatchEvent(cmdBEvent()); });
  expect(chatMain.querySelector(":scope > .app-file-editor-panel")).toBeNull();
  modalWrap.remove();

  // 快捷键录制锁
  beginKeyShortcutCapture();
  act(() => { document.body.dispatchEvent(cmdBEvent()); });
  expect(chatMain.querySelector(":scope > .app-file-editor-panel")).toBeNull();
  resetKeyShortcutCaptureLockForTests();

  // 富文本编辑器内保留加粗
  const richText = document.createElement("div");
  richText.className = "app-tiptap-editor";
  richText.innerHTML = `<div class="tiptap" contenteditable="true" tabindex="0">正文</div>`;
  document.body.appendChild(richText);
  const tiptap = richText.querySelector(".tiptap") as HTMLElement;
  tiptap.focus();
  act(() => { tiptap.dispatchEvent(cmdBEvent()); });
  expect(chatMain.querySelector(":scope > .app-file-editor-panel")).toBeNull();
  richText.remove();

  // 终端内保留 Ctrl+B
  const terminal = document.createElement("div");
  terminal.className = "terminal-panel";
  terminal.tabIndex = 0;
  document.body.appendChild(terminal);
  terminal.focus();
  act(() => { terminal.dispatchEvent(cmdBEvent({ metaKey: false, ctrlKey: true })); });
  expect(chatMain.querySelector(":scope > .app-file-editor-panel")).toBeNull();
  terminal.remove();

  act(() => { root.unmount(); });
  container.remove();

  // 停泊态（切换到了其它全屏工作区）不触发
  const parked = renderPanel({ withChatMain: true, parked: true });
  const parkedChatMain = parked.container.querySelector(".app-claude-chat-main") as HTMLElement;
  act(() => { document.body.dispatchEvent(cmdBEvent()); });
  expect(parkedChatMain.querySelector(":scope > .app-file-editor-panel")).toBeNull();
  act(() => { parked.root.unmount(); });
  parked.container.remove();
});

test("多屏场景下 Cmd+B 仅切换当前所在或活动 pane 的文件面板", () => {
  const pane0 = renderPanel({ withChatMain: true, paneIndex: 0 });
  const pane1 = renderPanel({ withChatMain: true, paneIndex: 1 });
  const chatMain0 = pane0.container.querySelector(".app-claude-chat-main") as HTMLElement;
  const chatMain1 = pane1.container.querySelector(".app-claude-chat-main") as HTMLElement;
  const composer1 = pane1.container.querySelector(".ProseMirror") as HTMLElement;

  // 在 pane 1 的会话框内按 Cmd+B：只切换 pane 1。
  composer1.focus();
  act(() => { composer1.dispatchEvent(cmdBEvent()); });
  expect(chatMain0.querySelector(":scope > .app-file-editor-panel")).toBeNull();
  expect(chatMain1.querySelector(":scope > .app-file-editor-panel")).toBeTruthy();

  // 焦点落在外部（body）时按 activePaneIndex 路由到 pane 1 退出全屏。
  markPaneActive(1);
  (document.body as HTMLElement).focus?.();
  act(() => { document.body.dispatchEvent(cmdBEvent()); });
  expect(chatMain1.querySelector(":scope > .app-file-editor-panel")).toBeNull();

  act(() => {
    pane0.root.unmount();
    pane1.root.unmount();
  });
  pane0.container.remove();
  pane1.container.remove();
});

test("弹窗打开时 Esc 先由弹窗消费，不退全屏", () => {
  const { container, root } = renderPanel();
  const panel = container.querySelector(".app-file-editor-panel") as HTMLElement;
  click(container, "全屏");
  expect(panel.classList.contains("app-file-editor-panel--fullscreen")).toBe(true);

  const modalWrap = document.createElement("div");
  modalWrap.className = "ant-modal-wrap";
  document.body.appendChild(modalWrap);
  try {
    act(() => { document.body.dispatchEvent(escapeEvent()); });
    expect(panel.classList.contains("app-file-editor-panel--fullscreen")).toBe(true);
  } finally {
    modalWrap.remove();
  }

  // 弹窗关掉后 Esc 恢复退全屏。
  act(() => { document.body.dispatchEvent(escapeEvent()); });
  expect(panel.classList.contains("app-file-editor-panel--fullscreen")).toBe(false);

  act(() => { root.unmount(); });
  container.remove();
});
