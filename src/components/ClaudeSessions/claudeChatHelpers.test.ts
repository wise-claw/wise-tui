import { describe, expect, test } from "bun:test";
import type { ClaudeSession, GitStatusResponse, TaskItem } from "../../types";
import {
  buildAiCommitSummary,
  buildCenterSwitcherOptions,
  buildRepoRunningSessionsFingerprint,
  buildSessionsNotificationScopeFingerprint,
  buildTaskExecutionPrompt,
  extractEmployeeNameFromBracketPreview,
  extractOmcCommandFromUserPrompt,
  formatShortQuestionTime,
  formatTaskRoleLabel,
  formatWorktreePathRelative,
  getLatestDispatchedTeamName,
  getLatestUserPlainText,
  getSessionPreview,
  normalizeSplitTaskListFlowStatus,
  resolveCenterViewAfterSlotChange,
  resolveNextSessionAuxRailWidth,
  resolveSessionAuxWorkbench,
  sameLogicalClaudeSession,
  sessionRepoPathKey,
  splitTaskListBinaryLabel,
  truncateSingleLine,
} from "./claudeChatHelpers";

function sess(id: string, repoPath: string, claudeSessionId: string | null = null): ClaudeSession {
  return {
    id,
    claudeSessionId,
    repositoryPath: repoPath,
    repositoryName: "repo",
    model: "sonnet",
    status: "idle",
    messages: [{ role: "user", content: "x", timestamp: 1 }],
    createdAt: 1,
    pendingPrompt: "",
  };
}

