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

function renderPanel(onCloseTab: (path: string) => void) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root!: Root;
  act(() => { root = createRoot(container); });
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
        onCloseTab={onCloseTab}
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

test("canvas preview keeps focus inside the panel so ⌘W closes the file", () => {
  const closed: string[] = [];
  const { container, root } = renderPanel((path) => closed.push(path));
  const panel = container.querySelector(".app-file-editor-panel") as HTMLElement;
  expect(panel).toBeTruthy();
  // 画布（.md 默认画布模式）挂载即聚焦容器：activeElement 落在面板内。
  // 修复前焦点留在 body/文件树，⌘W 的 panel.contains 判定失败，关不掉文件。
  expect(panel.contains(document.activeElement)).toBe(true);

  // 即便 keydown target 落在 body，⌘W 仍凭 activeElement 命中面板并关闭当前标签。
  const event = new KeyboardEvent("keydown", { key: "w", code: "KeyW", metaKey: true, bubbles: true, cancelable: true });
  act(() => { document.body.dispatchEvent(event); });
  expect(closed).toEqual(["README.md"]);

  act(() => { root.unmount(); });
  container.remove();
});

test("clicking canvas prose returns focus to the panel for the next ⌘W", () => {
  const closed: string[] = [];
  const { container, root } = renderPanel((path) => closed.push(path));
  const panel = container.querySelector(".app-file-editor-panel") as HTMLElement;
  const canvas = container.querySelector(".app-canvas") as HTMLElement;
  expect(canvas).toBeTruthy();

  // 模拟点击正文后焦点短暂落到 body，再点画布非交互区域应回焦容器。
  (document.body as HTMLElement).focus?.();
  act(() => {
    canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  });
  expect(panel.contains(document.activeElement)).toBe(true);

  act(() => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "w", code: "KeyW", metaKey: true, bubbles: true, cancelable: true }));
  });
  expect(closed).toEqual(["README.md"]);

  act(() => { root.unmount(); });
  container.remove();
});

test("web preview start page keeps focus inside panel so ⌘W closes the browser tab", () => {
  const closed: string[] = [];
  const webTabPath = "__web__:tab-1";
  const webTab: FileEditorTab = {
    relativePath: webTabPath,
    rootPath: "/repo",
    content: "",
    originalContent: "",
    loading: false,
    webPreview: {
      id: "tab-1",
      initialUrl: "about:blank",
      url: "about:blank",
      title: "",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      zoom: 1,
      error: null,
    },
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root!: Root;
  act(() => { root = createRoot(container); });
  act(() => {
    root.render(
      <RepositoryFileEditorPanel
        activePath={webTabPath}
        activeSessionId={null}
        dark={false}
        dirty={false}
        repositoryPath="/repo"
        saving={false}
        tabs={[webTab]}
        onActivePathChange={() => {}}
        onClosePanel={() => {}}
        onCloseTab={(path) => closed.push(path)}
        onReloadTab={() => {}}
        onSave={() => {}}
        onTabContentChange={() => {}}
        mdPreviewByPath={{}}
        onMdPreviewTabChange={() => {}}
      />,
    );
  });

  const panel = container.querySelector(".app-file-editor-panel") as HTMLElement;
  const webPreview = container.querySelector(".app-web-preview") as HTMLElement;
  expect(panel.tabIndex).toBe(-1);
  expect(webPreview).toBeTruthy();
  expect(webPreview.tabIndex).toBe(-1);

  webPreview.focus();
  expect(panel.contains(document.activeElement)).toBe(true);

  act(() => {
    webPreview.dispatchEvent(new KeyboardEvent("keydown", { key: "w", code: "KeyW", metaKey: true, bubbles: true, cancelable: true }));
  });
  expect(closed).toEqual([webTabPath]);

  act(() => { root.unmount(); });
  container.remove();
});