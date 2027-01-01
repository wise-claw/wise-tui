import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { message } from "antd";
import type { MouseEvent } from "react";
import { classifyEditorFileReadError } from "../../services/projectRelativeFiles";
import {
  clearChatScrollFileOpenLock,
  setClaudeChatUserPausedFollow,
  takeChatScrollFileOpenAnchor,
} from "../../stores/claudeChatMessageScrollBridge";
import { WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE } from "../../constants/workflowUiEvents";

/** 回归测试：会话消息文件行打不开时必须给出可见提示，仓库外绝对路径尝试系统应用打开。 */

const openInFinderMock = mock(async (_path: string) => {});
mock.module("../../services/repository", () => ({
  openInFinder: openInFinderMock,
}));
mock.module("@tauri-apps/api/path", () => ({
  homeDir: mock(async () => "/Users/test"),
}));

const resolveForOpenMock = mock(async (_repo: string, relativePath: string) => ({
  relativePath,
  moved: false,
}));
mock.module("../../services/chatMessageFileResolve", () => ({
  resolveChatMessageFileForOpen: resolveForOpenMock,
}));

const {
  openChatMessageFileFromRow,
  openChatMessagePath,
  resolveChatMessageFileOpenAction,
  splitExternalPreviewableAbsolutePath,
} = await import("./chatMessageFileOpen");

const OVERRIDDEN_GLOBAL_KEYS = [
  "window", "document", "HTMLElement", "HTMLDivElement", "HTMLButtonElement",
  "HTMLSpanElement", "Element", "Node", "Event", "MouseEvent", "CustomEvent",
  "getComputedStyle", "ResizeObserver", "requestAnimationFrame",
  "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
] as const;

let domWindow: Window | null = null;
let savedGlobals: Record<string, unknown> = {};
let spies: Array<ReturnType<typeof spyOn>> = [];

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
  openInFinderMock.mockClear();
  openInFinderMock.mockImplementation(async () => {});
  resolveForOpenMock.mockClear();
  resolveForOpenMock.mockImplementation(async (_repo, relativePath) => ({ relativePath, moved: false }));
  spies = [
    spyOn(message, "info").mockImplementation(() => undefined as never),
    spyOn(message, "warning").mockImplementation(() => undefined as never),
    spyOn(message, "error").mockImplementation(() => undefined as never),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  spies = [];
  clearChatScrollFileOpenLock();
  setClaudeChatUserPausedFollow(false);
  takeChatScrollFileOpenAnchor();
  for (const key of OVERRIDDEN_GLOBAL_KEYS) {
    (globalThis as unknown as Record<string, unknown>)[key] = savedGlobals[key];
  }
  savedGlobals = {};
  domWindow = null;
});

