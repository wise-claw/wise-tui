import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ClaudeSession } from "../../types";
import {
  buildCollapsedTopbarSessionOptions,
  PaneSessionPicker,
  resolvePaneSessionOptionStatus,
  shouldShowLeftFilesSessionPicker,
} from "./PaneSessionPicker";
import {
  getLeftSidebarFilesActive,
  setLeftSidebarFilesActive,
} from "../../stores/leftSidebarFilesViewStore";

const makeSession = (
  id: string,
  createdAt: number,
  extra: Partial<ClaudeSession> = {},
): ClaudeSession => ({
  id,
  createdAt,
  claudeSessionId: null,
  repositoryPath: "/repo/wise-tui",
  repositoryName: "wise-tui",
  model: "",
  status: "idle",
  messages: [],
  pendingPrompt: "",
  ...extra,
});

describe("buildCollapsedTopbarSessionOptions", () => {
  test("单屏收起态列出当前仓库全部会话且不禁用历史遗留的 extraPanes", () => {
    const primary = makeSession("s1", 1, { threadName: "梳理目录结构" });
    const second = makeSession("s2", 2, { threadName: "你好" });
    const otherRepo = makeSession("s3", 3, {
      repositoryPath: "/repo/other",
      repositoryName: "other",
      threadName: "其他仓库",
    });

    const options = buildCollapsedTopbarSessionOptions({
      sessions: [primary, second, otherRepo],
      currentSession: primary,
      repositoryPath: "/repo/wise-tui",
      paneCount: 1,
      extraPanes: [{ slotId: "pane-2", sessionId: "s2", repositoryId: 1 }],
    });

    expect(options.map((item) => item.value)).toEqual(["s2", "s1"]);
    expect(options.map((item) => item.disabled)).toEqual([false, false]);
  });

  test("多屏收起态仅禁用其他窗格已占用的会话，当前屏会话保持可用", () => {
    const primary = makeSession("s1", 1, { threadName: "主屏会话" });
    const companion = makeSession("s2", 2, { threadName: "第二屏会话" });
    const free = makeSession("s3", 3, { threadName: "空闲会话" });

    const options = buildCollapsedTopbarSessionOptions({
      sessions: [primary, companion, free],
      currentSession: primary,
      repositoryPath: "/repo/wise-tui",
      paneCount: 2,
      extraPanes: [{ slotId: "pane-2", sessionId: "s2", repositoryId: 1 }],
    });

    expect(options.map((item) => ({ value: item.value, disabled: item.disabled }))).toEqual([
      { value: "s3", disabled: false },
      { value: "s2", disabled: true },
      { value: "s1", disabled: false },
    ]);
  });

  test("复用侧栏自定义标题与置顶排序，并在当前会话缺失时补回当前项", () => {
    const current = makeSession("fresh", 1, { threadName: "刚创建的会话" });
    const existing = makeSession("old", 2, { threadName: "旧会话" });

    const options = buildCollapsedTopbarSessionOptions({
      sessions: [existing],
      currentSession: current,
      repositoryPath: "/repo/wise-tui",
      paneCount: 1,
      preferences: {
        '["/repo/wise-tui","old"]': { title: "自定义置顶", pinned: true },
      },
    });

    expect(options.map((item) => ({ value: item.value, label: item.label }))).toEqual([
      { value: "fresh", label: "刚创建的会话" },
      { value: "old", label: "自定义置顶" },
    ]);
  });

  test("左栏切换到文件视图时展示顶栏会话选择器，收起侧栏或其它视图恢复原标题", () => {
    const base = {
      collapsed: false,
      leftSidebarFilesActive: true,
      hasSessionSelector: false,
      canSwitchSession: true,
      hasSessionContext: true,
    };
    expect(shouldShowLeftFilesSessionPicker(base)).toBe(true);
    expect(shouldShowLeftFilesSessionPicker({ ...base, collapsed: true })).toBe(false);
    expect(shouldShowLeftFilesSessionPicker({ ...base, leftSidebarFilesActive: false })).toBe(false);
    expect(shouldShowLeftFilesSessionPicker({ ...base, hasSessionSelector: true })).toBe(false);
    expect(shouldShowLeftFilesSessionPicker({ ...base, canSwitchSession: false })).toBe(false);
    expect(shouldShowLeftFilesSessionPicker({ ...base, hasSessionContext: false })).toBe(false);
  });

  test("左栏文件视图状态可订阅并通知变化", () => {
    setLeftSidebarFilesActive(false);
    expect(getLeftSidebarFilesActive()).toBe(false);
    setLeftSidebarFilesActive(true);
    expect(getLeftSidebarFilesActive()).toBe(true);
    setLeftSidebarFilesActive(false);
    expect(getLeftSidebarFilesActive()).toBe(false);
  });

  test("会话选项状态兼容 antd Select 的 data 包装", () => {
    expect(resolvePaneSessionOptionStatus({ data: { status: "running" } })).toBe("running");
    expect(resolvePaneSessionOptionStatus({ status: "error" })).toBe("error");
    expect(resolvePaneSessionOptionStatus({})).toBe("idle");
  });

  test("PaneSessionPicker 渲染无框自适应顶栏搜索选择器结构", () => {
    const html = renderToStaticMarkup(
      <PaneSessionPicker
        value="s1"
        options={[
          {
            value: "s1",
            label: "新会话",
            repositoryPath: "/repo/wise-tui",
            disabled: false,
            status: "running",
          },
        ]}
        onSelect={() => {}}
      />,
    );

    expect(html).toContain("app-claude-pane-session-picker");
    expect(html).toContain("app-claude-pane-session-picker__sizer");
    expect(html).toContain("ant-select-borderless");
    expect(html).toContain("选择会话继续");
    expect(html).toContain("新会话");
  });
});
