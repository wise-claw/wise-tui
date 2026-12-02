import { describe, expect, test } from "bun:test";
import type { BotBackgroundTask, BotRosterItem, CollabAgentGroup } from "../../types/collaboration";
import { computeBotActivityBadge } from "../../stores/botActivityBadgeStore";
import {
  buildBotDeliverableFollowupPrompt,
  buildBrowserPageCitePrompt,
  buildSaveReplyFilePath,
  engineDisplayBadge,
  extractBotPersonaSummary,
  extractMemoryDraftFromReply,
  filterBotRoster,
  filterBotTeams,
  formatBgTaskElapsed,
  formatRelativeBotTime,
  formatRoutineTriggerShort,
  indexTeamsByAgentId,
  partitionBackgroundTasks,
  partitionBotRoster,
  resolveInitialBotId,
  resolveInitialWorkbenchSelection,
  summarizeBotRosterStats,
} from "./botWorkbenchHelpers";

function makeRosterItem(overrides: Partial<BotRosterItem> & { id: string; name: string }): BotRosterItem {
  const { id, name, ...rest } = overrides;
  return {
    agent: {
      id,
      name,
      scope: "global",
      status: "enabled",
      activeRevision: 1,
      description: `${name} 描述`,
      avatarColor: "#f59e0b",
      assistantId: null,
      defaultOwnerProjectId: null,
      hasUnpublishedChanges: false,
      engineId: "claude",
      defaultMode: "execute",
      updatedAt: 1_700_000_000_000,
      bindings: [],
    },
    pinned: false,
    pinOrder: 0,
    avatarStyle: "pixel",
    roleBadge: "",
    boundRepositoryId: null,
    lastReadAt: 0,
    activeThreadCount: 1,
    runningTaskCount: 0,
    runningBgTaskCount: 0,
    pendingApprovalCount: 0,
    routineCount: 0,
    localSkillCount: 0,
    collaboratorCount: 1,
    latestActivityAt: 1_700_000_000_000,
    latestPreview: "就绪",
    hasUnread: false,
    ...rest,
  };
}

function makeBgTask(overrides: Partial<BotBackgroundTask> & { id: string; status: BotBackgroundTask["status"] }): BotBackgroundTask {
  return {
    parentAgentId: "agent-1",
    parentThreadId: "thr-1",
    parentRequirementId: null,
    title: "评审发布文档",
    prompt: "检查全部发布文档",
    workerAgentId: "agent-1",
    workerAgentName: "发布搭档",
    engineId: "claude",
    model: null,
    repositoryId: null,
    childRequirementId: "req-1",
    summary: "已检查 3 份文档，确认无误。",
    resultMarkdown: "# 评审报告\n全部 3 份文档通过检查。",
    deliverableFiles: ["docs/release.md"],
    deliveredAt: null,
    createdAt: 1_000_000,
    updatedAt: 1_065_000,
    ...overrides,
  };
}

