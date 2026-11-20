import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { isTauriIpcAlive } from "../utils/tauriEnv";
import { resolveEvolvingHarnessContextForTurn } from "./evolvingContextExtras";
import { runVerificationGate } from "./harnessVerification";
import { executeSessionEngineAndWait } from "./sessionEngineInvocation";

export const WORKTREE_INBOX_CHANGED_EVENT = "wise-worktree-inbox-changed";

export type WorktreeInboxTaskStatus =
  | "queued"
  | "running"
  | "verifying"
  | "ready_for_review"
  | "changes_requested"
  | "merged"
  | "discarded"
  | "failed";

export interface WorktreeInboxTask {
  id: string;
  repositoryPath: string;
  title: string;
  prompt: string;
  engine: string;
  model: string | null;
  baseCommit: string;
  branchName: string;
  worktreePath: string;
  status: WorktreeInboxTaskStatus;
  sessionId: string | null;
  verificationRunId: string | null;
  gatePassed: boolean | null;
  diffFilesCount: number;
  diffInsertions: number;
  diffDeletions: number;
  summary: string | null;
  reviewNotes: string | null;
  revisionCount: number;
  durationMs: number;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  resolvedAt: number | null;
}

export interface WorktreeInboxSummary {
  total: number;
  running: number;
  readyForReview: number;
  changesRequested: number;
  merged: number;
  failed: number;
  discarded: number;
}

export interface WorktreeInboxDiffPreview {
  diffFilesCount: number;
  diffInsertions: number;
  diffDeletions: number;
  changedFiles: string[];
  diffPatch: string;
  truncated: boolean;
}

export interface AcceptWorktreeInboxResult {
  task: WorktreeInboxTask;
  strategy: "merge" | "cherry_pick";
  cleanedWorktree: boolean;
}

export interface CreateWorktreeInboxTaskInput {
  repositoryPath: string;
  title: string;
  prompt: string;
  engine: SessionExecutionEngine;
  model?: string | null;
}

export async function createWorktreeInboxTask(
  input: CreateWorktreeInboxTaskInput,
): Promise<WorktreeInboxTask> {
  return invoke<WorktreeInboxTask>("worktree_inbox_create_task", {
    input: {
      repositoryPath: input.repositoryPath,
      title: input.title,
      prompt: input.prompt,
      engine: input.engine,
      model: input.model ?? null,
    },
  });
}

export async function listWorktreeInboxTasks(params?: {
  repositoryPath?: string | null;
  statusFilter?: WorktreeInboxTaskStatus | "all" | null;
  limit?: number;
}): Promise<WorktreeInboxTask[]> {
  if (!isTauriIpcAlive()) return [];
  return invoke<WorktreeInboxTask[]>("worktree_inbox_list_tasks", {
    repositoryPath: params?.repositoryPath ?? null,
    statusFilter: params?.statusFilter ?? null,
    limit: params?.limit ?? 80,
  });
}

export async function getWorktreeInboxSummary(
  repositoryPath?: string | null,
): Promise<WorktreeInboxSummary> {
  if (!isTauriIpcAlive()) {
    return {
      total: 0,
      running: 0,
      readyForReview: 0,
      changesRequested: 0,
      merged: 0,
      failed: 0,
      discarded: 0,
    };
  }
  return invoke<WorktreeInboxSummary>("worktree_inbox_get_summary", {
    repositoryPath: repositoryPath ?? null,
  });
}

export async function inspectWorktreeInboxDiff(
  worktreePath: string,
): Promise<WorktreeInboxDiffPreview> {
  return invoke<WorktreeInboxDiffPreview>("worktree_inbox_inspect_diff", {
    worktreePath,
  });
}

export async function acceptWorktreeInboxTask(params: {
  taskId: string;
  strategy?: "merge" | "cherry_pick";
}): Promise<AcceptWorktreeInboxResult> {
  return invoke<AcceptWorktreeInboxResult>("worktree_inbox_accept_task", {
    taskId: params.taskId,
    strategy: params.strategy ?? "merge",
  });
}

export async function requestWorktreeInboxChanges(params: {
  taskId: string;
  feedback: string;
}): Promise<WorktreeInboxTask> {
  return invoke<WorktreeInboxTask>("worktree_inbox_request_changes", {
    taskId: params.taskId,
    feedback: params.feedback,
  });
}

export async function discardWorktreeInboxTask(taskId: string): Promise<WorktreeInboxTask> {
  return invoke<WorktreeInboxTask>("worktree_inbox_discard_task", { taskId });
}

export async function subscribeWorktreeInboxChanged(
  handler: (payload: { repositoryPath?: string }) => void,
): Promise<() => void> {
  if (!isTauriIpcAlive()) return () => {};
  return listen<{ repositoryPath?: string }>(WORKTREE_INBOX_CHANGED_EVENT, (ev) => {
    handler(ev.payload ?? {});
  });
}

