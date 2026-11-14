import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { RepositoryFileEditorPanel } from "./RepositoryFileEditorPanel";
import type { FileEditorTab } from "../hooks/useRepositoryFileEditor";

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
afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  dom.happyDOM.abort();
});

function makeTab(): FileEditorTab {
  const content = "# wise-workflow\n\nwise workflow";
  return { relativePath: "README.md", rootPath: "/repo", content, originalContent: content, loading: false };
}

function renderPanel(options: { withAntApp?: boolean } = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  // 模拟真实结构：.ant-app > .app-main-layout > .app-claude-chat-main > 面板。
  // 会话区祖先带 contain（fixed 包含块），全屏必须逃到 .ant-app 才能铺满整窗。
  const wrapper = options.withAntApp
    ? `<div class="ant-app"><div class="app-main-layout"><div class="app-claude-chat-main"><div class="mount"></div></div></div></div>`
    : `<div class="mount"></div>`;
  container.innerHTML = wrapper;
  const mount = container.querySelector(".mount") as HTMLElement;
  let root!: Root;
  act(() => { root = createRoot(mount); });
  act(() => {
    root.render(
      <RepositoryFileEditorPanel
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

test("全屏时挂到 .ant-app：逃出会话区 contain，铺满整个窗口", () => {
  const { container, root } = renderPanel({ withAntApp: true });
  const antApp = container.querySelector(".ant-app") as HTMLElement;
  const mount = container.querySelector(".mount") as HTMLElement;
  expect(mount.querySelector(".app-file-editor-panel")).toBeTruthy();

  click(container, "全屏");
  // 面板离开会话区容器，成为 .ant-app 的直接子节点（fixed 包含块随之变为整窗）。
  expect(mount.querySelector(".app-file-editor-panel")).toBeNull();
  const panel = antApp.querySelector(":scope > .app-file-editor-panel") as HTMLElement;
  expect(panel).toBeTruthy();
  expect(panel.classList.contains("app-file-editor-panel--fullscreen")).toBe(true);

  act(() => { document.body.dispatchEvent(escapeEvent()); });
  // 退出后回到原挂载点。
  expect(antApp.querySelector(":scope > .app-file-editor-panel")).toBeNull();
  expect(mount.querySelector(".app-file-editor-panel")).toBeTruthy();

  act(() => { root.unmount(); });
  container.remove();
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