describe("botWorkbenchHelpers", () => {
  test("partitions pinned vs regular bots and filters by status & search query", () => {
    const items = [
      makeRosterItem({
        id: "bot-launch",
        name: "发布搭档",
        pinned: true,
        runningBgTaskCount: 2,
        hasUnread: true,
        roleBadge: "发布编排",
      }),
      makeRosterItem({
        id: "bot-ops",
        name: "值守巡检",
        pinned: false,
        pendingApprovalCount: 1,
        hasUnread: true,
        latestPreview: "待审批 · 重启测试服务",
      }),
      makeRosterItem({
        id: "bot-writer",
        name: "写作搭档",
        pinned: false,
        latestPreview: "草稿已保存到 drafts/",
      }),
    ];

    const partitioned = partitionBotRoster(items);
    expect(partitioned.pinned.map((i) => i.agent.id)).toEqual(["bot-launch"]);
    expect(partitioned.regular.map((i) => i.agent.id)).toEqual(["bot-ops", "bot-writer"]);

    expect(filterBotRoster(items, { filter: "running" }).map((i) => i.agent.id)).toEqual(["bot-launch"]);
    expect(filterBotRoster(items, { filter: "approval" }).map((i) => i.agent.id)).toEqual(["bot-ops"]);
    expect(filterBotRoster(items, { filter: "unread" }).map((i) => i.agent.id)).toEqual(["bot-launch", "bot-ops"]);
    expect(filterBotRoster(items, { query: "drafts" }).map((i) => i.agent.id)).toEqual(["bot-writer"]);

    const stats = summarizeBotRosterStats(items);
    expect(stats).toEqual({ total: 3, running: 1, pendingApprovals: 1, unread: 2 });

    const badge = computeBotActivityBadge(items);
    expect(badge).toEqual({ pendingApprovals: 1, runningBgTasks: 2, runningTasks: 0, unreadBots: 2 });
  });

  test("resolves initial bot id deterministically with requested > current > first fallback", () => {
    const items = [
      makeRosterItem({ id: "bot-a", name: "A" }),
      makeRosterItem({ id: "bot-b", name: "B" }),
    ];
    expect(resolveInitialBotId(items, "bot-b", "bot-a")).toBe("bot-b");
    expect(resolveInitialBotId(items, "missing", "bot-b")).toBe("bot-b");
    expect(resolveInitialBotId(items, null, "missing")).toBe("bot-a");
    expect(resolveInitialBotId([], "bot-a", null)).toBeNull();
  });

  test("partitions background tasks into active, delivered, and failed/cancelled", () => {
    const tasks = [
      makeBgTask({ id: "bg-1", status: "running", engineId: "codex-rpc" }),
      makeBgTask({ id: "bg-2", status: "queued", engineId: "opencode" }),
      makeBgTask({ id: "bg-3", status: "completed", engineId: "claude" }),
      makeBgTask({ id: "bg-4", status: "failed", engineId: "antigravity" }),
      makeBgTask({ id: "bg-5", status: "cancelled", engineId: "cursor" }),
    ];
    const groups = partitionBackgroundTasks(tasks);
    expect(groups.active.map((t) => t.id)).toEqual(["bg-1", "bg-2"]);
    expect(groups.delivered.map((t) => t.id)).toEqual(["bg-3"]);
    expect(groups.failedOrCancelled.map((t) => t.id)).toEqual(["bg-4", "bg-5"]);
  });

  test("formats engine badges, elapsed durations, relative timestamps, and follow-up prompts", () => {
    expect(engineDisplayBadge("codex-rpc").label).toBe("Codex");
    expect(engineDisplayBadge("claude").label).toBe("Claude Code");
    expect(engineDisplayBadge("antigravity").label).toBe("Antigravity");

    expect(formatBgTaskElapsed(1_000_000, 1_045_000, "completed")).toBe("45s");
    expect(formatBgTaskElapsed(1_000_000, 1_125_000, "completed")).toBe("2m 5s");
    expect(formatBgTaskElapsed(1_000_000, 1_010_000, "running", 1_072_000)).toBe("1m 12s");

    const now = new Date(2026, 10, 23, 10, 30, 0).getTime();
    expect(formatRelativeBotTime(now - 20_000, now)).toBe("刚刚");
    expect(formatRelativeBotTime(now - 5 * 60_000, now)).toBe("5 分钟前");

    const prompt = buildBotDeliverableFollowupPrompt(
      makeBgTask({ id: "bg-3", status: "completed", engineId: "codex-rpc" }),
    );
    expect(prompt).toContain("评审发布文档");
    expect(prompt).toContain("Codex");
    expect(prompt).toContain("全部 3 份文档通过检查");
  });

  test("extracts persona summary, routine labels, save paths, browser citations, and memory drafts", () => {
    expect(
      extractBotPersonaSummary({
        description: "",
        draft: {
          soulMd: "# 身份\n\n你是团队的每日进度整理官，负责提炼关键产出与风险。\n\n# 规则\n- 简洁",
        } as never,
      }),
    ).toBe("你是团队的每日进度整理官，负责提炼关键产出与风险。");

    expect(
      formatRoutineTriggerShort({
        triggerKind: "cron",
        scheduleExpr: "0 18 * * 1-5",
        intervalMinutes: 60,
        eventName: "",
      }),
    ).toBe("工作日 18:00");
    expect(
      formatRoutineTriggerShort({
        triggerKind: "cron",
        scheduleExpr: "30 9 * * *",
        intervalMinutes: 60,
        eventName: "",
      }),
    ).toBe("每天 09:30");
    expect(
      formatRoutineTriggerShort({
        triggerKind: "webhook",
        scheduleExpr: "",
        intervalMinutes: 60,
        eventName: "",
      }),
    ).toBe("Webhook");

    const filePath = buildSaveReplyFilePath("2026 迭代/日报:整理", "日报", new Date(2026, 10, 23, 18, 5));
    expect(filePath).toBe("outputs/2026-11-23-1805-2026-迭代-日报-整理.md");

    expect(buildBrowserPageCitePrompt("https://example.com/pr/12", "PR #12")).toBe(
      "请参考我当前打开的网页「PR #12」（https://example.com/pr/12）：",
    );
    expect(buildBrowserPageCitePrompt("https://example.com/pr/12", "")).toBe(
      "请参考我当前打开的网页 https://example.com/pr/12：",
    );

    expect(
      extractMemoryDraftFromReply("### 日报规范\n- 结论先行，分三段输出\n- 风险项标明责任人\n- 第三行省略"),
    ).toBe("日报规范；结论先行，分三段输出");
  });

  test("filters bot teams, indexes reusable membership, and resolves unified bot/team selection", () => {
    const teamA: CollabAgentGroup = {
      id: "team-dev",
      name: "全流程研发团队",
      description: "需求到发布端到端协作",
      avatarColor: "#4f46e5",
      orgMode: "group",
      pinned: true,
      projectId: null,
      repositoryId: null,
      requirementId: "req-team-1",
      rowVersion: 1,
      scopeVersion: 1,
      maxAutoTurns: 32,
      updatedAt: 1_700_000_000_000,
      archivedAt: null,
      status: "active",
      runningMemberCount: 1,
      scope: {
        agentsMd: null,
        knowledgeRefs: [],
        skillsEnable: [],
        skillsDisable: [],
        mcpsEnable: [],
        mcpsDisable: [],
      },
      members: [
        {
          agentId: "bot-a",
          name: "需求架构搭档",
          status: "enabled",
          revision: 1,
          instanceId: "inst-1",
          taskState: "running",
          roleBadge: "需求架构",
        },
        {
          agentId: "bot-b",
          name: "开发实现搭档",
          status: "enabled",
          revision: 1,
          instanceId: "inst-2",
          taskState: null,
          roleBadge: "开发实现",
        },
      ],
    };
    const teamB: CollabAgentGroup = {
      ...teamA,
      id: "team-content",
      name: "内容增长小队",
      description: "写作与调研",
      runningMemberCount: 0,
      members: [
        {
          agentId: "bot-a",
          name: "需求架构搭档",
          status: "enabled",
          revision: 1,
          instanceId: "inst-3",
          taskState: null,
        },
      ],
    };

    expect(filterBotTeams([teamA, teamB], { filter: "running" }).map((t) => t.id)).toEqual(["team-dev"]);
    expect(filterBotTeams([teamA, teamB], { query: "开发实现" }).map((t) => t.id)).toEqual(["team-dev"]);

    const membership = indexTeamsByAgentId([teamA, teamB]);
    expect(membership.get("bot-a")?.map((t) => t.id)).toEqual(["team-dev", "team-content"]);
    expect(membership.get("bot-b")?.map((t) => t.id)).toEqual(["team-dev"]);

    const roster = [makeRosterItem({ id: "bot-a", name: "需求架构搭档" })];
    expect(
      resolveInitialWorkbenchSelection(roster, [teamA], null, { kind: "team", groupId: "team-dev" }),
    ).toEqual({ kind: "team", groupId: "team-dev" });
    expect(
      resolveInitialWorkbenchSelection(roster, [teamA], "bot-a", { kind: "team", groupId: "team-dev" }),
    ).toEqual({ kind: "bot", agentId: "bot-a" });
    expect(resolveInitialWorkbenchSelection([], [teamA], null, null)).toEqual({
      kind: "team",
      groupId: "team-dev",
    });
  });
});
