import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ScheduledTasksWorkbench } from "./ScheduledTasksWorkbench";

mock.module("../../services/repositoryScheduledClaudeTasksStore", () => ({
  initialLastScheduledSlotForCron: () => 0,
  patchRepositoryScheduledClaudeTask: mock(async () => []),
  writeRepositoryScheduledClaudeTasks: mock(async () => undefined),
  readRepositoryScheduledClaudeTasks: mock(async () => []),
}));

mock.module("../../services/automationPauseStore", () => ({
  useAutomationPause: () => ({ global: false, repositoryPaths: [] }),
  hydrateAutomationPause: async () => ({ global: false, repositoryPaths: [] }),
  setGlobalAutomationPause: async () => ({ global: false, repositoryPaths: [] }),
  setRepositoryAutomationPause: async () => ({ global: false, repositoryPaths: [] }),
}));

mock.module("../../services/collaboration/agentAutomations", () => ({
  listAgentAutomations: async () => [],
  saveAgentAutomation: async () => ({}),
  deleteAgentAutomation: async () => undefined,
  runAgentAutomation: async () => null,
  listAgentAutomationRuns: async () => [],
  rotateAgentAutomationWebhook: async () => ({}),
  getWebhookBridgeInfo: async () => ({ baseUrl: null }),
  emitAgentEvent: async () => undefined,
}));

mock.module("../../services/collaboration", () => ({
  formatCollabError: (e: unknown) => String(e),
  listCollabAgents: async () => [],
  newCollabRequestId: () => "req-1",
  onCollabChanged: async () => () => {},
  attemptStateLabel: () => ({ label: "运行中", tone: "processing" }),
  COLLAB_GLOBAL_LIMIT_MAX: 10,
  COLLAB_GLOBAL_LIMIT_MIN: 1,
  controlCollabRequirement: async () => undefined,
  getCollabBridgeStatus: async () => null,
  getCollabTaskDetail: async () => ({}),
  hydrateCollabAutomationSettings: async () => undefined,
  isCollabStopOverdue: () => false,
  listActiveCollabAttempts: async () => [],
  listCollabRequirements: async () => [],
  listPendingCollabRuntimeStops: async () => [],
  requestCollabStop: async () => undefined,
  requirementProgress: () => 0,
  requirementStatusLabel: () => ({ label: "进行中", tone: "processing" }),
  updateCollabAutomationSettings: async () => undefined,
  useCollabAutomationSettings: () => ({ paused: false, globalLimit: 2, stopReminderMinutes: 15 }),
}));

const repository = {
  id: 1,
  name: "wise-tui",
  path: "/repo/wise-tui",
  repositoryType: "frontend" as const,
  createdAt: "",
  updatedAt: "",
};

describe("ScheduledTasksWorkbench", () => {
  test("renders header controls, three capability tabs, and starter templates when empty", () => {
    const html = renderToStaticMarkup(
      <ScheduledTasksWorkbench
        repositories={[repository]}
        activeRepositoryId={repository.id}
      />,
    );

    expect(html).toContain("定时任务");
    expect(html).toContain("全局暂停");
    expect(html).toContain("新建定时任务");
    expect(html).toContain("快速新建定时任务");
    expect(html).toContain("目录定时任务");
    expect(html).toContain("智能体自动化");
    expect(html).toContain("调度与运行控制");
    expect(html).toContain("每日代码巡检");
    expect(html).toContain("工作日日报汇总");
    expect(html).toContain("一键创建");
    // 无任务时不渲染冗余的筛选工具栏
    expect(html).not.toContain("全部方式");
  });
});
