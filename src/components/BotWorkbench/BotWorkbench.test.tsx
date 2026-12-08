import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App as AntdApp } from "antd";
import type { Repository } from "../../types";
import type { BotBackgroundTask, BotRosterItem, CollabAgentGroup } from "../../types/collaboration";
import { syncBotActivityBadgeFromRoster } from "../../stores/botActivityBadgeStore";
import { ActivityBar } from "../ActivityBar/ActivityBar";
import { BotAvatar } from "./BotAvatar";
import { BotRosterSidebar } from "./BotRosterSidebar";
import { BotTeamStage } from "./BotTeamStage";
import { BotFloatingHeader } from "./BotFloatingHeader";
import { BotBackgroundTaskCard } from "./BotBackgroundTaskCard";
import { BotBrowserPanel } from "./BotBrowserPanel";
import { BOT_AVATAR_STYLE_OPTIONS } from "./botWorkbenchHelpers";

const sampleRepo: Repository = {
  id: 1,
  name: "launch-project",
  path: "/repo/launch-project",
  repositoryType: "frontend",
  createdAt: "",
  updatedAt: "",
};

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
    roleBadge: name,
    boundRepositoryId: null,
    lastReadAt: 0,
    activeThreadCount: 1,
    runningTaskCount: 0,
    runningBgTaskCount: 0,
    pendingApprovalCount: 0,
    routineCount: 1,
    localSkillCount: 1,
    collaboratorCount: 2,
    latestActivityAt: 1_700_000_000_000,
    latestPreview: "就绪",
    hasUnread: false,
    ...rest,
  };
}

function makeBgTask(overrides: Partial<BotBackgroundTask>): BotBackgroundTask {
  return {
    id: "bgt-1",
    parentAgentId: "bot-launch",
    parentThreadId: "thr-1",
    parentRequirementId: null,
    title: "评审发布文档",
    prompt: "检查全部发布文档",
    workerAgentId: "bot-launch",
    workerAgentName: "发布搭档",
    engineId: "claude",
    model: null,
    repositoryId: 1,
    childRequirementId: "req-1",
    status: "completed",
    summary: "已检查 3 份文档，展开查看评审结果。",
    resultMarkdown: "### 评审结论\n- 已检查 3 份文档\n- `CHANGELOG.md` 一致",
    deliverableFiles: ["CHANGELOG.md"],
    deliveredAt: 1_700_000_060_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    ...overrides,
  };
}

