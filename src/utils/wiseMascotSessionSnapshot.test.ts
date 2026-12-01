import { describe, expect, test } from "bun:test";
import type { ClaudeSession, PermissionRequest, QuestionRequest } from "../types";
import {
  MASCOT_RECENT_EVENT_TTL_MS,
  buildMascotRecentEventSummary,
  buildWiseMascotSessionSnapshot,
  formatMascotDuration,
  parseWiseMascotCancelSessionPayload,
  parseWiseMascotRespondPermissionPayload,
  parseWiseMascotRespondQuestionPayload,
  parseWiseMascotSelectSessionPayload,
  parseWiseMascotSessionSnapshot,
  parseWiseMascotSubmitPromptPayload,
  parseWiseMascotSubmitResultPayload,
  parseWiseMascotVisibilityPayload,
  resolveMascotSessionTitle,
  type MascotSessionControlLookup,
} from "./wiseMascotSessionSnapshot";

function makeSession(overrides: Partial<ClaudeSession> = {}): ClaudeSession {
  return {
    id: overrides.id ?? "sess-1",
    repositoryPath: overrides.repositoryPath ?? "/Users/dev/wise-tui",
    repositoryName: overrides.repositoryName ?? "wise-tui",
    threadName: overrides.threadName,
    status: overrides.status ?? "idle",
    messages: overrides.messages ?? [],
    turnTiming: overrides.turnTiming,
  } as ClaudeSession;
}

function makeControl(
  perms: Record<string, PermissionRequest> = {},
  questions: Record<string, QuestionRequest> = {},
): MascotSessionControlLookup {
  return {
    getPendingPermission: (id) => perms[id] ?? null,
    getPendingQuestion: (id) => questions[id] ?? null,
  };
}

