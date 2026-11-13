import { describe, expect, it } from "vitest";
import type { ClaudeSession } from "../types";
import { formatWorkspaceSidebarRelativeTime } from "./repositoryWorkspaceTree";
import { getSessionUpdatedAt } from "../components/ClaudeSessions/sessionGrouping";
import {
  appendHudAttachmentMentions,
  buildWiseHudSessionSnapshot,
  countHudRunningSessions,
  formatHudModelLabel,
  hudComposerSessionToClaudeSession,
  parseWiseHudActiveChanged,
  parseWiseHudSelectRepositoryPayload,
  parseWiseHudSelectSessionPayload,
  parseWiseHudSessionSnapshot,
  parseWiseHudSetEnginePayload,
  parseWiseHudSetModelPayload,
  parseWiseHudActivateAssistantPayload,
  parseWiseHudSetDetailsOpenPayload,
  parseWiseHudToggleRepositoryRunPayload,
  parseWiseHudAddRepositoryPayload,
  parseWiseHudAddRepositoryResultPayload,
  parseWiseHudSubmitPayload,
  isWiseHudForwardEvent,
  resolveHudAssistantPreview,
  resolveHudRunStatus,
  resolveHudSubmitSessionId,
  collectHudSessionTabSessions,
} from "./wiseHudSnapshot";

function session(overrides: Partial<ClaudeSession> = {}): ClaudeSession {
  return {
    id: "sess-1",
    claudeSessionId: "claude-1",
    repositoryPath: "/tmp/demo",
    repositoryName: "demo",
    model: "claude-sonnet-4-6",
    status: "idle",
    messages: [],
    createdAt: 1,
    pendingPrompt: "",
    ...overrides,
  };
}

function hudTabTime(item: ClaudeSession) {
  const updatedAt = getSessionUpdatedAt(item);
  return { updatedAt, timeLabel: formatWorkspaceSidebarRelativeTime(updatedAt) };
}

