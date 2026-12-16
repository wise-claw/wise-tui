import { describe, expect, test } from "bun:test";
import { formatChordForDisplay } from "../../utils/atMentionShortcutChord";
import {
  buildFloatingRepositoryMoreMenuItems,
  buildProjectMoreMenuItems,
  buildProjectRepositoryMoreMenuItems,
} from "./sidebarMoreMenuItems";

type MenuItems = ReturnType<typeof buildProjectRepositoryMoreMenuItems>;

function menuLabels(items: MenuItems): string[] {
  const labels: string[] = [];
  for (const item of items ?? []) {
    if (!item || typeof item !== "object") continue;
    if ("type" in item && item.type === "divider") continue;
    if ("label" in item && typeof item.label === "string") labels.push(item.label);
    if ("children" in item && Array.isArray(item.children)) {
      for (const child of item.children) {
        if (child && typeof child === "object" && "label" in child && typeof child.label === "string") {
          labels.push(child.label);
        }
      }
    }
  }
  return labels;
}

function dividerCount(items: MenuItems): number {
  return (items ?? []).filter(
    (item) => item && typeof item === "object" && "type" in item && item.type === "divider",
  ).length;
}

test("repository menus display the directory shortcut beside the existing Finder action", () => {
  const directoryShortcut = "Mod+Shift+KeyD";
  for (const items of [
    buildFloatingRepositoryMoreMenuItems({ joinableProjects: [], directoryShortcut }),
    buildProjectRepositoryMoreMenuItems({ directoryShortcut }),
  ]) {
    expect(items?.find((item) => item?.key === "finder")).toMatchObject({
      label: "打开目录",
      extra: formatChordForDisplay(directoryShortcut),
    });
  }
  const unbound = buildFloatingRepositoryMoreMenuItems({ joinableProjects: [] });
  expect(unbound?.find((item) => item?.key === "finder")?.extra).toBeUndefined();
});

describe("buildProjectMoreMenuItems", () => {
  test("includes preferred editor open action when handler is available", () => {
    const labels = menuLabels(
      buildProjectMoreMenuItems({
        isPinned: false,
        onOpenProjectInEditor: true,
      }),
    );
    expect(labels.some((label) => label.startsWith("在 ") && label.endsWith(" 中打开"))).toBe(true);
    expect(labels).toContain("配置打开方式");
  });

  test("project editor label reflects scoped open app", () => {
    const labels = menuLabels(
      buildProjectMoreMenuItems({
        isPinned: false,
        onOpenProjectInEditor: true,
        projectOpenAppId: "intellij",
      }),
    );
    expect(labels).toContain("在 IntelliJ IDEA 中打开");
  });

  test("separates workspace sections with dividers instead of group titles", () => {
    const items = buildProjectMoreMenuItems({
      isPinned: false,
      trellisEnabled: true,
      onAddRepositoryToProject: true,
      onOpenProjectDirectory: true,
      onOpenProjectInEditor: true,
      onOpenProjectInTerminal: true,
      onConfigureSddMode: true,
      onNewPaneSession: true,
      onOpenScheduledTasksForProject: true,
      onOpenExecutableTasksForProject: true,
      onReconcileProject: true,
    });
    const labels = menuLabels(items);
    expect(labels.some((label) => label.startsWith("["))).toBe(false);
    expect(dividerCount(items)).toBeGreaterThan(0);
    expect(labels).toContain("删除工作区");
    expect(labels).not.toContain("添加待办事项");
  });
});