describe("Bot Workbench UI components", () => {
  test("ActivityBar places Bot entry directly between chat and agents and surfaces pending approval badge", () => {
    const items = [
      makeRosterItem({ id: "bot-1", name: "发布搭档", pendingApprovalCount: 2, runningBgTaskCount: 1 }),
    ];
    syncBotActivityBadgeFromRoster(items);

    const html = renderToStaticMarkup(
      <ActivityBar
        viewMode={{ kind: "bot" }}
        sidebarCollapsed={false}
        onSelectChat={() => {}}
        onSelectBot={() => {}}
        onSelectAgents={() => {}}
        onSelectWorkflows={() => {}}
        onSelectScheduledTasks={() => {}}
        onSelectChannels={() => {}}
        onSelectWriting={() => {}}
        onSelectSettings={() => {}}
      />,
    );

    const chatIdx = html.indexOf('aria-label="工作台对话"');
    const botIdx = html.indexOf('aria-label="Bot 搭档（2 项待审批）"');
    const agentsIdx = html.indexOf('aria-label="智能体"');

    expect(chatIdx).toBeGreaterThan(-1);
    expect(botIdx).toBeGreaterThan(chatIdx);
    expect(agentsIdx).toBeGreaterThan(botIdx);
    expect(html).toContain("app-activity-bar__badge");
    expect(html).toContain(">2<");

    syncBotActivityBadgeFromRoster([]);
  });

  test("BotAvatar renders all 5 expressive SVG styles cleanly", () => {
    for (const opt of BOT_AVATAR_STYLE_OPTIONS) {
      const html = renderToStaticMarkup(<BotAvatar style={opt.value} color="#6366f1" size={36} />);
      expect(html).toContain("<svg");
      expect(html).toContain("#6366f1");
    }
  });

  test("BotRosterSidebar renders pinned grid, attention approval bar, regular rows, and bound workspace footer", () => {
    const roster = [
      makeRosterItem({
        id: "bot-launch",
        name: "发布搭档",
        pinned: true,
        runningBgTaskCount: 1,
        boundRepositoryId: 1,
      }),
      makeRosterItem({
        id: "bot-ops",
        name: "值守巡检",
        pinned: false,
        pendingApprovalCount: 1,
        hasUnread: true,
        latestPreview: "待审批 · 推送热修",
      }),
    ];

    const html = renderToStaticMarkup(
      <AntdApp>
        <BotRosterSidebar
          roster={roster}
          selectedBotId="bot-launch"
          repositories={[sampleRepo]}
          loading={false}
          onSelectBot={() => {}}
          onCreateNew={() => {}}
          onOpenTemplates={() => {}}
          onImportBlueprint={() => {}}
          onConfigureBot={() => {}}
          onShareBot={() => {}}
          onRefresh={() => {}}
        />
      </AntdApp>,
    );

    expect(html).toContain("新建 Bot");
    expect(html).toContain("1 项操作等待你确认（值守巡检）");
    expect(html).toContain("发布搭档");
    expect(html).toContain("bot-roster-pinned-grid");
    expect(html).toContain("取消置顶 发布搭档");
    expect(html).toContain("值守巡检");
    expect(html).toContain("launch-project");
  });

  test("BotRosterSidebar single bot rows show execution environment and optional bound directory instead of preview text", () => {
    const roster = [
      makeRosterItem({
        id: "bot-coord",
        name: "总管协调员",
        latestPreview: "作为总入口接收复杂目标，拆解行动计划",
        boundRepositoryId: null,
      }),
      {
        ...makeRosterItem({
          id: "bot-dev",
          name: "开发实现搭档",
          latestPreview: "承接需求 Spec 与 Issue",
          boundRepositoryId: 1,
        }),
        agent: {
          ...makeRosterItem({ id: "bot-dev", name: "开发实现搭档" }).agent,
          engineId: "codex-rpc",
        },
      },
    ];

    const html = renderToStaticMarkup(
      <AntdApp>
        <BotRosterSidebar
          roster={roster}
          selectedBotId="bot-coord"
          repositories={[sampleRepo]}
          loading={false}
          onSelectBot={() => {}}
          onCreateNew={() => {}}
          onOpenTemplates={() => {}}
          onImportBlueprint={() => {}}
          onConfigureBot={() => {}}
          onShareBot={() => {}}
          onRefresh={() => {}}
        />
      </AntdApp>,
    );

    expect(html).not.toContain("作为总入口接收复杂目标");
    expect(html).not.toContain("承接需求 Spec 与 Issue");
    expect(html).not.toContain("bot-roster-row__preview");
    expect(html).toContain("bot-roster-row__meta");
    expect(html).toContain("Claude Code");
    expect(html).toContain("Codex");
    expect(html).toContain("launch-project");
  });

  test("BotRosterSidebar empty state renders tonal secondary CTA and numbered 3-step guide", () => {
    const html = renderToStaticMarkup(
      <AntdApp>
        <BotRosterSidebar
          roster={[]}
          selectedBotId={null}
          repositories={[]}
          loading={false}
          onSelectBot={() => {}}
          onCreateNew={() => {}}
          onOpenTemplates={() => {}}
          onImportBlueprint={() => {}}
          onConfigureBot={() => {}}
          onShareBot={() => {}}
          onRefresh={() => {}}
        />
      </AntdApp>,
    );

    expect(html).toContain("还没有 Bot 搭档");
    expect(html).toContain("bot-roster-sidebar__empty-btn--tonal");
    expect(html).toContain("bot-roster-sidebar__empty-steps");
    expect(html).toContain("3 步开启");
    expect(html).toContain("创建并选择 Bot 后可关联本地项目目录");
  });

  test("BotRosterSidebar renders Team Bot rows alongside Single Bots without nested member expansion", () => {
    const roster = [
      makeRosterItem({ id: "bot-arch", name: "需求架构搭档", roleBadge: "需求架构" }),
      makeRosterItem({ id: "bot-dev", name: "开发实现搭档", roleBadge: "开发实现" }),
    ];
    const teams: CollabAgentGroup[] = [
      {
        id: "team-1",
        name: "全流程研发团队",
        description: "端到端研发协作",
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
            agentId: "bot-arch",
            name: "需求架构搭档",
            status: "enabled",
            revision: 1,
            instanceId: "inst-arch",
            taskState: "running",
            roleBadge: "需求架构",
            scope: "global",
          },
          {
            agentId: "bot-dev",
            name: "开发实现搭档",
            status: "enabled",
            revision: 1,
            instanceId: "inst-dev",
            taskState: null,
            roleBadge: "开发实现",
            scope: "global",
          },
        ],
      },
    ];

    const html = renderToStaticMarkup(
      <AntdApp>
        <BotRosterSidebar
          roster={roster}
          teams={teams}
          selectedBotId={null}
          selectedTeamId="team-1"
          repositories={[sampleRepo]}
          loading={false}
          onSelectBot={() => {}}
          onSelectTeam={() => {}}
          onCreateNew={() => {}}
          onCreateTeam={() => {}}
          onOpenTemplates={() => {}}
          onImportBlueprint={() => {}}
          onConfigureBot={() => {}}
          onShareBot={() => {}}
          onRefresh={() => {}}
        />
      </AntdApp>,
    );

    expect(html).toContain("团队 Bot");
    expect(html).toContain("单个 Bot");
    expect(html).toContain("全流程研发团队");
    expect(html).toContain("2人");
    expect(html).not.toContain("bot-roster-team-row__toggle");
    expect(html).not.toContain("bot-roster-team-members");
    expect(html).toContain("需求架构搭档");
    expect(html).toContain("开发实现搭档");
    expect(html).toContain("团队全局空间");
  });

  test("BotFloatingHeader renders avatar, live background task pill, and streamlined action bar", () => {
    const item = makeRosterItem({
      id: "bot-launch",
      name: "发布搭档",
      runningBgTaskCount: 2,
      collaboratorCount: 2,
    });

    const liveHtml = renderToStaticMarkup(
      <BotFloatingHeader
        rosterItem={item}
        agent={null}
        activeThread={null}
        rosterOpen={true}
        threadsOpen={false}
        inspectorTab={null}
        runningBgCount={2}
        pendingApprovalCount={0}
        isForegroundActive={false}
        boundRepositoryName="launch-project"
        onToggleRoster={() => {}}
        onToggleThreads={() => {}}
        onToggleInspector={() => {}}
        onDispatchBackgroundTask={() => {}}
        onOpenTaskBrief={() => {}}
        onOpenBrowser={() => {}}
        onOpenShare={() => {}}
        onOpenSettings={() => {}}
        onChangeAvatarStyle={() => {}}
        onChangeAvatarColor={() => {}}
        onProactiveCheckIn={() => {}}
      />,
    );

    expect(liveHtml).toContain("发布搭档");
    expect(liveHtml).toContain("bot-studio-topbar__avatar");
    expect(liveHtml).toContain("bot-floating-pill--live");
    expect(liveHtml).toContain("2 个后台任务");
    expect(liveHtml).toContain("更多 Bot 能力");

    const idleHtml = renderToStaticMarkup(
      <BotFloatingHeader
        rosterItem={item}
        agent={null}
        activeThread={null}
        rosterOpen={true}
        threadsOpen={false}
        inspectorTab={null}
        runningBgCount={0}
        pendingApprovalCount={0}
        isForegroundActive={false}
        boundRepositoryName="launch-project"
        onToggleRoster={() => {}}
        onToggleThreads={() => {}}
        onToggleInspector={() => {}}
        onDispatchBackgroundTask={() => {}}
        onOpenTaskBrief={() => {}}
        onOpenBrowser={() => {}}
        onOpenShare={() => {}}
        onOpenSettings={() => {}}
        onChangeAvatarStyle={() => {}}
        onChangeAvatarColor={() => {}}
        onProactiveCheckIn={() => {}}
      />,
    );

    expect(idleHtml).toContain("bot-floating-pill--idle");
    expect(idleHtml).toContain("就绪");
  });

  test("BotBackgroundTaskCard renders Ekko-style completed deliverable card and compact live running line", () => {
    const completedHtml = renderToStaticMarkup(
      <AntdApp>
        <BotBackgroundTaskCard task={makeBgTask({ status: "completed", engineId: "claude" })} />
      </AntdApp>,
    );
    expect(completedHtml).toContain("成果已回传 · Claude Code");
    expect(completedHtml).toContain("评审发布文档");
    expect(completedHtml).toContain("已完成");
    expect(completedHtml).toContain("已检查 3 份文档，展开查看评审结果。");

    const runningHtml = renderToStaticMarkup(
      <AntdApp>
        <BotBackgroundTaskCard
          compact
          task={makeBgTask({
            id: "bgt-2",
            status: "running",
            engineId: "codex-rpc",
            title: "整理发布清单",
          })}
        />
      </AntdApp>,
    );
    expect(runningHtml).toContain("Codex");
    expect(runningHtml).toContain("仍在后台处理：");
    expect(runningHtml).toContain("整理发布清单");
    expect(runningHtml).toContain("调整方向");
  });

  test("BotBrowserPanel exposes one-click cite-page action when viewing an active web URL", () => {
    const html = renderToStaticMarkup(
      <AntdApp>
        <BotBrowserPanel
          tabs={[
            {
              key: "bot-web:tab-1",
              state: {
                id: "tab-1",
                initialUrl: "https://example.com/report",
                url: "https://example.com/report",
                title: "季度总结",
                loading: false,
                canGoBack: false,
                canGoForward: false,
                zoom: 1,
                error: null,
              },
            },
          ]}
          activeKey="bot-web:tab-1"
          visible={true}
          onSelectTab={() => {}}
          onNewTab={() => {}}
          onOpenUrl={() => {}}
          onCloseTab={() => {}}
          onUpdateTab={() => {}}
          onCiteCurrentPage={() => {}}
          onClose={() => {}}
        />
      </AntdApp>,
    );
    expect(html).toContain("引用网页");
    expect(html).toContain("季度总结");
  });

  test("BotTeamStage renders leader roster bar in lead mode and one-click lead setup in group mode", () => {
    const roster = [
      makeRosterItem({ id: "bot-lead", name: "总管协调员", roleBadge: "总管协调" }),
      makeRosterItem({ id: "bot-dev", name: "开发实现搭档", roleBadge: "开发实现" }),
    ];
    const baseTeam: CollabAgentGroup = {
      id: "team-lead-1",
      name: "全流程研发团队",
      description: "总管统领主持端到端研发",
      avatarColor: "#4f46e5",
      orgMode: "lead",
      leadAgentId: "bot-lead",
      pinned: true,
      projectId: null,
      repositoryId: null,
      requirementId: "req-team-lead-1",
      rowVersion: 1,
      scopeVersion: 1,
      maxAutoTurns: 32,
      updatedAt: 1_700_000_000_000,
      archivedAt: null,
      status: "active",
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
          agentId: "bot-lead",
          name: "总管协调员",
          status: "enabled",
          revision: 1,
          instanceId: "inst-lead",
          taskState: null,
          roleBadge: "总管协调",
          scope: "global",
        },
        {
          agentId: "bot-dev",
          name: "开发实现搭档",
          status: "enabled",
          revision: 1,
          instanceId: "inst-dev",
          taskState: null,
          roleBadge: "开发实现",
          scope: "global",
        },
      ],
    };

    const leadHtml = renderToStaticMarkup(
      <AntdApp>
        <BotTeamStage
          group={baseTeam}
          roster={roster}
          allAgents={roster.map((r) => r.agent)}
          repositories={[sampleRepo]}
          rosterOpen={true}
          onToggleRoster={() => {}}
          onOpenBot={() => {}}
          onConfigureBot={() => {}}
          onTeamsChanged={() => {}}
          onTeamArchived={() => {}}
        />
      </AntdApp>,
    );
    expect(leadHtml).toContain("统领主持");
    expect(leadHtml).toContain("总管协调员");
    expect(leadHtml).toContain("请统领梳理");
    expect(leadHtml).toContain("bot-team-roster-pill--lead");

    const groupHtml = renderToStaticMarkup(
      <AntdApp>
        <BotTeamStage
          group={{ ...baseTeam, orgMode: "group", leadAgentId: null }}
          roster={roster}
          allAgents={roster.map((r) => r.agent)}
          repositories={[sampleRepo]}
          rosterOpen={true}
          onToggleRoster={() => {}}
          onOpenBot={() => {}}
          onConfigureBot={() => {}}
          onTeamsChanged={() => {}}
          onTeamArchived={() => {}}
        />
      </AntdApp>,
    );
    expect(groupHtml).toContain("暂无团队统领与主持");
    expect(groupHtml).toContain("一键配置「总管协调员」为统领");
    expect(groupHtml).toContain("指定现有成员");

    const hybridTeamHtml = renderToStaticMarkup(
      <AntdApp>
        <BotTeamStage
          group={{
            ...baseTeam,
            members: [
              ...baseTeam.members,
              {
                agentId: "repo-album",
                name: "album 仓库智能体",
                status: "enabled",
                revision: 1,
                instanceId: "inst-album",
                taskState: null,
                roleBadge: "album 仓库",
                scope: "repository",
                boundRepositoryId: 99,
                boundRepositoryName: "album",
                engineId: "codex-rpc",
              },
            ],
          }}
          roster={roster}
          allAgents={roster.map((r) => r.agent)}
          repositories={[
            sampleRepo,
            { ...sampleRepo, id: 99, name: "album", path: "/tmp/album" },
          ]}
          rosterOpen={true}
          onToggleRoster={() => {}}
          onOpenBot={() => {}}
          onConfigureBot={() => {}}
          onTeamsChanged={() => {}}
          onTeamArchived={() => {}}
        />
      </AntdApp>,
    );
    expect(hybridTeamHtml).toContain("album 仓库智能体");
    expect(hybridTeamHtml).toContain("团队 Bot · 3 人");
  });
});