describe("buildWiseHudSessionSnapshot", () => {
  it("empty session asks the user to expand", () => {
    const snap = buildWiseHudSessionSnapshot(null);
    expect(snap.canSend).toBe(false);
    expect(snap.statusText).toContain("暂无会话");
    expect(snap.modelLabel).toBe("Wise");
    expect(snap.composerSession).toBeNull();
    expect(snap.repositories).toEqual([]);
    expect(snap.runningCount).toBe(0);
    expect(snap.runStatus).toBe("idle");
    expect(snap.repositoryRunStatus).toBe("idle");
    expect(snap.messages).toEqual([]);
    expect(snap.sessionTabs).toEqual([]);
  });

  it("includes slim composer session and repositories", () => {
    const snap = buildWiseHudSessionSnapshot(session({ model: "gpt-5.4" }), "codex-rpc", {
      repositories: [{ id: 9, name: "demo", path: "/tmp/demo" }],
      activeRepositoryId: 9,
    });
    expect(snap.engine).toBe("codex-rpc");
    expect(snap.activeRepositoryId).toBe(9);
    expect(snap.composerSession).toMatchObject({
      id: "sess-1",
      repositoryPath: "/tmp/demo",
      model: "gpt-5.4",
    });
    expect(snap.repositories).toEqual([{ id: 9, name: "demo", path: "/tmp/demo", openAppId: null }]);
  });

  it("does not treat the Wise tab id as a Claude session id", () => {
    const snap = buildWiseHudSessionSnapshot(session());
    expect(hudComposerSessionToClaudeSession(snap)?.claudeSessionId).toBeNull();
  });

  it("marks connecting/running as busy and cancellable", () => {
    const snap = buildWiseHudSessionSnapshot(session({ status: "running" }));
    expect(snap.busy).toBe(true);
    expect(snap.canCancel).toBe(true);
    expect(snap.canSend).toBe(true);
    expect(snap.statusText).toBe("正在回复…");
  });

  it("prefers thread name as title", () => {
    const snap = buildWiseHudSessionSnapshot(
      session({ threadName: "修 HUD", repositoryName: "wise-tui" }),
    );
    expect(snap.sessionTitle).toBe("修 HUD");
  });

  it("carries running count and completed status from extras", () => {
    const idle = buildWiseHudSessionSnapshot(session(), "claude", {
      runningCount: 0,
      runStatus: "completed",
      repositoryRunStatus: "running",
    });
    expect(idle.runningCount).toBe(0);
    expect(idle.runStatus).toBe("completed");
    expect(idle.repositoryRunStatus).toBe("running");
    const running = buildWiseHudSessionSnapshot(null, "claude", {
      runningCount: 3,
    });
    expect(running.runningCount).toBe(3);
    expect(running.runStatus).toBe("running");
  });

  it("includes messages only when asked", () => {
    const withMessages = buildWiseHudSessionSnapshot(
      session({
        messages: [{ id: 1, role: "user", content: "hi", parts: [], timestamp: 1 }],
      }),
      "claude",
      { includeMessages: true },
    );
    expect(withMessages.messages).toEqual([
      { id: 1, role: "user", content: "hi", parts: [], timestamp: 1 },
    ]);
    expect(hudComposerSessionToClaudeSession(withMessages)?.messages).toHaveLength(1);
    expect(buildWiseHudSessionSnapshot(session({
      messages: [{ id: 1, role: "user", content: "hi", parts: [], timestamp: 1 }],
    })).messages).toEqual([]);
  });

  it("includes current, running, and same-repo history session tabs", () => {
    const current = session({
      messages: [{ id: 1, role: "user", content: "修复 HUD", parts: [], timestamp: 1 }],
    });
    const running = session({
      id: "sess-2",
      threadName: "运行中的会话",
      repositoryName: "other",
      repositoryPath: "/tmp/other",
      status: "running",
    });
    const idleSameRepo = session({
      id: "sess-3",
      threadName: "同仓库空闲会话",
      createdAt: 2,
    });
    const idleOtherRepo = session({
      id: "sess-4",
      threadName: "其他仓库空闲",
      repositoryName: "idle",
      repositoryPath: "/tmp/idle",
    });
    const snap = buildWiseHudSessionSnapshot(current, "claude", {
      sessions: [current, running, idleSameRepo, idleOtherRepo],
    });
    expect(snap.sessionTabs).toEqual([
      { id: "sess-1", title: "修复 HUD", repositoryName: "demo", status: "idle", ...hudTabTime(current) },
      { id: "sess-2", title: "运行中的会话", repositoryName: "other", status: "running", ...hudTabTime(running) },
      { id: "sess-3", title: "同仓库空闲会话", repositoryName: "demo", status: "idle", ...hudTabTime(idleSameRepo) },
    ]);
  });

  it("keeps running tabs and fills remaining slots with current-repo history", () => {
    const current = session({ id: "curr", createdAt: 100 });
    const running = Array.from({ length: 24 }, (_, index) =>
      session({
        id: `run-${index}`,
        repositoryPath: `/tmp/run-${index}`,
        repositoryName: `run-${index}`,
        status: "running",
        threadName: `运行 ${index}`,
      }),
    );
    const history = session({
      id: "hist",
      threadName: "历史会话",
      createdAt: 90,
    });
    const snap = buildWiseHudSessionSnapshot(current, "claude", {
      sessions: [current, ...running, history],
    });
    expect(snap.sessionTabs.map((tab) => tab.id)).toEqual([
      "curr",
      ...running.map((item) => item.id),
    ]);
    expect(snap.sessionTabs.some((tab) => tab.id === "hist")).toBe(false);
  });

  it("collects current-repo history when the active session is empty", () => {
    const empty = session({ id: "empty", createdAt: 3 });
    const older = session({
      id: "older",
      threadName: "有消息的会话",
      createdAt: 1,
      messages: [{ id: 1, role: "user", content: "你好", parts: [], timestamp: 1 }],
    });
    expect(
      collectHudSessionTabSessions([empty, older], empty).map((item) => item.id),
    ).toEqual(["empty", "older"]);
  });

  it("uses 新会话 and updatedAt when there is no preview", () => {
    const empty = session({ messages: [] });
    const snap = buildWiseHudSessionSnapshot(empty);
    expect(snap.sessionTabs).toEqual([
      { id: "sess-1", title: "新会话", repositoryName: "demo", status: "idle", ...hudTabTime(empty) },
    ]);
  });

  it("formats current-repo empty sessions with sidebar relative time", () => {
    const nineMinAgo = Date.now() - 9 * 60_000;
    const snap = buildWiseHudSessionSnapshot(session({ createdAt: nineMinAgo, messages: [] }));
    expect(snap.sessionTabs[0]?.timeLabel).toBe("9m");
    expect(snap.sessionTabs[0]?.updatedAt).toBe(nineMinAgo);
  });
});

