import { beforeEach, expect, mock, test } from "bun:test";
import type { RepositoryScheduledClaudeTask } from "../types";
const database = new Map<string, string>();
mock.module("./appSettingsStore", () => ({
  getAppSettingJson: async (key: string) => database.has(key) ? JSON.parse(database.get(key)!) : null,
  setAppSettingJson: async (key: string, value: unknown) => { database.set(key, JSON.stringify(value)); },
}));
const { readRepositoryScheduledClaudeTasks, writeRepositoryScheduledClaudeTasks, patchRepositoryScheduledClaudeTask, initialLastScheduledSlotForCron } = await import("./repositoryScheduledClaudeTasksStore");
const task: RepositoryScheduledClaudeTask = { id: "job", title: "巡检", cronExpression: "0 9 * * *", contentMarkdown: "检查项目", employeeId: null, enabled: true, createdAt: 100, updatedAt: 100 };
beforeEach(() => database.clear());
test("execution environment and model survive serialization for every supported environment", async () => {
  for (const executionEngine of ["claude", "codex", "codex-rpc", "cursor", "deepseek", "gemini", "opencode", "qoder"] as const) {
    const original = { ...task, executionEngine, model: "provider/model-id" };
    await writeRepositoryScheduledClaudeTasks("/project", [original]);
    expect(await readRepositoryScheduledClaudeTasks("/project")).toEqual([original]);
  }
});
test("legacy tasks without runtime fields remain readable", async () => {
  await writeRepositoryScheduledClaudeTasks("/project", [task]);
  expect(await readRepositoryScheduledClaudeTasks("/project")).toEqual([task]);
});
test("recording run results preserves runtime configuration and sibling tasks", async () => {
  await writeRepositoryScheduledClaudeTasks("/project", [{ ...task, executionEngine: "codex-rpc", model: "test-model" }, { ...task, id: "sibling" }]);
  await patchRepositoryScheduledClaudeTask("/project", task.id, { lastExecuteKind: "ok", lastExecutedAt: 1234 });
  const result = await readRepositoryScheduledClaudeTasks("/project");
  expect(result[0]).toMatchObject({ executionEngine: "codex-rpc", model: "test-model", createdAt: 100, lastExecuteKind: "ok", lastExecutedAt: 1234 });
  expect(result[1]).toEqual({ ...task, id: "sibling" });
});
test("task IDs are scoped to their execution directories", async () => {
  await writeRepositoryScheduledClaudeTasks("/a", [task]); await writeRepositoryScheduledClaudeTasks("/b", [task]);
  await patchRepositoryScheduledClaudeTask("/a", task.id, { enabled: false });
  expect((await readRepositoryScheduledClaudeTasks("/a"))[0]!.enabled).toBe(false);
  expect((await readRepositoryScheduledClaudeTasks("/b"))[0]!.enabled).toBe(true);
});
test("new tasks align their slot to the creation time instead of immediately running old periods", () => {
  const now = new Date("2026-10-26T10:30:00+08:00").getTime();
  expect(initialLastScheduledSlotForCron("* * * * *", now)).toBeLessThanOrEqual(now);
  expect(initialLastScheduledSlotForCron("invalid", now)).toBeUndefined();
});
