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

const { openChatMessageFileFromRow, resolveChatMessageFileOpenAction } = await import(
  "./chatMessageFileOpen"
);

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
});

describe("openChatMessageFileFromRow 打开与提示", () => {
  test("仓库内文件派发打开事件并记住滚动锚点", () => {
    const received: Array<{ repositoryPath?: string | null; relativePath: string }> = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent).detail);
    };
    window.addEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    openChatMessageFileFromRow(rowClickEvent(), "/repo", "/repo/src/a.ts");
    window.removeEventListener(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, listener);
    expect(received).toEqual([{ repositoryPath: "/repo", relativePath: "src/a.ts" }]);
    expect(takeChatScrollFileOpenAnchor()).toEqual({ scrollTop: 120, messageId: "42" });
    expect(spies[0]).not.toHaveBeenCalled();
    expect(spies[1]).not.toHaveBeenCalled();
    expect(spies[2]).not.toHaveBeenCalled();
  });

  test("仓库外绝对路径用系统应用打开并提示", async () => {
    openChatMessageFileFromRow(rowClickEvent(), "/repo", "/tmp/x.ts");
    await flush();
    expect(openInFinderMock).toHaveBeenCalledWith("/tmp/x.ts");
    expect(spies[0]).toHaveBeenCalledTimes(1);
    expect(String(spies[0].mock.calls[0]?.[0])).toContain("/tmp/x.ts");
  });

  test("系统应用打开失败时给出错误提示", async () => {
    openInFinderMock.mockImplementation(async () => {
      throw new Error("Path does not exist: /tmp/gone.ts");
    });
    openChatMessageFileFromRow(rowClickEvent(), "/repo", "/tmp/gone.ts");
    await flush();
    expect(spies[2]).toHaveBeenCalledTimes(1);
    expect(String(spies[2].mock.calls[0]?.[0])).toContain("/tmp/gone.ts");
  });

  test("无仓库且相对路径时给出警告提示", () => {
    openChatMessageFileFromRow(rowClickEvent(), null, "src/a.ts");
    expect(spies[1]).toHaveBeenCalledTimes(1);
    expect(String(spies[1].mock.calls[0]?.[0])).toContain("src/a.ts");
    expect(openInFinderMock).not.toHaveBeenCalled();
  });
});

describe("classifyEditorFileReadError 读盘失败分类", () => {
  test("不存在 / 非普通文件 / 过大 / 其它", () => {
    expect(classifyEditorFileReadError("文件不存在或无法访问: No such file or directory")).toBe("missing");
    expect(classifyEditorFileReadError(new Error("目标不是普通文件"))).toBe("not-regular-file");
    expect(classifyEditorFileReadError("文件超过 4MB 编辑器上限，请用系统应用打开")).toBe("too-large");
    expect(classifyEditorFileReadError("读取文件失败: stream did not contain valid UTF-8")).toBe("other");
  });
});