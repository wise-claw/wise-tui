import { beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Repository, RepositoryScheduledClaudeTask, WorkflowTemplateItem } from "../types";

const database = new Map<string, RepositoryScheduledClaudeTask[]>();
let globalPaused = false;
const pausedPaths = new Set<string>();
const read = mock(async (path: string) => structuredClone(database.get(path) ?? []));
const patch = mock(async (path: string, id: string, changes: Partial<RepositoryScheduledClaudeTask>) => {
  const next = (database.get(path) ?? []).map(task => task.id === id ? { ...task, ...changes } : task);
  database.set(path, next);
  return next;
});
const shell = mock(async (_path: string, _command: string) => ({ exit_code: 0, stdout: "ok", stderr: "" }));
const prompt = mock(async (input: { prompt: { text: string }[] }) => input.prompt[0]!.text);
mock.module("../services/repositoryScheduledClaudeTasksStore", () => ({ readRepositoryScheduledClaudeTasks: read, patchRepositoryScheduledClaudeTask: patch }));
mock.module("../services/automationPauseStore", () => ({ hydrateAutomationPause: async () => ({}), isGlobalAutomationPaused: () => globalPaused, isRepositoryAutomationPaused: (path: string) => pausedPaths.has(path) }));
mock.module("../services/terminal", () => ({ runShellCommand: shell }));
mock.module("../services/claudeComposerPrompt", () => ({ buildClaudeOutgoingPrompt: prompt }));
mock.module("../services/mainWindow", () => ({ isCurrentPrimaryMainWorkspaceWindowSync: () => true }));
const { runScheduledTaskTick } = await import("./useScheduledClaudeTaskRunner");
const create = mock(async (_path: string, _name: string, _opts?: unknown) => "worker");
const execute = mock((_id: string, _prompt: string) => true);
const dispatch = mock(async (_id: string, _prompt: string, _target?: unknown) => true);
const close = mock((_id: string) => {});
const params = {
  repositoriesRef: { current: [{ path: "/a", name: "A" }, { path: "/b", name: "B" }] as Repository[] },
  workflowTemplatesRef: { current: [{ id: "flow", name: "团队" }] as WorkflowTemplateItem[] },
  createSessionRef: { current: create }, executeSessionRef: { current: execute },
  executeWithDispatchRef: { current: dispatch }, closeSessionRef: { current: close },
};
function task(overrides: Partial<RepositoryScheduledClaudeTask> = {}): RepositoryScheduledClaudeTask {
  return { id: "task", title: "巡检", cronExpression: "* * * * *", contentMarkdown: "检查项目", employeeId: null,
    enabled: true, createdAt: 1, updatedAt: 1, lastScheduledSlotAt: Date.now() - 120_000, ...overrides };
}
function result(path = "/a", index = 0) { return database.get(path)![index]!; }
beforeEach(() => {
  database.clear(); database.set("/a", [task()]); globalPaused = false; pausedPaths.clear();
  params.repositoriesRef.current = [{ path: "/a", name: "A" }, { path: "/b", name: "B" }] as Repository[];
  for (const fn of [read, patch, shell, prompt, create, execute, dispatch, close]) fn.mockClear();
  read.mockImplementation(async path => structuredClone(database.get(path) ?? []));
  patch.mockImplementation(async (path, id, changes) => {
    const next = (database.get(path) ?? []).map(t => t.id === id ? { ...t, ...changes } : t); database.set(path, next); return next;
  });
  shell.mockImplementation(async () => ({ exit_code: 0, stdout: "ok", stderr: "" }));
  prompt.mockImplementation(async input => input.prompt[0]!.text);
  create.mockImplementation(async () => "worker"); execute.mockImplementation(() => true); dispatch.mockImplementation(async () => true);
});