describe("wiseMascotSessionSnapshot", () => {
  test("resolveMascotSessionTitle prioritizes threadName > repositoryName > path tail", () => {
    expect(
      resolveMascotSessionTitle({
        id: "s1",
        repositoryPath: "/a/b/repo",
        repositoryName: "repo-name",
        threadName: "修复登录鉴权",
      }),
    ).toBe("修复登录鉴权");

    expect(
      resolveMascotSessionTitle({
        id: "s2",
        repositoryPath: "/a/b/repo",
        repositoryName: "repo-name",
      }),
    ).toBe("repo-name");

    expect(
      resolveMascotSessionTitle({
        id: "s3",
        repositoryPath: "/Users/dev/my-app",
        repositoryName: "",
      }),
    ).toBe("my-app");
  });

  test("formatMascotDuration formats seconds and minutes cleanly", () => {
    expect(formatMascotDuration(null, null, 10_000)).toBe("");
    expect(formatMascotDuration(1000, 13_400, 20_000)).toBe("12秒");
    expect(formatMascotDuration(1000, 61_000, 80_000)).toBe("1分");
    expect(formatMascotDuration(1000, 76_000, 80_000)).toBe("1分15秒");
  });

  test("prioritizes permission > question > working > error > done > idle", () => {
    const runningSession = makeSession({
      id: "s-run",
      threadName: "构建测试",
      status: "running",
      turnTiming: { startedAt: 1000, completedAt: null },
      messages: [
        { id: "u1", role: "user", parts: [{ type: "text", text: "跑一下测试" }] },
        {
          id: "a1",
          role: "assistant",
          parts: [
            { type: "tool_use", id: "t1", name: "Read", status: "completed" },
            { type: "tool_use", id: "t2", name: "Bash", status: "running" },
          ],
        },
      ] as ClaudeSession["messages"],
    });

    const permSession = makeSession({
      id: "s-perm",
      threadName: "部署脚本",
      status: "running",
    });

    const permSnapshot = buildWiseMascotSessionSnapshot({
      sessions: [runningSession, permSession],
      activeSessionId: "s-run",
      control: makeControl({
        "s-perm": {
          id: "req-1",
          tool: "Bash",
          description: "rm -rf dist",
        } as PermissionRequest,
      }),
      recentEvent: null,
      now: 11_000,
    });

    expect(permSnapshot.petState).toBe("permission");
    expect(permSnapshot.pendingPermissionCount).toBe(1);
    expect(permSnapshot.runningCount).toBe(2);
    expect(permSnapshot.primarySession?.sessionId).toBe("s-perm");
    expect(permSnapshot.primarySession?.phase).toBe("permission");

    const runItem = permSnapshot.sessions.find((s) => s.sessionId === "s-run");
    expect(runItem?.phase).toBe("tool");
    expect(runItem?.toolCount).toBe(2);
    expect(runItem?.activityLabel).toBe("第 2 步 · 执行命令");

    const workingOnly = buildWiseMascotSessionSnapshot({
      sessions: [runningSession],
      activeSessionId: "s-run",
      control: makeControl(),
      recentEvent: null,
      now: 11_000,
    });
    expect(workingOnly.petState).toBe("working");
    expect(workingOnly.primarySession?.sessionId).toBe("s-run");
  });

  test("handles recent completed/error events and expires them after TTL", () => {
    const doneSession = makeSession({
      id: "s-done",
      threadName: "代码审查",
      status: "completed",
      turnTiming: { startedAt: 1000, completedAt: 6000 },
    });
    const recentDone = buildMascotRecentEventSummary(doneSession, "completed", 6000);
    expect(recentDone.summary).toContain("代码审查");
    expect(recentDone.summary).toContain("5秒");

    const fresh = buildWiseMascotSessionSnapshot({
      sessions: [doneSession],
      activeSessionId: "s-done",
      control: makeControl(),
      recentEvent: recentDone,
      now: 6000 + MASCOT_RECENT_EVENT_TTL_MS - 100,
    });
    expect(fresh.petState).toBe("done");
    expect(fresh.recentEvent?.kind).toBe("completed");

    const expired = buildWiseMascotSessionSnapshot({
      sessions: [doneSession],
      activeSessionId: "s-done",
      control: makeControl(),
      recentEvent: recentDone,
      now: 6000 + MASCOT_RECENT_EVENT_TTL_MS + 100,
    });
    expect(expired.petState).toBe("idle");
    expect(expired.recentEvent).toBeNull();

    const errSession = makeSession({
      id: "s-err",
      threadName: "编译项目",
      status: "error",
    });
    const recentErr = buildMascotRecentEventSummary(errSession, "error", 9000);
    const errSnap = buildWiseMascotSessionSnapshot({
      sessions: [errSession],
      activeSessionId: "s-err",
      control: makeControl(),
      recentEvent: recentErr,
      now: 9500,
    });
    expect(errSnap.petState).toBe("error");
    expect(errSnap.errorCount).toBe(1);
  });

  test("validates mascot IPC payload parsers safely", () => {
    expect(parseWiseMascotSelectSessionPayload({ sessionId: " abc " })).toEqual({ sessionId: "abc" });
    expect(parseWiseMascotSelectSessionPayload({ sessionId: "   " })).toBeNull();
    expect(parseWiseMascotCancelSessionPayload({ sessionId: "s1" })).toEqual({ sessionId: "s1" });

    expect(
      parseWiseMascotRespondPermissionPayload({ sessionId: "s1", response: "allow_once" }),
    ).toEqual({ sessionId: "s1", response: "allow_once" });
    expect(
      parseWiseMascotRespondPermissionPayload({ sessionId: "s1", response: "invalid" }),
    ).toBeNull();

    expect(parseWiseMascotSessionSnapshot({ petState: "error", sessions: [] })?.petState).toBe("error");
    expect(parseWiseMascotSessionSnapshot({ petState: "unknown", sessions: [] })).toBeNull();

    expect(
      parseWiseMascotRespondQuestionPayload({ sessionId: "s1", answers: [" opt-a ", ""], customAnswer: "  " }),
    ).toEqual({ sessionId: "s1", answers: ["opt-a"], customAnswer: undefined });
    expect(
      parseWiseMascotRespondQuestionPayload({ sessionId: "s1", answers: [], customAnswer: "继续执行" }),
    ).toEqual({ sessionId: "s1", answers: [], customAnswer: "继续执行" });
    expect(parseWiseMascotRespondQuestionPayload({ sessionId: "s1", answers: [] })).toBeNull();

    expect(parseWiseMascotSubmitPromptPayload({ sessionId: " s1 ", text: " 帮我跑测试 " })).toEqual({
      sessionId: "s1",
      text: "帮我跑测试",
    });
    expect(parseWiseMascotSubmitPromptPayload({ text: "   " })).toBeNull();

    expect(parseWiseMascotSubmitResultPayload({ sessionId: "s1", ok: true, queued: true })).toEqual({
      sessionId: "s1",
      ok: true,
      queued: true,
      error: undefined,
    });
    expect(parseWiseMascotVisibilityPayload({ visible: true })).toEqual({ visible: true });
    expect(parseWiseMascotVisibilityPayload({ visible: "yes" })).toBeNull();
  });

  test("extracts question options, repositoryName, and assistant previewText", () => {
    const qSession = makeSession({
      id: "s-q",
      repositoryName: "wise-tui",
      threadName: "发布确认",
      status: "running",
      messages: [
        { id: "u1", role: "user", parts: [{ type: "text", text: "准备发布" }] },
        { id: "a1", role: "assistant", parts: [{ type: "text", text: "已经完成 **构建验证**，请确认目标环境" }] },
      ] as ClaudeSession["messages"],
    });

    const snap = buildWiseMascotSessionSnapshot({
      sessions: [qSession],
      activeSessionId: "s-q",
      activeRepositoryName: "wise-tui",
      control: makeControl(
        {},
        {
          "s-q": {
            id: "q-1",
            question: "选择发布环境？",
            multiSelect: false,
            options: [
              { value: "staging", label: "预发环境" },
              { value: "prod", label: "生产环境" },
            ],
          } as QuestionRequest,
        },
      ),
      recentEvent: null,
      now: 20_000,
    });

    expect(snap.petState).toBe("permission");
    expect(snap.activeSessionId).toBe("s-q");
    expect(snap.activeRepositoryName).toBe("wise-tui");
    expect(snap.primarySession?.phase).toBe("question");
    expect(snap.primarySession?.repositoryName).toBe("wise-tui");
    expect(snap.primarySession?.question?.options).toEqual([
      { value: "staging", label: "预发环境" },
      { value: "prod", label: "生产环境" },
    ]);
    expect(snap.primarySession?.question?.multiSelect).toBe(false);

    const idleSnap = buildWiseMascotSessionSnapshot({
      sessions: [{ ...qSession, status: "completed" }],
      activeSessionId: "s-q",
      control: makeControl(),
      recentEvent: null,
      now: 20_000,
    });
    expect(idleSnap.primarySession?.previewText).toContain("已经完成 构建验证");
  });
});
