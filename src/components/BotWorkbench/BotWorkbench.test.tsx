import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App as AntdApp } from "antd";
import type { Repository } from "../../types";
import type { BotBackgroundTask, BotRosterItem } from "../../types/collaboration";
import { syncBotActivityBadgeFromRoster } from "../../stores/botActivityBadgeStore";
import { ActivityBar } from "../ActivityBar/ActivityBar";
import { BotAvatar } from "./BotAvatar";
import { BotRosterSidebar } from "./BotRosterSidebar";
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

    expect(html).toContain("新建 Bot 角色");
    expect(html).toContain("1 项操作等待你确认（值守巡检）");
    expect(html).toContain("发布搭档");
    expect(html).toContain("bot-roster-pinned-grid");
    expect(html).toContain("取消置顶 发布搭档");
    expect(html).toContain("值守巡检");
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

  test("BotFloatingHeader renders BOT tag, centered floating pill with background task count, and Share button", () => {
    const item = makeRosterItem({
      id: "bot-launch",
      name: "发布搭档",
      runningBgTaskCount: 2,
      collaboratorCount: 2,
    });

    const html = renderToStaticMarkup(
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

    expect(html).toContain("发布搭档");
    expect(html).toContain("BOT");
    expect(html).toContain("2 个后台任务");
    expect(html).toContain("分享");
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
});
