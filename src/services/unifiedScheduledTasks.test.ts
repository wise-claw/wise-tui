import { beforeEach, expect, mock, test } from "bun:test";
import type { Repository, RepositoryScheduledClaudeTask } from "../types";

const database = new Map<string, RepositoryScheduledClaudeTask[]>();
const read = mock(async (path: string) => database.get(path) ?? []);
const write = mock(async (path: string, tasks: RepositoryScheduledClaudeTask[]) => { database.set(path, tasks); });
const patch = mock(async (path: string, id: string, changes: Partial<RepositoryScheduledClaudeTask>) => {
  const next = (database.get(path) ?? []).map(task => task.id === id ? { ...task, ...changes } : task);
  database.set(path, next);
  return next;
});
mock.module("./repositoryScheduledClaudeTasksStore", () => ({
  readRepositoryScheduledClaudeTasks: read,
  writeRepositoryScheduledClaudeTasks: write,
  patchRepositoryScheduledClaudeTask: patch,
  initialLastScheduledSlotForCron: () => 1234,
}));
const { loadUnifiedScheduledTasks, setUnifiedScheduledTaskEnabled, deleteUnifiedScheduledTask } = await import("./unifiedScheduledTasks");
const repositories = [{ id: 1, name: "A", path: "/a" }, { id: 2, name: "B", path: "/b" }] as Repository[];
const task = (title: string, createdAt: number): RepositoryScheduledClaudeTask => ({
  id: "same-id", title, createdAt, updatedAt: createdAt, cronExpression: "0 9 * * *", contentMarkdown: "run", enabled: true, employeeId: null,
  lastScheduledSlotAt: 12, lastExecutedAt: 99, lastExecuteOk: true,
});

beforeEach(() => {
  database.clear();
  database.set("/a", [task("Task A", 1)]);
  database.set("/b", [task("Task B", 2)]);
  read.mockClear(); write.mockClear(); patch.mockClear();
  read.mockImplementation(async path => database.get(path) ?? []);
});

test("merges all directories into one task list, including duplicate task IDs", async () => {
  const result = await loadUnifiedScheduledTasks(repositories);
  expect(result.tasks.map(entry => entry.task.title)).toEqual(["Task B", "Task A"]);
  expect(new Set(result.tasks.map(entry => entry.key)).size).toBe(2);
  expect(result.failures).toEqual([]);
});

test("directory aliases and empty paths do not duplicate tasks or read invalid stores", async () => {
  const result = await loadUnifiedScheduledTasks([...repositories, { ...repositories[0]!, id: 3, path: " /a " }, { ...repositories[0]!, id: 4, path: " " }]);
  expect(result.tasks).toHaveLength(2);
  expect(read).toHaveBeenCalledTimes(2);
});

test("partial failures preserve other directories and are reported instead of appearing empty", async () => {
  read.mockImplementation(async path => { if (path === "/a") throw new Error("unavailable"); return database.get(path) ?? []; });
  const result = await loadUnifiedScheduledTasks(repositories);
  expect(result.tasks.map(entry => entry.task.title)).toEqual(["Task B"]);
  expect(result.failures).toEqual(["A"]);
  expect(write).not.toHaveBeenCalled();
});

test("toggling an identically named ID only updates its actual directory and keeps execution history", async () => {
  const entry = (await loadUnifiedScheduledTasks(repositories)).tasks.find(item => item.repositoryPath === "/a")!;
  await setUnifiedScheduledTaskEnabled(entry, false);
  expect(database.get("/a")?.[0]?.enabled).toBe(false);
  expect(database.get("/a")?.[0]?.lastScheduledSlotAt).toBe(12);
  expect(database.get("/a")?.[0]?.lastExecutedAt).toBe(99);
  expect(database.get("/b")?.[0]?.enabled).toBe(true);
  await setUnifiedScheduledTaskEnabled(entry, true);
  expect(database.get("/a")?.[0]?.lastScheduledSlotAt).toBe(1234);
});

test("deletion reads the current list and preserves other tasks and the same ID in another directory", async () => {
  const entry = (await loadUnifiedScheduledTasks(repositories)).tasks.find(item => item.repositoryPath === "/a")!;
  database.get("/a")!.push({ ...task("Added after loading", 3), id: "new-task" });
  await deleteUnifiedScheduledTask(entry);
  expect(database.get("/a")?.map(item => item.title)).toEqual(["Added after loading"]);
  expect(database.get("/b")?.[0]?.title).toBe("Task B");
});
