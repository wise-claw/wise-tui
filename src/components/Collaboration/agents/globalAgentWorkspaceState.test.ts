import { describe, expect, it } from "bun:test";
import type { ClaudeSession } from "../../../types";
import type { CollabAgentProfile, CollabAttempt, CollabRequirementSnapshot, CollabTask } from "../../../types/collaboration";
import {
  buildGlobalAgentStarterPrompts,
  buildGlobalAgentTimeline,
  extractAutomationMeta,
  formatAutomationIntervalLabel,
  parseGlobalAgentConversationState,
  snapIntervalForUnitChange,
} from "./globalAgentWorkspaceState";

function makeAttempt(overrides: Partial<CollabAttempt> = {}): CollabAttempt {
  return {
    id: "att-1",
    taskId: "task-1",
    requirementId: "req-1",
    generation: 1,
    attemptNumber: 1,
    dispatchKey: "task-1:1",
    fencingToken: 1,
    sessionId: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    state: "finished",
    stopReason: null,
    result: "succeeded",
    reported: null,
    resultJson: null,
    inputManifest: {},
    coveredChanges: [],
    startedAt: 1000,
    finishedAt: 2000,
    createdAt: 1000,
    ...overrides,
  };
}

function makeTask(overrides: Partial<CollabTask> = {}): CollabTask {
  return {
    id: "task-1",
    requirementId: "req-1",
    planRevision: 1,
    taskKey: "RUN",
    title: "测试任务",
    projectId: null,
    repositoryId: null,
    role: "worker",
    kind: "implement",
    state: "succeeded",
    active: true,
    revision: 1,
    specRevision: 1,
    spec: { globalAgent: true, goal: "你好" },
    specHash: "hash",
    executorAgentId: "agent-1",
    profileRevision: 1,
    delegatedByTaskId: null,
    delegationDepth: 0,
    runtimeTarget: "local",
    checkpointId: null,
    generation: 1,
    failureCount: 0,
    attemptBudget: 3,
    nextAction: "start",
    priority: 10,
    queuedAt: 1000,
    result: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeSnapshot(overrides: {
  id?: string;
  body?: string;
  controlStatus?: CollabRequirementSnapshot["requirement"]["controlStatus"];
  tasks?: CollabTask[];
  attempts?: CollabAttempt[];
} = {}): CollabRequirementSnapshot {
  const id = overrides.id ?? "req-1";
  return {
    requirement: {
      id,
      title: overrides.body ?? "你好",
      body: overrides.body ?? "你好",
      imagePaths: [],
      ownerProjectId: null,
      ownerAgentId: "agent-1",
      profileRevision: 1,
      businessStatus: "done",
      controlStatus: overrides.controlStatus ?? "active",
      stage: "done",
      revision: 1,
      requirementRevision: 1,
      activePlanRevision: 1,
      planApprovalRequired: false,
      acceptancePolicy: "manual",
      collaborationMode: "serial",
      generation: 1,
      priority: 0,
      sortOrder: 0,
      maxConcurrentAttempts: 1,
      executionAttemptBudget: 3,
      repairRoundBudget: 3,
      budgetMs: null,
      extraScope: [],
      originSessionId: null,
      legacyId: null,
      createdAt: 1000,
      updatedAt: 2000,
    },
    tasks: overrides.tasks ?? [makeTask({ requirementId: id })],
    dependencies: [],
    attempts: overrides.attempts ?? [],
    artifacts: [],
    changes: [],
    decisions: [],
    verificationRuns: [],
    acceptance: null,
    projects: [],
  };
}

describe("parseGlobalAgentConversationState", () => {
  it("parses new state format and falls back to legacy hiddenRuns array", () => {
    expect(parseGlobalAgentConversationState('{"hiddenRunIds":["r1","r2"],"conversationSinceMs":12345}')).toEqual({
      hiddenRunIds: ["r1", "r2"],
      conversationSinceMs: 12345,
    });
    expect(parseGlobalAgentConversationState(null, '["legacy-1"]')).toEqual({
      hiddenRunIds: ["legacy-1"],
      conversationSinceMs: null,
    });
    expect(parseGlobalAgentConversationState("not-json", "also-bad")).toEqual({
      hiddenRunIds: [],
      conversationSinceMs: null,
    });
  });
});

describe("buildGlobalAgentTimeline", () => {
  it("marks queued/ready tasks active immediately before a live session attaches", () => {
    const queuedRun = makeSnapshot({
      id: "req-queued",
      body: "整理今天日报",
      tasks: [makeTask({ requirementId: "req-queued", state: "ready" })],
      attempts: [],
    });
    const result = buildGlobalAgentTimeline([queuedRun], []);
    expect(result.isActive).toBe(true);
    expect(result.activeRun?.requirement.id).toBe("req-queued");
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].role).toBe("user");
  });

  it("surfaces failure reason in the stream and exposes latestFailedRun for retry", () => {
    const failedRun = makeSnapshot({
      id: "req-failed",
      body: "抓取网页数据",
      tasks: [makeTask({ requirementId: "req-failed", state: "failed" })],
      attempts: [
        makeAttempt({
          id: "att-fail",
          requirementId: "req-failed",
          state: "finished",
          result: "failed",
          resultJson: { failureReason: "网络连接超时" },
        }),
      ],
    });
    const result = buildGlobalAgentTimeline([failedRun], []);
    expect(result.isActive).toBe(false);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[1].content).toContain("网络连接超时");
    expect(result.latestFailedRun?.requirementId).toBe("req-failed");
    expect(result.latestFailedRun?.reason).toBe("网络连接超时");
  });

  it("prefers live streaming messages and avoids duplicating retried attempts", () => {
    const liveSession: ClaudeSession = {
      id: "sess-live",
      claudeSessionId: null,
      repositoryPath: "",
      repositoryName: "日报",
      model: "default",
      executionEngine: "claude",
      status: "running",
      messages: [
        { id: 1, role: "assistant", content: "正在生成日报…", parts: [], timestamp: 3000 },
      ],
      createdAt: 1000,
      pendingPrompt: "",
    };
    const run = makeSnapshot({
      id: "req-live",
      body: "写日报",
      tasks: [makeTask({ requirementId: "req-live", state: "running" })],
      attempts: [
        makeAttempt({ id: "att-1", state: "finished", result: "failed", createdAt: 1000 }),
        makeAttempt({ id: "att-2", state: "running", result: null, sessionId: "sess-live", createdAt: 2000 }),
      ],
    });
    const result = buildGlobalAgentTimeline([run], [liveSession]);
    expect(result.isActive).toBe(true);
    expect(result.activeAttempt?.id).toBe("att-2");
    expect(result.messages.map((m) => m.content)).toEqual(["写日报", "正在生成日报…"]);
  });

  it("tags automation-triggered runs cleanly", () => {
    const autoRun = makeSnapshot({
      id: "req-auto",
      body: "汇总今日进展",
      tasks: [
        makeTask({
          requirementId: "req-auto",
          spec: { globalAgent: true, automation: { id: "auto-1", name: "每日日报", triggerKind: "interval" } },
        }),
      ],
      attempts: [
        makeAttempt({ resultJson: { reply: "今日已完成 3 项任务。" } }),
      ],
    });
    expect(extractAutomationMeta(autoRun)).toEqual({ id: "auto-1", name: "每日日报", triggerKind: "interval" });
    const result = buildGlobalAgentTimeline([autoRun], []);
    expect(result.messages[0].content).toContain("【定时任务 · 每日日报】");
    expect(result.messages[1].content).toBe("今日已完成 3 项任务。");
  });
});

