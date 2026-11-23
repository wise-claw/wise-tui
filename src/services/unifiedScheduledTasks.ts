import type { Repository, RepositoryScheduledClaudeTask, RepositoryScheduledTaskExecutionKind } from "../types";
import { mapWithConcurrency } from "../utils/mapWithConcurrency";
import { initialLastScheduledSlotForCron, patchRepositoryScheduledClaudeTask, readRepositoryScheduledClaudeTasks, writeRepositoryScheduledClaudeTasks } from "./repositoryScheduledClaudeTasksStore";

export interface UnifiedScheduledTask {
  key: string;
  repositoryPath: string;
  repositoryName: string;
  task: RepositoryScheduledClaudeTask;
}

export async function loadUnifiedScheduledTasks(repositories: readonly Repository[]) {
  const directories = [...new Map(repositories.filter(repository => repository.path.trim())
    .map(repository => [repository.path.trim(), repository])).values()];
  const failures: string[] = [];
  const groups = await mapWithConcurrency(directories, 6, async repository => {
    const path = repository.path.trim();
    try {
      const tasks = await readRepositoryScheduledClaudeTasks(path);
      return tasks.map(task => ({ key: JSON.stringify([path, task.id]), repositoryPath: path, repositoryName: repository.name, task }));
    } catch {
      failures.push(repository.name || path);
      return [];
    }
  });
  return { tasks: groups.flat().sort((a, b) => b.task.createdAt - a.task.createdAt || a.key.localeCompare(b.key)), failures };
}

export async function setUnifiedScheduledTaskEnabled(entry: UnifiedScheduledTask, enabled: boolean) {
  return patchRepositoryScheduledClaudeTask(entry.repositoryPath, entry.task.id, {
    enabled,
    ...(enabled ? { lastScheduledSlotAt: initialLastScheduledSlotForCron(entry.task.cronExpression, Date.now()) } : {}),
  });
}

export async function deleteUnifiedScheduledTask(entry: UnifiedScheduledTask) {
  const current = await readRepositoryScheduledClaudeTasks(entry.repositoryPath);
  await writeRepositoryScheduledClaudeTasks(entry.repositoryPath, current.filter(task => task.id !== entry.task.id));
}

export async function clearUnifiedScheduledTaskHistory(entry: UnifiedScheduledTask) {
  return patchRepositoryScheduledClaudeTask(entry.repositoryPath, entry.task.id, {
    recentRuns: [],
  });
}

export interface CreateUnifiedScheduledTaskInput {
  title: string;
  cronExpression: string;
  executionKind: RepositoryScheduledTaskExecutionKind;
  contentMarkdown: string;
  workflowId?: string | null;
  enabled?: boolean;
}

export async function createUnifiedScheduledTask(
  repositoryPath: string,
  input: CreateUnifiedScheduledTaskInput,
): Promise<UnifiedScheduledTask> {
  const path = repositoryPath.trim();
  const now = Date.now();
  const cronExpression = input.cronExpression.trim() || "0 9 * * *";
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `st-${now}-${Math.random().toString(16).slice(2, 10)}`;
  const task: RepositoryScheduledClaudeTask = {
    id,
    title: input.title.trim() || "未命名任务",
    cronExpression,
    executionKind: input.executionKind,
    contentMarkdown: input.contentMarkdown,
    scriptFilePath: null,
    employeeId: null,
    workflowId: input.workflowId ?? null,
    ccWorkflowId: null,
    enabled: input.enabled ?? true,
    createdAt: now,
    updatedAt: now,
    lastScheduledSlotAt: initialLastScheduledSlotForCron(cronExpression, now),
  };
  const current = await readRepositoryScheduledClaudeTasks(path);
  await writeRepositoryScheduledClaudeTasks(path, [...current, task]);
  return {
    key: JSON.stringify([path, task.id]),
    repositoryPath: path,
    repositoryName: path.split("/").filter(Boolean).pop() || path,
    task,
  };
}