function rowClickEvent(): MouseEvent<HTMLButtonElement> {
  const scrollRoot = document.createElement("div");
  scrollRoot.className = "app-claude-messages";
  scrollRoot.scrollTop = 120;
  const messageRow = document.createElement("div");
  messageRow.setAttribute("data-message-id", "42");
  const button = document.createElement("button");
  messageRow.appendChild(button);
  scrollRoot.appendChild(messageRow);
  document.body.appendChild(scrollRoot);
  return { currentTarget: button } as unknown as MouseEvent<HTMLButtonElement>;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("resolveChatMessageFileOpenAction 路由", () => {
  test("仓库内绝对路径 → 编辑器相对路径", () => {
    expect(resolveChatMessageFileOpenAction("/repo", "/repo/src/a.ts")).toEqual({
      kind: "editor",
      repositoryPath: "/repo",
      relativePath: "src/a.ts",
    });
  });

  test("相对路径透传为编辑器路径", () => {
    expect(resolveChatMessageFileOpenAction("/repo/", "src/a.ts")).toEqual({
      kind: "editor",
      repositoryPath: "/repo",
      relativePath: "src/a.ts",
    });
  });

  test("仓库外绝对路径 → 系统应用打开", () => {
    expect(resolveChatMessageFileOpenAction("/repo", "/tmp/x.ts")).toEqual({
      kind: "external",
      absolutePath: "/tmp/x.ts",
    });
    expect(resolveChatMessageFileOpenAction(null, "/tmp/x.ts")).toEqual({
      kind: "external",
      absolutePath: "/tmp/x.ts",
    });
    expect(resolveChatMessageFileOpenAction(null, "C:\\repo\\a.ts")).toEqual({
      kind: "external",
      absolutePath: "C:\\repo\\a.ts",
    });
  });

  test("无仓库且相对路径 → 无法定位", () => {
    expect(resolveChatMessageFileOpenAction(null, "src/a.ts")).toEqual({
      kind: "unresolved",
      filePath: "src/a.ts",
    });
  });

  test("home 相对路径优先于仓库相对路径，不被拼成 <repo>/~/…", () => {
    expect(resolveChatMessageFileOpenAction("/repo", "~/.claude/settings.json")).toEqual({
      kind: "home",
      homePath: "~/.claude/settings.json",
    });
    expect(resolveChatMessageFileOpenAction(null, "~/.wise/tabs.json")).toEqual({
      kind: "home",
      homePath: "~/.wise/tabs.json",
    });
    expect(resolveChatMessageFileOpenAction("/repo", "~")).toEqual({
      kind: "home",
      homePath: "~",
    });
  });
});

describe("openChatMessageFileFromRow 打开与提示", () => {
  test("仓库内文件派发打开事件并记住滚动锚点", async () => {
    const received: Array<{ repositoryPath?: string | null; relativePath: string }> = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent).detail);
    };
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    openChatMessageFileFromRow(rowClickEvent(), "/repo", "/repo/src/a.ts");
    await flush();
    window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    expect(received).toEqual([{ repositoryPath: "/repo", relativePath: "src/a.ts" }]);
    expect(takeChatScrollFileOpenAnchor()).toEqual({ scrollTop: 120, messageId: "42" });
    expect(spies[0]).not.toHaveBeenCalled();
    expect(spies[1]).not.toHaveBeenCalled();
    expect(spies[2]).not.toHaveBeenCalled();
  });

  test("文件被移动时用解析出的新路径打开并提示", async () => {
    resolveForOpenMock.mockImplementation(async () => ({ relativePath: "docs/a.ts", moved: true }));
    const received: Array<{ repositoryPath?: string | null; relativePath: string }> = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent).detail);
    };
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    openChatMessageFileFromRow(rowClickEvent(), "/repo", "/repo/old/a.ts");
    await flush();
    window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    expect(received).toEqual([{ repositoryPath: "/repo", relativePath: "docs/a.ts" }]);
    expect(spies[0]).toHaveBeenCalledTimes(1);
    expect(String(spies[0].mock.calls[0]?.[0])).toContain("docs/a.ts");
  });

  test("解析器抛错时回退到原路径打开", async () => {
    resolveForOpenMock.mockImplementation(async () => {
      throw new Error("stat failed");
    });
    const received: Array<{ repositoryPath?: string | null; relativePath: string }> = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent).detail);
    };
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    openChatMessageFileFromRow(rowClickEvent(), "/repo", "/repo/src/a.ts");
    await flush();
    window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    expect(received).toEqual([{ repositoryPath: "/repo", relativePath: "src/a.ts" }]);
  });

  test("仓库外绝对路径在应用内只读打开，不调用外部应用且不透传 git diff", async () => {
    const received: Array<Record<string, unknown>> = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent).detail);
    };
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    openChatMessageFileFromRow(rowClickEvent(), "/repo", "/tmp/protein_article.html", {
      fromGitChanges: "unstaged",
    });
    await flush();
    window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    expect(openInFinderMock).not.toHaveBeenCalled();
    expect(received).toEqual([
      {
        repositoryPath: "/tmp",
        relativePath: "protein_article.html",
        externalReadOnly: true,
        isDirectory: false,
      },
    ]);
    expect(takeChatScrollFileOpenAnchor()).toEqual({ scrollTop: 120, messageId: "42" });
  });

  test("仓库外不支持格式直接打开所在目录并提示", async () => {
    openChatMessageFileFromRow(rowClickEvent(), "/repo", "/tmp/archive.dmg");
    await flush();
    expect(openInFinderMock).toHaveBeenCalledWith("/tmp");
    expect(spies[0]).toHaveBeenCalledTimes(1);
    expect(String(spies[0].mock.calls[0]?.[0])).toContain("/tmp");
  });

  test("仓库外支持预览的 Office 文档（xlsx/pptx）也在应用内打开", async () => {
    const received: Array<Record<string, unknown>> = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent).detail);
    };
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    openChatMessageFileFromRow(rowClickEvent(), "/repo", "/tmp/report.xlsx");
    await flush();
    window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    expect(openInFinderMock).not.toHaveBeenCalled();
    expect(received).toEqual([
      {
        repositoryPath: "/tmp",
        relativePath: "report.xlsx",
        externalReadOnly: true,
        isDirectory: false,
      },
    ]);
  });

  test("无仓库且相对路径时给出警告提示", () => {
    openChatMessageFileFromRow(rowClickEvent(), null, "src/a.ts");
    expect(spies[1]).toHaveBeenCalledTimes(1);
    expect(String(spies[1].mock.calls[0]?.[0])).toContain("src/a.ts");
    expect(openInFinderMock).not.toHaveBeenCalled();
  });

  test("home 相对路径展开后在应用内只读打开，不调用外部应用", async () => {
    const received: Array<Record<string, unknown>> = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent).detail);
    };
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    openChatMessageFileFromRow(rowClickEvent(), "/repo", "~/.claude/settings.json");
    await flush();
    await flush();
    window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    expect(openInFinderMock).not.toHaveBeenCalled();
    expect(received).toEqual([
      {
        repositoryPath: "/Users/test/.claude",
        relativePath: "settings.json",
        externalReadOnly: true,
        isDirectory: false,
      },
    ]);
  });
});

