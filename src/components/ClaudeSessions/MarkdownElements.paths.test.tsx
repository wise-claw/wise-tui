import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE,
  type OpenRepositoryFileDetail,
} from "../../constants/workflowUiEvents";
import {
  clearChatMessagePathProbeCache,
  resolveExistingChatPaths,
} from "../../utils/chatMessagePathCandidates";
import { ChatRepositoryProvider } from "./chatRepositoryContext";
import { MarkdownBody } from "./MarkdownElements";

const OVERRIDDEN_GLOBAL_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "HTMLDivElement",
  "HTMLButtonElement",
  "HTMLSpanElement",
  "Element",
  "Node",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let domWindow: Window | null = null;
let container: HTMLElement;
let root: Root | null = null;
let savedGlobals: Record<string, unknown> = {};

beforeEach(() => {
  savedGlobals = {};
  for (const key of OVERRIDDEN_GLOBAL_KEYS) {
    savedGlobals[key] = (globalThis as unknown as Record<string, unknown>)[key];
  }
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  domWindow = new Window({ url: "http://localhost/" });
  for (const key of OVERRIDDEN_GLOBAL_KEYS) {
    if (key === "IS_REACT_ACT_ENVIRONMENT") continue;
    (globalThis as unknown as Record<string, unknown>)[key] =
      (domWindow as unknown as Record<string, unknown>)[key];
  }
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  clearChatMessagePathProbeCache();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  clearChatMessagePathProbeCache();
  for (const key of OVERRIDDEN_GLOBAL_KEYS) {
    (globalThis as unknown as Record<string, unknown>)[key] = savedGlobals[key];
  }
  savedGlobals = {};
  domWindow = null;
});

describe("MarkdownBody 会话路径点击打开", () => {
  test("仅对存在的文件渲染可点击入口，目录（含尾斜杠与无尾斜杠）和不存在的路径保持普通文本", async () => {
    // 预热缓存，模拟后端批量探测结果：目录（无论是否带尾斜杠）不应标蓝可点，文件正常可点
    await resolveExistingChatPaths(
      "/repo",
      [
        "src/components/GitPanel/",
        "src/components/GitPanel",
        "design/command-surface/README.md",
        "README.md",
        "missing/does-not-exist.ts",
      ],
      async () => [
        { path: "src/components/GitPanel/", kind: "dir" },
        { path: "src/components/GitPanel", kind: "dir" },
        { path: "design/command-surface/README.md", kind: "file" },
        { path: "README.md", kind: "file" },
      ],
    );

    const md = [
      "| 方向 | 依据 |",
      "| --- | --- |",
      "| 工作区 | src/components/GitPanel/、src/components/GitPanel、README.md:54-75 |",
      "| 规划 | design/command-surface/README.md，以及 missing/does-not-exist.ts |",
      "",
      "行内代码目录 `src/components/GitPanel/` 与 `src/components/GitPanel` 不标蓝，行内代码文件 `README.md` 支持打开。",
    ].join("\n");

    act(() => {
      root?.render(
        <ChatRepositoryProvider repositoryPath="/repo">
          <MarkdownBody source={md} streaming={false} />
        </ChatRepositoryProvider>,
      );
    });

    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".app-markdown-path-link"),
    );
    expect(buttons.map((b) => b.textContent)).toEqual([
      "README.md:54-75",
      "design/command-surface/README.md",
      "README.md",
    ]);
    // 目录与不存在的路径不会变成按钮
    expect(
      buttons.some((b) => b.textContent?.includes("GitPanel")),
    ).toBe(false);
    expect(
      buttons.some((b) => b.textContent?.includes("missing/does-not-exist.ts")),
    ).toBe(false);
    expect(container.textContent).toContain("src/components/GitPanel/");
    expect(container.textContent).toContain("missing/does-not-exist.ts");

    const dispatched: OpenRepositoryFileDetail[] = [];
    const listener = (event: Event) => {
      dispatched.push((event as CustomEvent<OpenRepositoryFileDetail>).detail);
    };
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);

    // 点击带行号文件：isDirectory = false，line = 54
    act(() => buttons[0]!.click());
    // 点击文件：isDirectory = false，line = null
    act(() => buttons[1]!.click());
    // 点击行内代码文件：isDirectory = false，line = null
    act(() => buttons[2]!.click());

    window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);

    expect(dispatched).toEqual([
      expect.objectContaining({
        repositoryPath: "/repo",
        relativePath: "README.md",
        line: 54,
        endLine: 75,
        isDirectory: false,
      }),
      {
        repositoryPath: "/repo",
        relativePath: "design/command-surface/README.md",
        line: null,
        isDirectory: false,
      },
      {
        repositoryPath: "/repo",
        relativePath: "README.md",
        line: null,
        isDirectory: false,
      },
    ]);
  });

  test("支持 file:// 链接与 #L10-L20 行号区间直接派发右侧定位事件", async () => {
    await resolveExistingChatPaths(
      "/repo",
      ["/repo/src/App.tsx", "App.tsx"],
      async () => [{ path: "/repo/src/App.tsx", kind: "file" }],
    );
    const md = "查看 [App.tsx](file:///repo/src/App.tsx#L10-L20) 了解入口。";
    act(() => {
      root?.render(
        <ChatRepositoryProvider repositoryPath="/repo">
          <MarkdownBody source={md} streaming={false} />
        </ChatRepositoryProvider>,
      );
    });

    const link = container.querySelector<HTMLAnchorElement>("a.app-markdown-path-link");
    expect(link).not.toBeNull();
    expect(link?.textContent).toBe("App.tsx");

    const dispatched: OpenRepositoryFileDetail[] = [];
    const listener = (event: Event) => {
      dispatched.push((event as CustomEvent<OpenRepositoryFileDetail>).detail);
    };
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    act(() => link!.click());
    window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);

    expect(dispatched).toEqual([
      expect.objectContaining({
        repositoryPath: "/repo",
        relativePath: "src/App.tsx",
        line: 10,
        endLine: 20,
        isDirectory: false,
      }),
    ]);
  });
});
