import type { RepositoryScheduledClaudeTask } from "../types";

/** 只为独立会话应用任务配置，团队节点仍由工作流管理。 */
export function scheduledTaskSessionOptions(task: Pick<RepositoryScheduledClaudeTask, "executionEngine" | "model" | "workflowId">) {
  return {
    skipActivate: true,
    connectionKind: "streaming" as const,
    ...(!task.workflowId?.trim() && task.executionEngine ? { initialExecutionEngine: task.executionEngine } : {}),
    ...(!task.workflowId?.trim() && task.model?.trim() ? { initialModel: task.model.trim() } : {}),
  };
}