describe("countHudRunningSessions / resolveHudRunStatus", () => {
  it("counts connecting and running sessions", () => {
    expect(
      countHudRunningSessions([
        { status: "idle" },
        { status: "connecting" },
        { status: "running" },
        { status: "completed" },
        { status: "error" },
      ]),
    ).toBe(2);
  });

  it("shows completed only after at least one run has finished", () => {
    expect(resolveHudRunStatus(2, false)).toBe("running");
    expect(resolveHudRunStatus(0, false)).toBe("idle");
    expect(resolveHudRunStatus(0, true)).toBe("completed");
  });
});

describe("formatHudModelLabel", () => {
  it("joins model and Claude effort", () => {
    expect(
      formatHudModelLabel(
        { model: "claude-sonnet-4-6", claudeReasoningEffort: "medium", codexReasoningEffort: undefined },
        "claude",
      ),
    ).toBe("Sonnet · 中");
  });

  it("joins Codex effort for RPC engine", () => {
    expect(
      formatHudModelLabel(
        { model: "gpt-5.4", claudeReasoningEffort: undefined, codexReasoningEffort: "high" },
        "codex-rpc",
      ),
    ).toContain("高");
  });
});

describe("resolveHudAssistantPreview", () => {
  it("returns the latest renderable assistant text", () => {
    const text = resolveHudAssistantPreview([
      { id: 1, role: "user", content: "hi", parts: [], timestamp: 1 },
      { id: 2, role: "assistant", content: "先看这边", parts: [], timestamp: 2 },
      { id: 3, role: "assistant", content: "最终答复", parts: [], timestamp: 3 },
    ]);
    expect(text).toBe("最终答复");
  });

  it("truncates long previews", () => {
    const long = "字".repeat(400);
    const text = resolveHudAssistantPreview(
      [{ id: 1, role: "assistant", content: long, parts: [], timestamp: 1 }],
      20,
    );
    expect(text.endsWith("…")).toBe(true);
    expect(text.length).toBe(20);
  });

  it("keeps the reply and drops the thinking part", () => {
    const text = resolveHudAssistantPreview([
      {
        id: 1,
        role: "assistant",
        content: "你好",
        parts: [
          { type: "reasoning", text: "用户持续问候，我将再次简短热情地回应。" },
          { type: "text", text: "你好" },
        ],
        timestamp: 1,
      },
    ]);
    expect(text).toBe("你好");
  });

  it("skips thinking-only assistant messages", () => {
    const text = resolveHudAssistantPreview([
      { id: 1, role: "assistant", content: "先前的答复", parts: [], timestamp: 1 },
      {
        id: 2,
        role: "assistant",
        content: "",
        parts: [{ type: "reasoning", text: "用户持续问候，我将再次简短热情地回应。" }],
        timestamp: 2,
      },
    ]);
    expect(text).toBe("先前的答复");
  });

  it("returns empty when the assistant only thought", () => {
    const text = resolveHudAssistantPreview([
      {
        id: 1,
        role: "assistant",
        content: "[思考过程] 用户持续问候，我将再次简短热情地回应。",
        parts: [],
        timestamp: 1,
      },
    ]);
    expect(text).toBe("");
  });
});