test("due AI task creates an independent session with saved environment/model and consumes the slot once", async () => {
  database.set("/a", [task({ executionEngine: "codex-rpc", model: "gpt-6" })]);
  await runScheduledTaskTick(params);
  expect(create.mock.calls[0]![2]).toEqual({ skipActivate: true, connectionKind: "streaming", initialExecutionEngine: "codex-rpc", initialModel: "gpt-6" });
  expect(execute).toHaveBeenCalledWith("worker", "检查项目");
  expect(result().lastExecuteKind).toBe("ok");
  await runScheduledTaskTick(params);
  expect(execute).toHaveBeenCalledTimes(1);
});
test("all supported environments pass their model to session creation", async () => {
  for (const executionEngine of ["claude", "codex", "codex-rpc", "cursor", "deepseek", "gemini", "opencode", "qoder"] as const) {
    database.set("/a", [task({ executionEngine, model: "custom-model" })]);
    await runScheduledTaskTick(params);
    expect(create.mock.calls.at(-1)![2]).toMatchObject({ initialExecutionEngine: executionEngine, initialModel: "custom-model" });
  }
  expect(execute).toHaveBeenCalledTimes(8);
});
test("legacy tasks still create sessions with defaults", async () => {
  await runScheduledTaskTick(params);
  expect(create.mock.calls[0]![2]).toEqual({ skipActivate: true, connectionKind: "streaming" });
});
test("busy sessions retry without consuming the due slot and close unused workers", async () => {
  const slot = result().lastScheduledSlotAt; execute.mockImplementation(() => false);
  await runScheduledTaskTick(params);
  expect(result()).toMatchObject({ lastExecuteKind: "retrying", lastScheduledSlotAt: slot });
  expect(close).toHaveBeenCalledWith("worker");
  execute.mockImplementation(() => true); await runScheduledTaskTick(params);
  expect(result().lastExecuteKind).toBe("ok");
});
test("workflow tasks use the dispatch entry and leave node models intact", async () => {
  database.set("/a", [task({ workflowId: "flow", executionEngine: "cursor", model: "custom" })]);
  await runScheduledTaskTick(params);
  expect(dispatch).toHaveBeenCalledWith("worker", "检查项目", { targetType: "team", targetWorkflowId: "flow", targetWorkflowName: "团队" });
  expect(execute).not.toHaveBeenCalled();
  expect(create.mock.calls[0]![2]).not.toHaveProperty("initialModel");
});
test("busy workflow dispatch retries", async () => {
  database.set("/a", [task({ workflowId: "flow" })]); const slot = result().lastScheduledSlotAt;
  dispatch.mockImplementation(async () => false); await runScheduledTaskTick(params);
  expect(result()).toMatchObject({ lastExecuteKind: "retrying", lastScheduledSlotAt: slot }); expect(close).toHaveBeenCalledWith("worker");
});
test("missing workflow is recorded as skipped", async () => {
  database.set("/a", [task({ workflowId: "deleted" })]); await runScheduledTaskTick(params);
  expect(result().lastExecuteKind).toBe("skipped"); expect(create).not.toHaveBeenCalled();
});
test("Gemini scheduled task creates and executes an independent session", async () => {
  database.set("/a", [task({ executionEngine: "gemini", model: "gemini-2.5-pro" })]);
  await runScheduledTaskTick(params);
  expect(create.mock.calls[0]![2]).toMatchObject({ initialExecutionEngine: "gemini", initialModel: "gemini-2.5-pro" });
  expect(execute).toHaveBeenCalledWith("worker", "检查项目");
  expect(result().lastExecuteKind).toBe("ok");
});
test("disabled and future tasks do not run", async () => {
  database.set("/a", [task({ enabled: false }), task({ id: "future", lastScheduledSlotAt: Date.now() + 60_000 })]);
  await runScheduledTaskTick(params); expect(create).not.toHaveBeenCalled(); expect(patch).not.toHaveBeenCalled();
});
test("invalid cron is skipped and not rewritten on every tick", async () => {
  database.set("/a", [task({ cronExpression: "invalid" })]); await runScheduledTaskTick(params); await runScheduledTaskTick(params);
  expect(result().lastExecuteKind).toBe("skipped"); expect(patch).toHaveBeenCalledTimes(1);
});
test("global pause holds slots until resumed", async () => {
  globalPaused = true; const slot = result().lastScheduledSlotAt;
  await runScheduledTaskTick(params); expect(create).not.toHaveBeenCalled(); expect(result().lastScheduledSlotAt).toBe(slot);
  globalPaused = false; await runScheduledTaskTick(params); expect(execute).toHaveBeenCalledTimes(1);
});
test("repository pause does not affect other directories", async () => {
  database.set("/b", [task()]); pausedPaths.add("/a"); await runScheduledTaskTick(params);
  expect(create).toHaveBeenCalledTimes(1); expect(create.mock.calls[0]![0]).toBe("/b");
});
test("pause applied while building a prompt prevents a late launch", async () => {
  prompt.mockImplementation(async () => { globalPaused = true; return "prompt"; });
  await runScheduledTaskTick(params); expect(create).not.toHaveBeenCalled(); expect(patch).not.toHaveBeenCalled();
});
test("unmounted runner stops before launching another task", async () => {
  await runScheduledTaskTick(params, () => true); expect(read).not.toHaveBeenCalled();
});
test("empty content and empty built prompt are skipped", async () => {
  database.set("/a", [task({ contentMarkdown: " " }), task({ id: "empty-built" })]); prompt.mockImplementation(async () => "");
  await runScheduledTaskTick(params); expect(result().lastExecuteKind).toBe("skipped"); expect(result("/a", 1).lastExecuteKind).toBe("skipped"); expect(create).not.toHaveBeenCalled();
});
test("prompt construction error records failure and other tasks continue", async () => {
  database.set("/b", [task()]); prompt.mockImplementationOnce(async () => { throw new Error("prompt failed"); });
  await runScheduledTaskTick(params); expect(result().lastExecuteKind).toBe("failed"); expect(result("/b").lastExecuteKind).toBe("ok");
});
test("session creation failure is recorded without blocking other directories", async () => {
  database.set("/b", [task()]); create.mockImplementationOnce(async () => { throw new Error("unavailable"); });
  await runScheduledTaskTick(params); expect(result().lastExecuteMessage).toContain("unavailable"); expect(result("/b").lastExecuteKind).toBe("ok");
});
test("directory read failure does not block other directories", async () => {
  database.set("/b", [task()]); read.mockImplementationOnce(async () => { throw new Error("read failed"); });
  await runScheduledTaskTick(params); expect(result("/b").lastExecuteKind).toBe("ok");
});
test("duplicate directory entries do not launch the same task twice", async () => {
  params.repositoriesRef.current.push({ path: " /a ", name: "Alias" } as Repository);
  execute.mockImplementation(() => false); await runScheduledTaskTick(params); expect(create).toHaveBeenCalledTimes(1);
});
test("inline and file scripts run actual zsh commands in their configured directory", async () => {
  const path = await mkdtemp(join(tmpdir(), "wise-scheduled-smoke-"));
  try {
    await writeFile(join(path, "check script.zsh"), 'printf file-ok > file-result.txt');
    params.repositoriesRef.current = [{ path, name: "Smoke" }] as Repository[];
    database.set(path, [task({ executionKind: "script", contentMarkdown: 'printf inline-ok > inline-result.txt' }), task({ id: "file", executionKind: "script", scriptFilePath: "check script.zsh", contentMarkdown: "" })]);
    shell.mockImplementation(async (cwd, command) => {
      const proc = Bun.spawn(["zsh", "-c", command], { cwd, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exit_code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { stdout, stderr, exit_code };
    });
    await runScheduledTaskTick(params);
    expect(await Bun.file(join(path, "inline-result.txt")).text()).toBe("inline-ok");
    expect(await Bun.file(join(path, "file-result.txt")).text()).toBe("file-ok");
    expect(database.get(path)!.every(t => t.lastExecuteKind === "ok")).toBe(true); expect(create).not.toHaveBeenCalled();
  } finally { await rm(path, { recursive: true, force: true }); }
});
test("script exit errors and exceptions are recorded as failures", async () => {
  database.set("/a", [task({ executionKind: "script" }), task({ id: "throw", executionKind: "script" })]);
  shell.mockImplementationOnce(async () => ({ exit_code: 7, stdout: "output", stderr: "error" }));
  shell.mockImplementationOnce(async () => { throw new Error("spawn failed"); }); await runScheduledTaskTick(params);
  expect(result().lastExecuteMessage).toContain("退出码 7"); expect(result("/a", 1).lastExecuteMessage).toContain("spawn failed");
});