describe("buildProjectRepositoryMoreMenuItems", () => {
  test("hides icon badge / requirements / executable-tasks menu entries", () => {
    const labels = menuLabels(
      buildProjectRepositoryMoreMenuItems({
        trellisEnabled: true,
        onConfigureRepositoryIconBadge: true,
        onOpenRequirements: true,
        onOpenExecutableTasks: true,
        onOpenScheduledTasks: true,
      }),
    );
    expect(labels).not.toContain("配置角标");
    expect(labels).not.toContain("仓库需求");
    expect(labels).not.toContain("可执行任务");
    expect(labels).toContain("定时任务");
  });

  test("separates repository sections with dividers instead of group titles", () => {
    const items = buildProjectRepositoryMoreMenuItems({
      trellisEnabled: true,
      onConfigureSddMode: true,
      onMainSessionRun: true,
      onNewPaneSession: true,
      onOpenScheduledTasks: true,
      onOpenRequirements: true,
      onOpenExecutableTasks: true,
      onOpenRepositoryInTerminal: true,
    });
    const labels = menuLabels(items);
    expect(labels.some((label) => label.startsWith("["))).toBe(false);
    expect(dividerCount(items)).toBeGreaterThan(0);
    expect(labels).toContain("移出工作区");
    expect(labels).not.toContain("添加待办事项");
    expect(labels).not.toContain("配置角标");
    expect(labels).not.toContain("仓库需求");
    expect(labels).not.toContain("可执行任务");
  });

  test("collaboration entries sit at the top of a workspace repository menu", () => {
    const labels = menuLabels(
      buildProjectRepositoryMoreMenuItems({
        onOpenCollabAgents: true,
        repositoryOpenAppId: "cursor",
      }),
    );
    expect(labels[0]).toBe("添加仓库智能体");
    expect(labels).toContain("项目协作与共享…");
  });

  test("repository editor label reflects scoped open app", () => {
    const labels = menuLabels(
      buildProjectRepositoryMoreMenuItems({
        repositoryOpenAppId: "cursor",
      }),
    );
    expect(labels).toContain("在 Cursor 中打开");
    expect(labels).toContain("配置打开方式");
  });

  test("includes run control even when chat quick action is hidden in multi-repo workspace", () => {
    const labels = menuLabels(
      buildProjectRepositoryMoreMenuItems({
        onConfigureSddMode: true,
        onMainSessionRun: true,
        runCommandRunning: false,
      }),
    );
    expect(labels).toContain("运行");
  });

  test("run submenu includes configure, start, and stop", () => {
    const labels = menuLabels(
      buildProjectRepositoryMoreMenuItems({
        onMainSessionRun: true,
        runCommandRunning: false,
      }),
    );
    expect(labels).toContain("运行");
    expect(labels).toContain("配置");
    expect(labels).toContain("启动");
    expect(labels).toContain("停止");
  });

  test("run submenu still present when main session is running", () => {
    const labels = menuLabels(
      buildProjectRepositoryMoreMenuItems({
        onMainSessionRun: true,
        runCommandRunning: true,
      }),
    );
    expect(labels).toContain("运行");
    expect(labels).toContain("停止");
    expect(labels).not.toContain("停止运行");
  });

  test("run submenu includes row pin toggle", () => {
    const offLabels = menuLabels(
      buildProjectRepositoryMoreMenuItems({
        onMainSessionRun: true,
        runRowPinned: false,
      }),
    );
    expect(offLabels).toContain("仓库行显示运行按钮");

    const onLabels = menuLabels(
      buildProjectRepositoryMoreMenuItems({
        onMainSessionRun: true,
        runRowPinned: true,
      }),
    );
    expect(onLabels).toContain("✓ 仓库行显示运行按钮");
  });

  test("includes Harness evolution entry, enabled state, and pending review count", () => {
    const baseLabels = menuLabels(
      buildProjectRepositoryMoreMenuItems({
        onOpenHarnessEvolution: true,
      }),
    );
    expect(baseLabels).toContain("仓库 Harness 进化");

    const enabledLabels = menuLabels(
      buildProjectRepositoryMoreMenuItems({
        onOpenHarnessEvolution: true,
        harnessEvolutionEnabled: true,
      }),
    );
    expect(enabledLabels).toContain("✓ 仓库 Harness 进化 · 已开启");

    const badgeLabels = menuLabels(
      buildProjectRepositoryMoreMenuItems({
        onOpenHarnessEvolution: true,
        harnessEvolutionEnabled: true,
        harnessPendingReviewCount: 3,
      }),
    );
    expect(badgeLabels).toContain("✓ 仓库 Harness 进化 · 已开启（+3 待审）");
  });
});