describe("parseWiseHud payloads", () => {
  it("accepts trimmed submit text", () => {
    expect(parseWiseHudSubmitPayload({ text: "  你好  " })).toEqual({ text: "你好" });
    expect(parseWiseHudSubmitPayload({ text: "   " })).toBeNull();
    expect(parseWiseHudSubmitPayload(null)).toBeNull();
  });

  it("keeps sessionId on submit payload", () => {
    expect(parseWiseHudSubmitPayload({ text: "跑一下", sessionId: " sess-9 " })).toEqual({
      text: "跑一下",
      sessionId: "sess-9",
    });
    expect(parseWiseHudSubmitPayload(JSON.stringify({ text: "hi", sessionId: "s1" }))).toEqual({
      text: "hi",
      sessionId: "s1",
    });
  });

  it("resolves HUD submit session against live tabs", () => {
    expect(resolveHudSubmitSessionId("sess-2", "sess-1", ["sess-1", "sess-2"])).toBe("sess-2");
    expect(resolveHudSubmitSessionId("gone", "sess-1", ["sess-1"])).toBe("sess-1");
    expect(resolveHudSubmitSessionId(undefined, null, ["sess-1"])).toBeNull();
  });

  it("only forwards HUD control events to main", () => {
    expect(isWiseHudForwardEvent("wise-hud-submit")).toBe(true);
    expect(isWiseHudForwardEvent("wise-hud-new-session")).toBe(true);
    expect(isWiseHudForwardEvent("wise-hud-select-session")).toBe(true);
    expect(isWiseHudForwardEvent("wise-hud-set-engine")).toBe(true);
    expect(isWiseHudForwardEvent("wise-hud-set-model")).toBe(true);
    expect(isWiseHudForwardEvent("wise-hud-set-details-open")).toBe(true);
    expect(isWiseHudForwardEvent("wise-hud-activate-assistant")).toBe(true);
    expect(isWiseHudForwardEvent("wise-hud-toggle-repository-run")).toBe(true);
    expect(isWiseHudForwardEvent("wise-hud-add-repository")).toBe(true);
    expect(isWiseHudForwardEvent("wise:open-code-review")).toBe(true);
    expect(isWiseHudForwardEvent("wise-hud-state")).toBe(false);
    expect(isWiseHudForwardEvent("wise-hud-session-complete")).toBe(false);
  });

  it("parses set-engine and set-model payloads", () => {
    expect(parseWiseHudSetEnginePayload({ engine: "codex-rpc", sessionId: " s1 " })).toEqual({
      engine: "codex-rpc",
      sessionId: "s1",
    });
    expect(parseWiseHudSetEnginePayload({ engine: "claude" })).toEqual({ engine: "claude" });
    expect(parseWiseHudSetEnginePayload({ engine: "nope" })).toBeNull();
    expect(parseWiseHudSetEnginePayload(null)).toBeNull();
    expect(parseWiseHudSetModelPayload({ model: "  gpt-5.4  ", sessionId: "sess-2" })).toEqual({
      model: "gpt-5.4",
      sessionId: "sess-2",
    });
    expect(parseWiseHudSetModelPayload({ model: "   " })).toBeNull();
    expect(parseWiseHudSetModelPayload({ model: 1 })).toBeNull();
    expect(parseWiseHudSetDetailsOpenPayload({ open: true })).toEqual({ open: true });
    expect(parseWiseHudSetDetailsOpenPayload({ open: false })).toEqual({ open: false });
    expect(parseWiseHudSetDetailsOpenPayload({ open: 1 })).toBeNull();
    expect(parseWiseHudActivateAssistantPayload({ assistantId: " custom:echo " })).toEqual({
      assistantId: "custom:echo",
    });
    expect(parseWiseHudActivateAssistantPayload({ assistantId: "   " })).toBeNull();
    expect(parseWiseHudActivateAssistantPayload(null)).toBeNull();
    expect(parseWiseHudToggleRepositoryRunPayload({ repositoryId: 42 })).toEqual({ repositoryId: 42 });
    expect(parseWiseHudToggleRepositoryRunPayload({ repositoryId: 0 })).toBeNull();
    expect(parseWiseHudAddRepositoryPayload({ folderPath: " /tmp/example " })).toEqual({
      folderPath: "/tmp/example",
    });
    expect(parseWiseHudAddRepositoryPayload({ folderPath: "  " })).toBeNull();
    expect(parseWiseHudAddRepositoryPayload(null)).toBeNull();
    expect(parseWiseHudAddRepositoryResultPayload({ folderPath: "/tmp/example", ok: true })).toEqual({
      folderPath: "/tmp/example",
      ok: true,
    });
    expect(parseWiseHudAddRepositoryResultPayload({ folderPath: "/tmp/example", ok: false, error: " denied " })).toEqual({
      folderPath: "/tmp/example",
      ok: false,
      error: "denied",
    });
  });

  it("parses snapshot and active flag", () => {
    expect(
      parseWiseHudSessionSnapshot({
        sessionId: "a",
        sessionTitle: "t",
        modelLabel: "Sonnet",
        busy: true,
        canSend: true,
        canCancel: true,
        statusText: "正在回复…",
        lastAssistantText: "ok",
      }),
    ).toMatchObject({
      sessionId: "a",
      busy: true,
      modelLabel: "Sonnet",
      engine: "claude",
      repositories: [],
      activeRepositoryId: null,
      composerSession: null,
      runningCount: 0,
      runStatus: "idle",
      messages: [],
    });
    expect(parseWiseHudActiveChanged({ active: true })).toBe(true);
    expect(parseWiseHudActiveChanged({ active: 1 })).toBeNull();
  });

  it("parses composer session, repositories, and select-repository payload", () => {
    const snap = parseWiseHudSessionSnapshot({
      sessionId: "sess-1",
      sessionTitle: "demo",
      modelLabel: "Sonnet",
      busy: false,
      canSend: true,
      canCancel: false,
      statusText: "demo",
      lastAssistantText: "",
      engine: "codex-rpc",
      activeRepositoryId: 3,
      repositories: [{ id: 3, name: "wise-tui", path: "/tmp/wise-tui" }],
      composerSession: {
        id: "sess-1",
        repositoryPath: "/tmp/wise-tui",
        repositoryName: "wise-tui",
        model: "gpt-5.4",
        status: "idle",
        executionEngine: "codex-rpc",
      },
      runningCount: 2,
      runStatus: "running",
      repositoryRunStatus: "stopping",
      sessionTabs: [
        {
          id: "sess-1",
          title: "新会话",
          repositoryName: "wise-tui",
          status: "idle",
          updatedAt: 1_700_000_000_000,
          timeLabel: "9m",
        },
      ],
      messages: [{ id: 9, role: "assistant", content: "好的", parts: [], timestamp: 2 }],
    });
    expect(snap).toMatchObject({
      engine: "codex-rpc",
      activeRepositoryId: 3,
      composerSession: { id: "sess-1", repositoryPath: "/tmp/wise-tui" },
      runningCount: 2,
      runStatus: "running",
      repositoryRunStatus: "stopping",
    });
    expect(snap?.messages).toEqual([
      { id: 9, role: "assistant", content: "好的", parts: [], timestamp: 2 },
    ]);
    expect(snap?.repositories).toEqual([
      { id: 3, name: "wise-tui", path: "/tmp/wise-tui", openAppId: null },
    ]);
    expect(snap?.sessionTabs).toEqual([
      {
        id: "sess-1",
        title: "新会话",
        repositoryName: "wise-tui",
        status: "idle",
        updatedAt: 1_700_000_000_000,
        timeLabel: "9m",
      },
    ]);
    expect(parseWiseHudSelectRepositoryPayload({ repositoryId: 3 })).toEqual({ repositoryId: 3 });
    expect(parseWiseHudSelectRepositoryPayload({ repositoryId: "3" })).toBeNull();
    expect(parseWiseHudSelectSessionPayload({ sessionId: " sess-2 " })).toEqual({ sessionId: "sess-2" });
    expect(parseWiseHudSelectSessionPayload({ sessionId: "" })).toBeNull();
  });
});

describe("appendHudAttachmentMentions", () => {
  it("appends @paths to an existing draft", () => {
    expect(appendHudAttachmentMentions("看这个", ["/tmp/a.png", " /tmp/b "])).toBe(
      "看这个 @/tmp/a.png @/tmp/b ",
    );
  });

  it("starts the draft with mentions when empty", () => {
    expect(appendHudAttachmentMentions("  ", ["/tmp/a.ts"])).toBe("@/tmp/a.ts ");
  });
});
