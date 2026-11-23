import type { Repository, RepositoryScheduledClaudeTask } from "../types";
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
