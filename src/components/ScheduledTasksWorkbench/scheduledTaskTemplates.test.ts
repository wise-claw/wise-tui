import { describe, expect, test } from "bun:test";
import type { UnifiedScheduledTask } from "../../services/unifiedScheduledTasks";
import {
  buildDuplicateDraft,
  filterDirectoryScheduledTasks,
  formatNextRunLabel,
  resolveTaskPauseReason,
  SCHEDULED_TASK_STARTER_TEMPLATES,
  summarizeDirectoryScheduledTasks,
} from "./scheduledTaskTemplates";

const sampleTasks: UnifiedScheduledTask[] = [
  {
    key: "k1",
    repositoryPath: "/repo/a",
    repositoryName: "alpha",
    task: {
      id: "t1",
      title: "每日巡检",
      cronExpression: "0 9 * * *",
      executionKind: "claude",
      contentMarkdown: "巡检代码",
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
      lastExecutedAt: 100,
      lastExecuteOk: true,
      lastExecuteKind: "ok",
    },
  },
  {
    key: "k2",
    repositoryPath: "/repo/b",
    repositoryName: "beta",
    task: {
      id: "t2",
      title: "测试脚本",
      cronExpression: "30 8 * * 1-5",
      executionKind: "script",
      contentMarkdown: "bun test",
      enabled: true,
      createdAt: 2,
      updatedAt: 2,
      lastExecutedAt: 200,
      lastExecuteOk: false,
      lastExecuteKind: "failed",
      lastExecuteMessage: "exit 1",
    },
  },
  {
    key: "k3",
    repositoryPath: "/repo/a",
    repositoryName: "alpha",
    task: {
      id: "t3",
      title: "停用任务",
      cronExpression: "0 18 * * 1-5",
      executionKind: "claude",
      contentMarkdown: "日报",
      enabled: false,
      createdAt: 3,
      updatedAt: 3,
    },
  },
];

describe("scheduledTaskTemplates helpers", () => {
  test("starter templates have valid cron expressions and non-empty prompts", () => {
    expect(SCHEDULED_TASK_STARTER_TEMPLATES.length).toBeGreaterThanOrEqual(4);
    for (const tpl of SCHEDULED_TASK_STARTER_TEMPLATES) {
      expect(tpl.title.trim().length).toBeGreaterThan(0);
      expect(tpl.contentMarkdown.trim().length).toBeGreaterThan(0);
      expect(formatNextRunLabel(tpl.cronExpression, null, new Date("2026-11-22T08:00:00+08:00"))).not.toBe("周期无效");
    }
  });

  test("resolves pause reasons across disabled, global, and repository pause", () => {
    expect(resolveTaskPauseReason(sampleTasks[2]!, { global: false, repositoryPaths: [] })).toBe("disabled");
    expect(resolveTaskPauseReason(sampleTasks[0]!, { global: true, repositoryPaths: [] })).toBe("global");
    expect(resolveTaskPauseReason(sampleTasks[1]!, { global: false, repositoryPaths: ["/repo/b"] })).toBe("repo");
    expect(resolveTaskPauseReason(sampleTasks[0]!, { global: false, repositoryPaths: ["/repo/b"] })).toBeNull();
  });

  test("filters tasks by status, execution kind, directory, and query", () => {
    const pause = { global: false, repositoryPaths: ["/repo/b"] };
    expect(
      filterDirectoryScheduledTasks(
        sampleTasks,
        { query: "", status: "enabled", kind: "all", repositoryPath: "all" },
        pause,
      ).map((item) => item.task.id),
    ).toEqual(["t1"]);

    expect(
      filterDirectoryScheduledTasks(
        sampleTasks,
        { query: "", status: "paused", kind: "all", repositoryPath: "all" },
        pause,
      ).map((item) => item.task.id),
    ).toEqual(["t2", "t3"]);

    expect(
      filterDirectoryScheduledTasks(
        sampleTasks,
        { query: "", status: "failed", kind: "script", repositoryPath: "/repo/b" },
        pause,
      ).map((item) => item.task.id),
    ).toEqual(["t2"]);

    expect(
      filterDirectoryScheduledTasks(
        sampleTasks,
        { query: "日报", status: "all", kind: "all", repositoryPath: "all" },
        pause,
      ).map((item) => item.task.id),
    ).toEqual(["t3"]);
  });

  test("summarizes active, paused, failed counts and earliest next run", () => {
    const summary = summarizeDirectoryScheduledTasks(
      sampleTasks,
      { global: false, repositoryPaths: [] },
      new Date("2026-11-22T08:00:00+08:00"),
    );
    expect(summary.total).toBe(3);
    expect(summary.active).toBe(2);
    expect(summary.paused).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.earliestNextRun?.title).toBe("每日巡检");
  });

  test("buildDuplicateDraft copies config with disabled status and suffix", () => {
    const dup = buildDuplicateDraft(sampleTasks[0]!.task);
    expect(dup.title).toBe("每日巡检（副本）");
    expect(dup.cronExpression).toBe("0 9 * * *");
    expect(dup.contentMarkdown).toBe("巡检代码");
    expect(dup.enabled).toBe(false);
  });
});
