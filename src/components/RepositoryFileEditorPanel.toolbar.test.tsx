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

function renderToolbar(tab: FileEditorTab, dirty = false) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root!: Root;
  act(() => { root = createRoot(container); });
  act(() => {
    root.render(
      <RepositoryFileEditorPanel
        activePath={tab.relativePath}
        activeSessionId={null}
        dark={false}
        dirty={dirty}
        repositoryPath="/repo"
        saving={false}
        tabs={[tab]}
        onActivePathChange={() => {}}
        onClosePanel={() => {}}
        onCloseTab={() => {}}
        onReloadTab={() => {}}
        onSave={() => {}}
        onTabContentChange={() => {}}
        mdPreviewByPath={{}}
        onMdPreviewTabChange={() => {}}
        onRevealInExplorer={() => {}}
        onOpenWebPage={() => {}}
        onOpenBranchCompare={() => {}}
      />,
    );
  });
  return {
    container,
    cleanup: () => {
      act(() => { root.unmount(); });
      container.remove();
    },
  };
}

test("普通未修改文件顶栏收敛为精简按钮（仅全屏与更多操作）", () => {
  const { container, cleanup } = renderToolbar({
    relativePath: "src/app.ts",
    rootPath: "/repo",
    content: "const a = 1;\n",
    originalContent: "const a = 1;\n",
    loading: false,
  });

  const actions = container.querySelector(".app-file-editor-tab-bar-actions") as HTMLElement;
  expect(actions).toBeTruthy();
  expect(actions.querySelector('[aria-label="全屏"]')).toBeTruthy();
  expect(actions.querySelector('[aria-label="更多操作"]')).toBeTruthy();
  // 低频按钮已收敛至「更多操作」菜单，不直接铺开在顶栏。
  expect(actions.querySelector('[aria-label="分支代码对比"]')).toBeNull();
  expect(actions.querySelector('[aria-label="打开网页"]')).toBeNull();
  expect(actions.querySelector('[aria-label="Git 追溯"]')).toBeNull();
  expect(actions.querySelector('[aria-label="关闭全部文件标签"]')).toBeNull();
  expect(actions.querySelector('[aria-label="保存当前文件（⌘S / Ctrl+S）"]')).toBeNull();
  expect(actions.querySelector('[aria-label="上一处变更"]')).toBeNull();
  expect(actions.querySelector('[aria-label="下一处变更"]')).toBeNull();

  cleanup();
});

test("存在未保存修改时在顶栏按需展示保存按钮", () => {
  const { container, cleanup } = renderToolbar(
    {
      relativePath: "src/app.ts",
      rootPath: "/repo",
      content: "const a = 2;\n",
      originalContent: "const a = 1;\n",
      loading: false,
    },
    true,
  );

  const actions = container.querySelector(".app-file-editor-tab-bar-actions") as HTMLElement;
  expect(actions.querySelector('[aria-label="保存当前文件（⌘S / Ctrl+S）"]')).toBeTruthy();
  cleanup();
});

test("Git Diff 标签页在顶栏展示上一处 / 下一处变更切换按钮", () => {
  const { container, cleanup } = renderToolbar({
    relativePath: "server/seed.js",
    rootPath: "/repo",
    content: "line1\nline2\n",
    originalContent: "line1\nline2\n",
    diffOriginal: "line1\n",
    loading: false,
  });

  const actions = container.querySelector(".app-file-editor-tab-bar-actions") as HTMLElement;
  expect(actions.querySelector('[aria-label="上一处变更"]')).toBeTruthy();
  expect(actions.querySelector('[aria-label="下一处变更"]')).toBeTruthy();
  expect(actions.querySelector('[aria-label="全屏"]')).toBeTruthy();
  expect(actions.querySelector('[aria-label="更多操作"]')).toBeTruthy();
  cleanup();
});
