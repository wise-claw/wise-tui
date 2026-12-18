import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { FileEditorTab } from "../hooks/useRepositoryFileEditor";

const dom = new Window({ url: "http://localhost/" });
const saved = new Map<string, PropertyDescriptor | undefined>();
const GLOBAL_KEYS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "SVGElement",
  "Element",
  "Node",
  "Range",
  "ShadowRoot",
  "KeyboardEvent",
  "MessageEvent",
  "MouseEvent",
  "InputEvent",
  "Event",
  "getComputedStyle",
  "ResizeObserver",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
];

let createRootFn!: typeof import("react-dom/client").createRoot;
let RepositoryFileEditorPanelComp!: typeof import("./RepositoryFileEditorPanel").RepositoryFileEditorPanel;

beforeAll(async () => {
  for (const key of GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value =
      key === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : (dom as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  createRootFn = (await import("react-dom/client")).createRoot;
  RepositoryFileEditorPanelComp = (await import("./RepositoryFileEditorPanel")).RepositoryFileEditorPanel;
});

afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  dom.happyDOM.abort();
});

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  // 当同进程内其它测试在无 DOM 环境提前加载 react-dom 时，React 的 ChangeEventPlugin
  // 会把 isInputEventSupported 缓存为 false 并退回 focus + keyup/change 监听路径。
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
  input.dispatchEvent(new window.KeyboardEvent("keyup", { bubbles: true }));
}

function renderMdPanel(content: string, relativePath = "README.md") {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root!: Root;
  const tab: FileEditorTab = {
    relativePath,
    rootPath: "/repo",
    content,
    originalContent: content,
    loading: false,
  };
  act(() => {
    root = createRootFn(container);
  });
  act(() => {
    root.render(
      <RepositoryFileEditorPanelComp
        activePath={relativePath}
        activeSessionId={null}
        dark={false}
        dirty={false}
        repositoryPath="/repo"
        saving={false}
        tabs={[tab]}
        onActivePathChange={() => {}}
        onClosePanel={() => {}}
        onCloseTab={() => {}}
        onReloadTab={() => {}}
        onSave={() => {}}
        onTabContentChange={() => {}}
        mdPreviewByPath={{ [`/repo::${relativePath}`]: true }}
        onMdPreviewTabChange={() => {}}
      />,
    );
  });
  return {
    container,
    cleanup: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

test("Markdown 文件预览顶栏展示搜索按钮，支持点击与 ⌘F 搜索、上下切换、大小写切换及 Esc 关闭", () => {
  const { container, cleanup } = renderMdPanel(
    "# Cap\n\nCap 是一款截屏工具。\n\n## 核心特性\n\n- 精准智能截屏\n- cap 支持快捷键\n",
  );
  try {
    const searchBtn = container.querySelector(
      '.app-file-editor-tab-bar-actions [aria-label="搜索文档内容"]',
    ) as HTMLButtonElement | null;
    expect(searchBtn).toBeTruthy();

    // 初始未打开搜索栏
    expect(container.querySelector(".app-md-find-bar")).toBeNull();

    // ⌘F 打开查找栏
    act(() => {
      const panel = container.querySelector(".app-file-editor-panel") as HTMLElement;
      panel.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          code: "KeyF",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    const input = container.querySelector(".app-md-find-bar__input") as HTMLInputElement | null;
    expect(input).toBeTruthy();

    // 输入搜索词「cap」，默认大小写不敏感匹配 3 处（Cap / Cap / cap）
    act(() => {
      setNativeInputValue(input!, "cap");
    });
    const count = () => container.querySelector(".app-md-find-bar__count")?.textContent;
    expect(count()).toBe("1/3");

    // 点击下一处与上一处循环导航
    const nextBtn = container.querySelector('[aria-label="下一个匹配"]') as HTMLButtonElement;
    const prevBtn = container.querySelector('[aria-label="上一个匹配"]') as HTMLButtonElement;
    act(() => {
      nextBtn.click();
    });
    expect(count()).toBe("2/3");
    act(() => {
      nextBtn.click();
    });
    expect(count()).toBe("3/3");
    act(() => {
      nextBtn.click();
    });
    expect(count()).toBe("1/3");
    act(() => {
      prevBtn.click();
    });
    expect(count()).toBe("3/3");

    // 切换区分大小写，仅剩 1 处小写 cap
    const caseBtn = container.querySelector('[aria-label="区分大小写"]') as HTMLButtonElement;
    act(() => {
      caseBtn.click();
    });
    expect(caseBtn.getAttribute("aria-pressed")).toBe("true");
    expect(count()).toBe("1/1");

    // 无结果时显示「无结果」且上下按钮禁用
    act(() => {
      setNativeInputValue(input!, "不存在的关键词");
    });
    expect(count()).toBe("无结果");
    expect(nextBtn.disabled).toBe(true);
    expect(prevBtn.disabled).toBe(true);

    // Esc 关闭查找栏
    act(() => {
      input!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(container.querySelector(".app-md-find-bar")).toBeNull();

    // 点击顶栏搜索按钮再次打开，再点击则收起
    act(() => {
      searchBtn!.click();
    });
    expect(container.querySelector(".app-md-find-bar")).toBeTruthy();
    act(() => {
      searchBtn!.click();
    });
    expect(container.querySelector(".app-md-find-bar")).toBeNull();
  } finally {
    cleanup();
  }
});

test("全屏模式下打开 Markdown 查找栏时，首次 Esc 仅关闭查找栏不退出全屏", () => {
  const { container, cleanup } = renderMdPanel("# Cap\n\n正文内容\n");
  try {
    const fullscreenBtn = container.querySelector('[aria-label="全屏"]') as HTMLButtonElement;
    act(() => {
      fullscreenBtn.click();
    });
    expect(container.querySelector(".app-file-editor-panel--fullscreen")).toBeTruthy();

    const searchBtn = container.querySelector(
      '.app-file-editor-tab-bar-actions [aria-label="搜索文档内容"]',
    ) as HTMLButtonElement;
    act(() => {
      searchBtn.click();
    });
    expect(container.querySelector(".app-md-find-bar")).toBeTruthy();

    // 第一次 Esc 关闭查找栏，但保持全屏
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(container.querySelector(".app-md-find-bar")).toBeNull();
    expect(container.querySelector(".app-file-editor-panel--fullscreen")).toBeTruthy();

    // 第二次 Esc 才退出全屏
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(container.querySelector(".app-file-editor-panel--fullscreen")).toBeNull();
  } finally {
    cleanup();
  }
});