/**
 * 在隔离 Git Worktree 中执行单个收件箱任务：
 * 1. 准备或复用任务专属 Worktree + 分支
 * 2. 注入 M2 Harness 仓库经验与技能目录（若有）
 * 3. 调用对应引擎执行并自动运行 M1 硬验证门闸
 * 4. 采集 Diff 统计与输出摘要，流转到 `ready_for_review` 异步验收队列
 */
export async function executeWorktreeInboxTask(
  task: WorktreeInboxTask,
  options?: { revisionInstruction?: string | null; timeoutMs?: number },
): Promise<WorktreeInboxTask> {
  const startedAt = Date.now();
  const engine = task.engine as SessionExecutionEngine;
  const timeoutMs = options?.timeoutMs ?? 420_000;

  try {
    await invoke("worktree_inbox_prepare_worktree", {
      repositoryPath: task.repositoryPath,
      baseCommit: task.baseCommit,
      branchName: task.branchName,
      worktreePath: task.worktreePath,
    });

    await invoke("worktree_inbox_update_task", {
      input: {
        taskId: task.id,
        status: "running",
        errorMessage: null,
      },
    });

    const basePrompt = options?.revisionInstruction?.trim()
      ? `${task.prompt}\n\n---\n人工评审修改意见（第 ${task.revisionCount} 轮）：\n${options.revisionInstruction.trim()}\n请直接在当前 Worktree 已有改动基础上完成修正。`
      : task.prompt;

    const harnessCtx = await resolveEvolvingHarnessContextForTurn({
      repositoryPath: task.repositoryPath,
      sessionId: "",
      turnKey: `wtbx_${task.id}_r${task.revisionCount}`,
      userPrompt: basePrompt,
      engine,
    }).catch(() => ({ promptBlock: null, injectedAssets: [] }));

    const effectivePrompt = harnessCtx.promptBlock
      ? `${harnessCtx.promptBlock}\n\n${basePrompt}`
      : basePrompt;

    const inv = await executeSessionEngineAndWait({
      executionEngine: engine,
      repositoryPath: task.worktreePath,
      prompt: effectivePrompt,
      model: task.model ?? undefined,
      timeoutMs,
    });

    await invoke("worktree_inbox_update_task", {
      input: {
        taskId: task.id,
        status: "verifying",
        sessionId: inv.invocationKey ?? null,
      },
    });

    let verificationRunId: string | null = null;
    let gatePassed: boolean | null = null;
    try {
      const gate = await runVerificationGate({
        repositoryPath: task.repositoryPath,
        cwdOverride: task.worktreePath,
        triggerKind: "worktree_inbox",
        resolveAttribution: false,
      });
      verificationRunId = gate.id;
      gatePassed = gate.passed;
    } catch {
      // 仓库未配置启用检查项时跳过，不阻塞进入异步验收收件箱
    }

    const diff = await inspectWorktreeInboxDiff(task.worktreePath).catch(() => ({
      diffFilesCount: 0,
      diffInsertions: 0,
      diffDeletions: 0,
      changedFiles: [],
      diffPatch: "",
      truncated: false,
    }));

    const summaryText = inv.outputLines
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-6)
      .join("\n")
      .slice(0, 1200);

    return await invoke<WorktreeInboxTask>("worktree_inbox_update_task", {
      input: {
        taskId: task.id,
        status: inv.success ? "ready_for_review" : "failed",
        sessionId: inv.invocationKey ?? null,
        verificationRunId,
        gatePassed,
        diffFilesCount: diff.diffFilesCount,
        diffInsertions: diff.diffInsertions,
        diffDeletions: diff.diffDeletions,
        summary: summaryText || null,
        durationMs: Date.now() - startedAt,
        errorMessage: inv.success
          ? null
          : inv.errorLines.slice(-4).join("\n") || "引擎执行失败",
      },
    });
  } catch (err) {
    return invoke<WorktreeInboxTask>("worktree_inbox_update_task", {
      input: {
        taskId: task.id,
        status: "failed",
        durationMs: Date.now() - startedAt,
        errorMessage: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

/** 批量并行派发多个隔离 Worktree 任务（互不阻塞，各自完成后自动落入异步验收收件箱）。 */
export async function launchParallelWorktreeTasks(
  specs: CreateWorktreeInboxTaskInput[],
): Promise<WorktreeInboxTask[]> {
  const created = await Promise.all(specs.map((spec) => createWorktreeInboxTask(spec)));
  for (const task of created) {
    void executeWorktreeInboxTask(task);
  }
  return created;
}

/** 打回修改并立即在原 Worktree 上按评审批注续跑。 */
export async function requestChangesAndRerunWorktreeTask(params: {
  taskId: string;
  feedback: string;
}): Promise<WorktreeInboxTask> {
  const updated = await requestWorktreeInboxChanges(params);
  void executeWorktreeInboxTask(updated, { revisionInstruction: params.feedback });
  return updated;
}