describe("openChatMessagePath 仓库外文件应用内只读预览", () => {
  test("仓库外可预览 Markdown / JSON 文件优先派发应用内只读预览事件，不跳出 Finder", async () => {
    const received: Array<Record<string, unknown>> = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent).detail);
    };
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    openChatMessagePath(rowClickEvent(), "/repo", "/Users/test/.wise/plan.md", {
      line: 12,
      endLine: 20,
    });
    openChatMessagePath(rowClickEvent(), "/repo", "~/.wise/tabs.json");
    await flush();
    await flush();
    window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);

    expect(openInFinderMock).not.toHaveBeenCalled();
    expect(received).toEqual([
      expect.objectContaining({
        repositoryPath: "/Users/test/.wise",
        relativePath: "plan.md",
        line: 12,
        endLine: 20,
        externalReadOnly: true,
        isDirectory: false,
      }),
      expect.objectContaining({
        repositoryPath: "/Users/test/.wise",
        relativePath: "tabs.json",
        line: null,
        externalReadOnly: true,
        isDirectory: false,
      }),
    ]);
  });

  test("非预览二进制打开所在目录，目录打开自身", async () => {
    expect(splitExternalPreviewableAbsolutePath("/tmp/archive.dmg")).toBeNull();
    openChatMessagePath(rowClickEvent(), "/repo", "/tmp/archive.dmg");
    await flush();
    expect(openInFinderMock).toHaveBeenCalledWith("/tmp");
    openInFinderMock.mockClear();
    openChatMessagePath(rowClickEvent(), "/repo", "/tmp/release", { isDirectory: true });
    await flush();
    expect(openInFinderMock).toHaveBeenCalledWith("/tmp/release");
  });
});

describe("classifyEditorFileReadError 读盘失败分类", () => {
  test("不存在 / 非普通文件 / 过大 / 二进制 / 其它", () => {
    expect(classifyEditorFileReadError("文件不存在或无法访问: No such file or directory")).toBe("missing");
    expect(classifyEditorFileReadError(new Error("目标不是普通文件"))).toBe("not-regular-file");
    expect(classifyEditorFileReadError("文件超过 4MB 编辑器上限，请用系统应用打开")).toBe("too-large");
    expect(classifyEditorFileReadError("读取文件失败: stream did not contain valid UTF-8")).toBe("binary");
    expect(classifyEditorFileReadError(new Error("permission denied"))).toBe("other");
  });
});