describe("buildGlobalAgentStarterPrompts", () => {
  it("adapts prompts to agent name, skills, and memory policy", () => {
    const profile = {
      id: "agent-1",
      name: "日报助手",
      description: "自动整理每日开发日报",
      draft: {
        skillBindings: [{ id: "daily-report", label: "日报整理", required: false }],
        memoryPolicy: { enabled: true, maxItems: 20, autoSaveVerified: true },
      },
    } as unknown as CollabAgentProfile;
    const prompts = buildGlobalAgentStarterPrompts(profile);
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain("日报整理");
    expect(prompts[2]).toContain("记住我的输出偏好");
  });

  it("adapts prompts using bound repository, local skills, recent files, and existing memories", () => {
    const profile = {
      id: "agent-2",
      name: "日报",
      description: "",
      draft: {
        skillBindings: [],
        memoryPolicy: { enabled: true, maxItems: 20, autoSaveVerified: true },
      },
    } as unknown as CollabAgentProfile;
    const prompts = buildGlobalAgentStarterPrompts(profile, {
      boundRepositoryName: "wise-tui",
      localSkills: [{ slug: "daily-brief", name: "中文日报生成" }],
      memoryCount: 3,
      recentFiles: [{ relativePath: "briefings/2026-11-22.md", name: "2026-11-22.md" }],
    });
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain("wise-tui");
    expect(prompts[1]).toContain("中文日报生成");
    expect(prompts[2]).not.toContain("记住我的输出偏好");
  });
});

describe("automation interval formatting and snapping", () => {
  it("formats minutes, hours, days, and mixed intervals cleanly", () => {
    expect(formatAutomationIntervalLabel(15)).toBe("每 15 分钟");
    expect(formatAutomationIntervalLabel(60)).toBe("每 1 小时");
    expect(formatAutomationIntervalLabel(90)).toBe("每 1 小时 30 分钟");
    expect(formatAutomationIntervalLabel(1440)).toBe("每 1 天");
    expect(formatAutomationIntervalLabel(2880)).toBe("每 2 天");
  });

  it("snaps cleanly to integer multiples when changing units", () => {
    expect(snapIntervalForUnitChange(15, 60)).toBe(60);
    expect(snapIntervalForUnitChange(120, 1440)).toBe(1440);
    expect(snapIntervalForUnitChange(2880, 60)).toBe(2880);
  });
});