describe("buildFloatingRepositoryMoreMenuItems", () => {
  test("includes membership actions for standalone repositories", () => {
    const labels = menuLabels(
      buildFloatingRepositoryMoreMenuItems({
        joinableProjects: [{ id: "p1", name: "eco", repositoryIds: [] } as never],
        trellisEnabled: true,
        onConfigureRepositoryIconBadge: true,
        onOpenRequirements: true,
        onOpenExecutableTasks: true,
        onPromoteToNewProject: true,
        onJoinExistingProject: true,
        onHide: true,
      }),
    );
    expect(labels).toContain("升格为工作区…");
    expect(labels).toContain("添加群组");
    expect(labels).toContain("加入工作区");
    expect(labels).not.toContain("隐藏");
    expect(labels).toContain("移除仓库");
    expect(labels).not.toContain("添加待办事项");
    expect(labels).not.toContain("配置角标");
    expect(labels).not.toContain("仓库需求");
    expect(labels).not.toContain("可执行任务");
  });

  test("standalone repository menu omits the removed shortcuts", () => {
    const labels = menuLabels(buildFloatingRepositoryMoreMenuItems({
      joinableProjects: [], onNewPaneSession: true, onOpenSplitSession: true,
      onConfigureSddMode: true, onOpenRepositoryInTerminal: true, onHide: true,
    }));
    for (const label of ["新建会话", "分屏打开会话", "配置 Claude 插件", "隐藏"]) {
      expect(labels).not.toContain(label);
    }
    expect(labels.some((label) => label.startsWith("在 ") && label.endsWith(" 中打开"))).toBe(false);
    expect(labels).toContain("打开目录");
    expect(labels).toContain("配置打开方式");
    expect(labels).toContain("移除仓库");
  });

  test("omits hide when handler is missing", () => {
    const labels = menuLabels(
      buildFloatingRepositoryMoreMenuItems({
        joinableProjects: [],
      }),
    );
    expect(labels).not.toContain("隐藏");
    expect(labels).toContain("移除仓库");
  });

  test("includes rename and rebind actions when handlers are present", () => {
    const labels = menuLabels(
      buildFloatingRepositoryMoreMenuItems({
        joinableProjects: [],
        onRenameRepository: true,
        onRebindRepositoryPath: true,
      }),
    );
    expect(labels).toContain("重命名");
    expect(labels).toContain("重新绑定目录…");
  });

  test("omits rename and rebind when handlers are missing", () => {
    const labels = menuLabels(
      buildFloatingRepositoryMoreMenuItems({
        joinableProjects: [],
      }),
    );
    expect(labels).not.toContain("重命名");
    expect(labels).not.toContain("重新绑定目录…");
  });

  test("includes Harness evolution entry for standalone repositories when enabled", () => {
    const labels = menuLabels(
      buildFloatingRepositoryMoreMenuItems({
        joinableProjects: [],
        onOpenHarnessEvolution: true,
        harnessEvolutionEnabled: true,
        harnessPendingReviewCount: 2,
      }),
    );
    expect(labels).toContain("✓ 仓库 Harness 进化 · 已开启（+2 待审）");
  });

  test("includes terminal pre-exec configuration entry when enabled on macOS", () => {
    const originalNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { platform: "MacIntel" },
    });
    try {
      const floatingLabels = menuLabels(
        buildFloatingRepositoryMoreMenuItems({
          joinableProjects: [],
          onConfigureTerminalPreExec: true,
        }),
      );
      expect(floatingLabels).toContain("配置终端预执行命令");

      const projectRepoLabels = menuLabels(
        buildProjectRepositoryMoreMenuItems({
          onConfigureTerminalPreExec: true,
        }),
      );
      expect(projectRepoLabels).toContain("配置终端预执行命令");
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: originalNavigator,
      });
    }
  });
});