describe("claudeChatHelpers", () => {
  test("normalizes repo path and worktree labels", () => {
    expect(sessionRepoPathKey("C:\\repo/")).toBe("C:/repo");
    expect(formatWorktreePathRelative("/repo", "/repo/a/b")).toBe("a/b");
  });

  test("buildRepoRunningSessionsFingerprint 只计同仓库 running/connecting，缓存不串数组", () => {
    const running = { ...sess("s1", "/repo/a"), status: "running" as const };
    const connecting = { ...sess("s2", "/repo/a"), status: "connecting" as const };
    const idle = { ...sess("s3", "/repo/a"), status: "idle" as const };
    const otherRepo = { ...sess("s4", "/repo/b"), status: "running" as const };
    const sessions = [running, connecting, idle, otherRepo];
    expect(buildRepoRunningSessionsFingerprint(sessions, "/repo/a")).toBe("s1,s2");
    expect(buildRepoRunningSessionsFingerprint(sessions, "/repo/b")).toBe("s4");
    const next = sessions.map((s) => (s.id === "s3" ? { ...s, status: "running" as const } : s));
    expect(buildRepoRunningSessionsFingerprint(next, "/repo/a")).toBe("s1,s2,s3");
    expect(buildRepoRunningSessionsFingerprint(sessions, "/repo/a")).toBe("s1,s2");
  });

  test("getSessionPreview 缓存随 messages 替换与标量变化刷新", () => {
    const base = sess("p", "/repo");
    base.messages = [{ role: "user", content: "第一个标题", timestamp: 1 }];
    expect(getSessionPreview(base)).toBe("第一个标题");
    expect(getSessionPreview(base)).toBe("第一个标题");
    base.diskPreview = "磁盘兜底标题";
    base.messages = [];
    expect(getSessionPreview(base)).toBe("磁盘兜底标题");
    const sameMessages = base.messages;
    base.diskPreview = "另一个兜底";
    expect(getSessionPreview(base)).toBe("另一个兜底");
    expect(base.messages).toBe(sameMessages);
  });

  test("尚未装载消息时使用摘要，同一消息列表切换来源不串用旧标题", () => {
    const session = sess("partial", "/repo");
    const partial = { ...session, messages: undefined, threadName: "未加载标题" };
    expect(getSessionPreview(partial as unknown as ClaudeSession)).toBe("未加载标题");
    session.messages = [];
    session.threadName = "原标题";
    const other = { ...session, threadName: "另一个标题" };
    expect(getSessionPreview(session)).toBe("原标题");
    expect(getSessionPreview(other)).toBe("另一个标题");
    expect(getSessionPreview(session)).toBe("原标题");
  });

  test("buildSessionsNotificationScopeFingerprint 缓存不串数组且反映结构变化", () => {
    const a = [sess("s1", "/repo", "real-1"), sess("s2", "/repo")];
    const first = buildSessionsNotificationScopeFingerprint(a);
    expect(buildSessionsNotificationScopeFingerprint(a)).toBe(first);
    const renamed = a.map((s) => (s.id === "s2" ? { ...s, claudeSessionId: "real-2" } : s));
    const second = buildSessionsNotificationScopeFingerprint(renamed);
    expect(second).not.toBe(first);
    expect(second).toContain("real-2");
    expect(buildSessionsNotificationScopeFingerprint(a)).toBe(first);
  });

  test("formats role labels and task prompt", () => {
    const task: TaskItem = {
      id: "t1",
      title: "任务",
      description: "说明",
      role: "frontend",
      size: "M",
      estimateDays: 2,
      dod: ["验收"],
    } as unknown as TaskItem;
    expect(formatTaskRoleLabel(task.role)).toBe("前端");
    expect(buildTaskExecutionPrompt(task)).toContain("任务ID：t1");
  });

  test("normalizes split status labels", () => {
    expect(normalizeSplitTaskListFlowStatus(undefined)).toBeUndefined();
    expect(normalizeSplitTaskListFlowStatus("done")).toBe("done");
    expect(normalizeSplitTaskListFlowStatus("todo" as never)).toBe("todo");
    expect(splitTaskListBinaryLabel("done")).toBe("已完成");
  });

  test("detects same logical claude session aliases", () => {
    expect(sameLogicalClaudeSession(sess("a", "/r", "disk-a"), sess("b", "/r", "disk-a"))).toBe(true);
    expect(sameLogicalClaudeSession(sess("a", "/r", "disk-a"), sess("c", "/r", "disk-c"))).toBe(false);
  });

  test("extracts session owner hints and prompt text", () => {
    const session = sess("a", "/r");
    session.messages = [
      { role: "user", content: "old", timestamp: 1 },
      {
        role: "user",
        content: "",
        timestamp: 2,
        parts: [{ type: "text", text: "/autopilot run task" }],
      },
      {
        role: "system",
        content: "任务分发记录\n类型：团队流程\n- 目标：QA Team",
        timestamp: 3,
      },
    ];

    expect(extractEmployeeNameFromBracketPreview("[repo/员工:Alice] hello")).toBe("Alice");
    expect(getLatestUserPlainText(session)).toBe("/autopilot run task");
    expect(extractOmcCommandFromUserPrompt(session)).toBe("/autopilot");
    expect(getLatestDispatchedTeamName(session)).toBe("QA Team");
  });

  test("builds previews and commit summaries", () => {
    const session = sess("a", "/r");
    session.repositoryName = "repo";
    session.messages = [{ role: "user", content: "[repo] Implement a very long feature title for preview", timestamp: 1 }];
    session.diskPreview = "[repo] disk fallback";

    const status: GitStatusResponse = {
      branch: "main",
      additions: 3,
      deletions: 1,
      ahead: 0,
      behind: 0,
      upstream: null,
      staged: [{ path: "a.ts", status: "modified", additions: 3, deletions: 1 }],
      unstaged: [],
    };

    expect(getSessionPreview(session)).toBe("Implement a very long feature title for preview");
    session.messages = [
      {
        role: "user",
        content: "图中有什么\n\n附图：@/Users/sjl/.wise/composer-images/wise/demo.png",
        timestamp: 1,
      },
    ];
    expect(getSessionPreview(session)).toBe("图中有什么");
    session.messages = [];
    expect(getSessionPreview(session)).toBe("disk fallback");
    expect(truncateSingleLine(" a\n b ", 10)).toBe("a b");
    expect(truncateSingleLine("line1\nline2\nline3 more text", 20)).toBe("line1 line2 line3 mo...");
    expect(buildAiCommitSummary(status)).toBe("feat: 更新 a.ts 相关变更");
    expect(formatShortQuestionTime(1)).toBeTruthy();
  });

  test("resolveCenterViewAfterSlotChange keeps pending files until editor mounts", () => {
    // 打开文件：先 request files，editor 尚未挂上 → 不得打回 messages。
    const pendingOpen = resolveCenterViewAfterSlotChange({
      centerView: "files",
      hasFiles: false,
      hasTerminal: false,
      userChosen: false,
      pending: "files",
    });
    expect(pendingOpen).toEqual({ centerView: "files", pending: "files" });

    // editor 挂上后清 pending。
    const mounted = resolveCenterViewAfterSlotChange({
      centerView: "files",
      hasFiles: true,
      hasTerminal: false,
      userChosen: false,
      pending: "files",
    });
    expect(mounted).toEqual({ centerView: "files", pending: null });
  });

  test("resolveCenterViewAfterSlotChange falls back when files close without pending", () => {
    expect(
      resolveCenterViewAfterSlotChange({
        centerView: "files",
        hasFiles: false,
        hasTerminal: false,
        userChosen: true,
        pending: null,
      }),
    ).toEqual({ centerView: "messages", pending: null });

    expect(
      resolveCenterViewAfterSlotChange({
        centerView: "files",
        hasFiles: false,
        hasTerminal: true,
        userChosen: true,
        pending: null,
      }),
    ).toEqual({ centerView: "terminal", pending: null });
  });

  test("resolveCenterViewAfterSlotChange does not yank user off messages when files already open", () => {
    expect(
      resolveCenterViewAfterSlotChange({
        centerView: "messages",
        hasFiles: true,
        hasTerminal: false,
        userChosen: true,
        pending: null,
      }),
    ).toEqual({ centerView: "messages", pending: null });
  });

  test("resolveCenterViewAfterSlotChange cold-starts to files when no user choice", () => {
    expect(
      resolveCenterViewAfterSlotChange({
        centerView: "messages",
        hasFiles: true,
        hasTerminal: false,
        userChosen: false,
        pending: null,
      }),
    ).toEqual({ centerView: "files", pending: null });
  });

  test("resolveCenterViewAfterSlotChange keeps requirements and quickActions as peer slots", () => {
    expect(
      resolveCenterViewAfterSlotChange({
        centerView: "requirements",
        hasFiles: false,
        hasRequirements: true,
        hasQuickActions: true,
        hasTerminal: false,
        userChosen: true,
        pending: null,
      }),
    ).toEqual({ centerView: "requirements", pending: null });

    expect(
      resolveCenterViewAfterSlotChange({
        centerView: "requirements",
        hasFiles: false,
        hasRequirements: false,
        hasQuickActions: true,
        hasTerminal: false,
        userChosen: true,
        pending: null,
      }),
    ).toEqual({ centerView: "quickActions", pending: null });
  });

  test("buildCenterSwitcherOptions always starts with messages", () => {
    expect(buildCenterSwitcherOptions({
      hasFiles: false,
      hasRequirements: false,
      hasQuickActions: false,
      hasTodos: false,
      hasTerminal: false,
    })).toEqual([{ label: "消息", value: "messages" }]);
    expect(
      buildCenterSwitcherOptions({
        hasFiles: true,
        hasRequirements: true,
        hasQuickActions: false,
        hasTodos: true,
        hasTerminal: true,
      }).map((option) => option.value),
    ).toEqual(["messages", "files", "requirements", "todos", "terminal"]);
  });

  test("resolveSessionAuxWorkbench keeps side-by-side rail when explicitly selected", () => {
    const layout = resolveSessionAuxWorkbench({
      reuseInCenterTabs: false,
      hideMessages: false,
      hasFilesPanel: true,
      hasRequirementsPanel: false,
      hasQuickActionsPanel: false,
      hasTodosPanel: false,
      hasTerminalPanel: false,
      centerView: "messages",
    });
    expect(layout.sideBySideAux).toBe(true);
    expect(layout.exclusiveCenterTabs).toBe(false);
    expect(layout.messagesPaneVisible).toBe(true);
    expect(layout.filesPaneVisible).toBe(true);
    expect(layout.auxView).toBe("files");
  });

  test("resolveSessionAuxWorkbench keeps files side-by-side when 文件打开 selects 右侧", () => {
    const layout = resolveSessionAuxWorkbench({
      reuseInCenterTabs: true,
      fileOpenPlacement: "right",
      hideMessages: false,
      hasFilesPanel: true,
      hasRequirementsPanel: false,
      hasQuickActionsPanel: false,
      hasTodosPanel: false,
      hasTerminalPanel: false,
      centerView: "messages",
    });
    expect(layout.sideBySideAux).toBe(true);
    expect(layout.exclusiveCenterTabs).toBe(false);
    expect(layout.messagesPaneVisible).toBe(true);
    expect(layout.filesPaneVisible).toBe(true);
    expect(layout.auxView).toBe("files");
  });

  test("resolveSessionAuxWorkbench honors 会话屏 placement even when the rail default is side-by-side", () => {
    const layout = resolveSessionAuxWorkbench({
      reuseInCenterTabs: false,
      fileOpenPlacement: "current",
      hideMessages: false,
      hasFilesPanel: true,
      hasRequirementsPanel: false,
      hasQuickActionsPanel: false,
      hasTodosPanel: false,
      hasTerminalPanel: false,
      centerView: "messages",
    });
    expect(layout.sideBySideAux).toBe(false);
    expect(layout.exclusiveCenterTabs).toBe(true);
    expect(layout.messagesPaneVisible).toBe(true);
    expect(layout.filesPaneVisible).toBe(false);
  });

  test("resolveSessionAuxWorkbench opens todos side-by-side when 文件打开 selects 右侧 without a file", () => {
    const layout = resolveSessionAuxWorkbench({
      reuseInCenterTabs: true,
      fileOpenPlacement: "right",
      hideMessages: false,
      hasFilesPanel: false,
      hasRequirementsPanel: false,
      hasQuickActionsPanel: false,
      hasTodosPanel: true,
      hasTerminalPanel: false,
      centerView: "todos",
    });
    expect(layout.sideBySideAux).toBe(true);
    expect(layout.exclusiveCenterTabs).toBe(false);
    expect(layout.messagesPaneVisible).toBe(true);
    expect(layout.todosPaneVisible).toBe(true);
    expect(layout.auxView).toBe("todos");
  });

  test("resolveSessionAuxWorkbench applies 文件打开 placement to requirements without a file", () => {
    const sideBySide = resolveSessionAuxWorkbench({
      reuseInCenterTabs: true,
      fileOpenPlacement: "right",
      hideMessages: false,
      hasFilesPanel: false,
      hasRequirementsPanel: true,
      hasQuickActionsPanel: false,
      hasTodosPanel: false,
      hasTerminalPanel: false,
      centerView: "requirements",
    });
    expect(sideBySide.sideBySideAux).toBe(true);
    expect(sideBySide.messagesPaneVisible).toBe(true);
    expect(sideBySide.requirementsPaneVisible).toBe(true);

    const centerTabs = resolveSessionAuxWorkbench({
      reuseInCenterTabs: false,
      fileOpenPlacement: "current",
      hideMessages: false,
      hasFilesPanel: false,
      hasRequirementsPanel: true,
      hasQuickActionsPanel: false,
      hasTodosPanel: false,
      hasTerminalPanel: false,
      centerView: "requirements",
    });
    expect(centerTabs.exclusiveCenterTabs).toBe(true);
    expect(centerTabs.messagesPaneVisible).toBe(false);
    expect(centerTabs.requirementsPaneVisible).toBe(true);
  });

  test("resolveSessionAuxWorkbench exclusive tabs hide files while viewing messages", () => {
    const onMessages = resolveSessionAuxWorkbench({
      reuseInCenterTabs: true,
      hideMessages: false,
      hasFilesPanel: true,
      hasRequirementsPanel: false,
      hasQuickActionsPanel: false,
      hasTodosPanel: false,
      hasTerminalPanel: true,
      centerView: "messages",
    });
    expect(onMessages.sideBySideAux).toBe(false);
    expect(onMessages.exclusiveCenterTabs).toBe(true);
    expect(onMessages.messagesPaneVisible).toBe(true);
    expect(onMessages.filesPaneVisible).toBe(false);
    expect(onMessages.terminalPaneVisible).toBe(false);

    const onFiles = resolveSessionAuxWorkbench({
      reuseInCenterTabs: true,
      hideMessages: false,
      hasFilesPanel: true,
      hasRequirementsPanel: false,
      hasQuickActionsPanel: false,
      hasTodosPanel: false,
      hasTerminalPanel: true,
      centerView: "files",
    });
    expect(onFiles.messagesPaneVisible).toBe(false);
    expect(onFiles.filesPaneVisible).toBe(true);
    expect(onFiles.terminalPaneVisible).toBe(false);
  });

  test("resolveNextSessionAuxRailWidth keeps width when switching from browser tab to file tab", () => {
    // 初始打开普通文件：保持默认宽度 640
    const afterFileOpen = resolveNextSessionAuxRailWidth({
      sideBySideAux: true,
      isWideSurfaceActive: false,
      currentWidthPx: 640,
      defaultWidthPx: 640,
      wideDefaultWidthPx: 1280,
      userResized: false,
    });
    expect(afterFileOpen).toBe(640);

    // 切到内置浏览器 tab：扩展到宽视图默认宽度 1280
    const afterBrowserTab = resolveNextSessionAuxRailWidth({
      sideBySideAux: true,
      isWideSurfaceActive: true,
      currentWidthPx: afterFileOpen,
      defaultWidthPx: 640,
      wideDefaultWidthPx: 1280,
      userResized: false,
    });
    expect(afterBrowserTab).toBe(1280);

    // 从浏览器 tab 切到打开文件：保持宽度 1280 不变，不瞬间缩窄回 640
    const afterSwitchToFile = resolveNextSessionAuxRailWidth({
      sideBySideAux: true,
      isWideSurfaceActive: false,
      currentWidthPx: afterBrowserTab,
      defaultWidthPx: 640,
      wideDefaultWidthPx: 1280,
      userResized: false,
    });
    expect(afterSwitchToFile).toBe(1280);

    // 用户手动调整宽度后在浏览器与文件之间切换：保持用户拖拽宽度
    expect(
      resolveNextSessionAuxRailWidth({
        sideBySideAux: true,
        isWideSurfaceActive: true,
        currentWidthPx: 920,
        defaultWidthPx: 640,
        wideDefaultWidthPx: 1280,
        userResized: true,
      }),
    ).toBe(920);

    // 关闭右栏后重置回默认宽度
    expect(
      resolveNextSessionAuxRailWidth({
        sideBySideAux: false,
        isWideSurfaceActive: false,
        currentWidthPx: 1280,
        defaultWidthPx: 640,
        wideDefaultWidthPx: 1280,
        userResized: false,
      }),
    ).toBe(640);
  });
});
