import { invoke } from "@tauri-apps/api/core";

export type WorktreeAutoActionMode =
  | "review_only"
  | "auto_merge_low_risk"
  | "auto_pr_low_risk";

export interface WorktreeAutonomyPolicy {
  repositoryPath: string;
  maxConcurrentWorktrees: number;
  dailyTaskBudget: number;
  maxTaskDurationMs: number;
  autoActionMode: WorktreeAutoActionMode;
  lowRiskMaxFiles: number;
  lowRiskMaxChangedLines: number;
  protectedPathPatterns: string;
  requireGatePass: boolean;
  autoRecoverOnLaunch: boolean;
  updatedAt: number;
}

export interface SaveWorktreeAutonomyPolicyInput {
  repositoryPath?: string | null;
  maxConcurrentWorktrees: number;
  dailyTaskBudget: number;
  maxTaskDurationMs: number;
  autoActionMode: WorktreeAutoActionMode;
  lowRiskMaxFiles: number;
  lowRiskMaxChangedLines: number;
  protectedPathPatterns: string;
  requireGatePass: boolean;
  autoRecoverOnLaunch: boolean;
}

export interface WorktreeBudgetSnapshot {
  repositoryPath: string;
  activeRunningCount: number;
  maxConcurrentWorktrees: number;
  todayTaskCount: number;
  dailyTaskBudget: number;
  canDispatch: boolean;
  blockedReason: string | null;
}

export interface WorktreeRiskEvaluation {
  riskLevel: "low" | "high";
  recommendedAction: "review_only" | "auto_merge" | "auto_pr";
  reasons: string[];
  matchedProtectedPaths: string[];
}

export interface WorktreeRecoveryReport {
  recoveredCount: number;
  recoveredTaskIds: string[];
  failedMissingWorktreeCount: number;
  summary: string;
}

export const GLOBAL_AUTONOMY_SCOPE = "__GLOBAL__";

export async function getWorktreeAutonomyPolicy(
  repositoryPath?: string | null,
): Promise<WorktreeAutonomyPolicy> {
  return invoke<WorktreeAutonomyPolicy>("worktree_autonomy_get_policy", {
    repositoryPath: repositoryPath ?? null,
  });
}

export async function saveWorktreeAutonomyPolicy(
  input: SaveWorktreeAutonomyPolicyInput,
): Promise<WorktreeAutonomyPolicy> {
  return invoke<WorktreeAutonomyPolicy>("worktree_autonomy_save_policy", {
    input,
  });
}

export async function checkWorktreeBudget(
  repositoryPath?: string | null,
): Promise<WorktreeBudgetSnapshot> {
  return invoke<WorktreeBudgetSnapshot>("worktree_autonomy_check_budget", {
    repositoryPath: repositoryPath ?? null,
  });
}

export async function reconcileInterruptedWorktreeTasks(
  repositoryPath?: string | null,
): Promise<WorktreeRecoveryReport> {
  return invoke<WorktreeRecoveryReport>("worktree_autonomy_reconcile_interrupted", {
    repositoryPath: repositoryPath ?? null,
  });
}

export async function evaluateWorktreeTaskRisk(
  taskId: string,
): Promise<WorktreeRiskEvaluation> {
  return invoke<WorktreeRiskEvaluation>("worktree_autonomy_evaluate_task", {
    taskId,
  });
}
