import { invoke } from "@tauri-apps/api/core";
import type { WorktreeInboxTask } from "./worktreeInbox";

export interface WorktreeTriggerRule {
  repositoryPath: string;
  enabled: boolean;
  sourceType: string;
  labelFilter: string;
  defaultEngine: string;
  maxHealAttempts: number;
  pollIntervalSec: number;
  commentBackOnPr: boolean;
  lastPolledAt: number | null;
  lastError: string | null;
  updatedAt: number;
}

export interface SaveWorktreeTriggerRuleInput {
  repositoryPath: string;
  enabled: boolean;
  sourceType?: string;
  labelFilter: string;
  defaultEngine: string;
  maxHealAttempts: number;
  pollIntervalSec: number;
  commentBackOnPr: boolean;
}

export interface WorktreeTriggerEvent {
  id: string;
  repositoryPath: string;
  sourceType: string;
  externalId: string;
  externalUrl: string | null;
  title: string;
  taskId: string | null;
  status: string;
  createdAt: number;
}

export interface PollGithubIssuesResult {
  repositoryPath: string;
  fetchedCount: number;
  dispatchedTasks: WorktreeInboxTask[];
  skippedDuplicateCount: number;
  blockedByBudgetReason: string | null;
  summary: string;
}

export interface DagUnlockResult {
  unlockedTasks: WorktreeInboxTask[];
  refreshedHead: string | null;
}

export async function getWorktreeTriggerRule(
  repositoryPath: string,
): Promise<WorktreeTriggerRule> {
  return invoke<WorktreeTriggerRule>("worktree_triggers_get_rule", {
    repositoryPath,
  });
}

export async function saveWorktreeTriggerRule(
  input: SaveWorktreeTriggerRuleInput,
): Promise<WorktreeTriggerRule> {
  return invoke<WorktreeTriggerRule>("worktree_triggers_save_rule", {
    input,
  });
}

export async function listWorktreeTriggerEvents(params?: {
  repositoryPath?: string | null;
  limit?: number;
}): Promise<WorktreeTriggerEvent[]> {
  return invoke<WorktreeTriggerEvent[]>("worktree_triggers_list_events", {
    repositoryPath: params?.repositoryPath ?? null,
    limit: params?.limit ?? 40,
  });
}

export async function pollGithubIssuesForWorktree(
  repositoryPath: string,
): Promise<PollGithubIssuesResult> {
  return invoke<PollGithubIssuesResult>("worktree_triggers_poll_github_issues", {
    repositoryPath,
  });
}

export async function commentGithubIssueForWorktree(params: {
  repositoryPath: string;
  issueNumber: number;
  body: string;
}): Promise<void> {
  await invoke("worktree_triggers_comment_issue", {
    repositoryPath: params.repositoryPath,
    issueNumber: params.issueNumber,
    body: params.body,
  });
}

export async function unlockReadyDagDependents(
  parentTaskId: string,
): Promise<DagUnlockResult> {
  return invoke<DagUnlockResult>("worktree_triggers_unlock_dependents", {
    parentTaskId,
  });
}

/** 解析 `gh_issue#123|https://...` 中的 Issue 编号与链接。 */
export function parseGithubIssueSourceRef(
  sourceRef: string | null | undefined,
): { issueNumber: number; url: string | null } | null {
  if (!sourceRef) return null;
  const match = sourceRef.match(/^gh_issue#(\d+)(?:\|(.*))?$/);
  if (!match) return null;
  const issueNumber = Number(match[1]);
  if (!Number.isFinite(issueNumber) || issueNumber <= 0) return null;
  const url = match[2]?.trim() || null;
  return { issueNumber, url };
}
