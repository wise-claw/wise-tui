import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { isTauriIpcAlive } from "../utils/tauriEnv";
import { resolveEvolvingHarnessContextForTurn } from "./evolvingContextExtras";
import { recommendEngines } from "./harnessArena";
import {
  runVerificationGate,
  type HarnessVerificationRun,
} from "./harnessVerification";
import {
  executeSessionEngineAndWait,
  type SessionEngineInvocationResult,
} from "./sessionEngineInvocation";
import {
  checkWorktreeBudget,
  evaluateWorktreeTaskRisk,
  getWorktreeAutonomyPolicy,
} from "./worktreeAutonomy";
import { unlockReadyDagDependents } from "./worktreeTriggers";

export const WORKTREE_INBOX_CHANGED_EVENT = "wise-worktree-inbox-changed";

export type WorktreeInboxTaskStatus =
  | "queued"
  | "running"
  | "verifying"
  | "healing"
  | "merge_queued"
  | "ready_for_review"
  | "changes_requested"
  | "merged"
  | "discarded"
  | "failed";

export type WorktreeMergeQueueStatus =
  | "none"
  | "queued"
  | "rebasing"
  | "resolving_conflicts"
  | "re_verifying"
  | "merged"
  | "conflict_failed";

export interface WorktreeAutoEvent {
  round: number;
  phase:
    | "initial"
    | "self_heal"
    | "engine_fallback"
    | "rebase_conflict"
    | "post_rebase_verify"
    | "pr_auto_fix"
    | "autonomy_gate"
    | "merged";
  engine: string;
  previousEngine?: string | null;
  passed?: boolean | null;
  reason: string;
  timestamp: number;
}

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
  healAttempts: number;
  maxHealAttempts: number;
  activeEngine: string | null;
  fallbackHistoryJson: string | null;
  mergeQueueStatus: WorktreeMergeQueueStatus;
  mergeStrategy: "merge" | "cherry_pick" | null;
  conflictFilesJson: string | null;
  rebaseAttempts: number;
  mergeQueueError: string | null;
  prNumber: number | null;
  prUrl: string | null;
  prState: "none" | "open" | "draft" | "merged" | "closed";
  prBaseBranch: string | null;
  prCiStatus: "unknown" | "pending" | "passing" | "failing";
  prCiSummaryJson: string | null;
  prReviewStatus: "none" | "pending" | "approved" | "changes_requested" | "commented";
  prLastFeedbackDigest: string | null;
  prAutoFixEnabled: boolean;
  prAutoFixAttempts: number;
  prLastSyncedAt: number | null;
  previewUrl: string | null;
  uiVerifyStatus: "none" | "running" | "passed" | "failed" | "skipped";
  uiVerifySummary: string | null;
  uiVerifyEvidenceJson: string | null;
  dependsOnTaskId: string | null;
  sourceKind: string;
  sourceRef: string | null;
}

export interface WorktreeInboxSummary {
  total: number;
  running: number;
  healing: number;
  mergeQueued: number;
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

export interface WorktreeRebaseResult {
  status: "clean" | "conflicts";
  targetHead: string;
  conflictFiles: string[];
  conflictPreview: string;
}

export interface CreateWorktreeInboxTaskInput {
  repositoryPath: string;
  title: string;
  prompt: string;
  engine: SessionExecutionEngine;
  model?: string | null;
  maxHealAttempts?: number;
  dependsOnTaskId?: string | null;
  /** 仅用于批量派发内部 DAG 依赖：指向同批次中前序草稿的 0-based 索引。 */
  dependsOnIndex?: number | null;
  sourceKind?: string | null;
  sourceRef?: string | null;
}

const DEFAULT_FALLBACK_ENGINES: SessionExecutionEngine[] = [
  "claude",
  "codex-rpc",
  "deepseek",
  "cursor",
  "opencode",
];

/** 按仓库维度的串行 Merge Queue 链，保证同一仓库同一时刻仅有一个任务执行 Rebase → 解冲突 → 复验 → 合入。 */
const repoMergeQueues = new Map<string, Promise<void>>();

export function parseWorktreeAutoHistory(raw: string | null | undefined): WorktreeAutoEvent[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as WorktreeAutoEvent[]) : [];
  } catch {
    return [];
  }
}

export function parseWorktreeConflictFiles(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
  } catch {
    return [];
  }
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
      maxHealAttempts: input.maxHealAttempts ?? 2,
      dependsOnTaskId: input.dependsOnTaskId ?? null,
      sourceKind: input.sourceKind ?? null,
      sourceRef: input.sourceRef ?? null,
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
      healing: 0,
      mergeQueued: 0,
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

/** 当前置任务合入后，自动解锁并拉起所有依赖它的 DAG 下游任务（刷新到主分支最新 HEAD）。 */
export async function triggerReadyDagDependents(
  parentTaskId: string,
  options?: { enableEngineFallback?: boolean },
): Promise<WorktreeInboxTask[]> {
  const unlocked = await unlockReadyDagDependents(parentTaskId).catch(() => ({
    unlockedTasks: [] as WorktreeInboxTask[],
    refreshedHead: null,
  }));
  for (const child of unlocked.unlockedTasks) {
    const budget = await checkWorktreeBudget(child.repositoryPath).catch(() => null);
    if (budget && !budget.canDispatch) continue;
    void executeWorktreeInboxTask(child, {
      enableEngineFallback: options?.enableEngineFallback ?? true,
    });
  }
  return unlocked.unlockedTasks;
}

export async function acceptWorktreeInboxTask(params: {
  taskId: string;
  strategy?: "merge" | "cherry_pick";
}): Promise<AcceptWorktreeInboxResult> {
  const res = await invoke<AcceptWorktreeInboxResult>("worktree_inbox_accept_task", {
    taskId: params.taskId,
    strategy: params.strategy ?? "merge",
  });
  void triggerReadyDagDependents(res.task.id);
  return res;
}

export async function rebaseWorktreeInboxTask(taskId: string): Promise<WorktreeRebaseResult> {
  return invoke<WorktreeRebaseResult>("worktree_inbox_rebase_onto_head", { taskId });
}

export async function continueWorktreeInboxRebase(taskId: string): Promise<WorktreeRebaseResult> {
  return invoke<WorktreeRebaseResult>("worktree_inbox_continue_rebase", { taskId });
}

export async function abortWorktreeInboxRebase(taskId: string): Promise<void> {
  await invoke("worktree_inbox_abort_rebase", { taskId });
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

function formatVerificationFailureDiagnostic(
  gate: HarnessVerificationRun | null,
  inv: SessionEngineInvocationResult,
): { shortReason: string; diagnosticBlock: string } {
  const sections: string[] = [];
  const shortParts: string[] = [];

  if (!inv.success) {
    const errTail = inv.errorLines.slice(-10).join("\n").trim() || "引擎执行异常退出";
    shortParts.push(`引擎执行失败：${errTail.split("\n")[0].slice(0, 120)}`);
    sections.push(`【引擎执行失败输出】\n${errTail.slice(0, 1800)}`);
  }

  if (gate && !gate.passed) {
    const failedChecks = gate.checksResult.filter((c) => !c.passed && !c.skipped);
    for (const chk of failedChecks) {
      shortParts.push(`${chk.label} 未通过`);
      const tail = (chk.outputTail || chk.summary || "").trim().slice(-2200);
      sections.push(
        `【M1 硬验证失败：${chk.label} (${chk.kind}${chk.exitCode !== null ? `, exit=${chk.exitCode}` : ""})】\n${chk.summary}\n${tail}`,
      );
    }
  }

  return {
    shortReason: shortParts.join("；") || "验证未通过",
    diagnosticBlock: sections.join("\n\n").slice(0, 5200),
  };
}

async function pickFallbackEngine(params: {
  repositoryPath: string;
  currentEngine: SessionExecutionEngine;
  triedEngines: Set<string>;
}): Promise<{ engine: SessionExecutionEngine; reason: string } | null> {
  const { repositoryPath, currentEngine, triedEngines } = params;
  const knownEngines = new Set<string>(DEFAULT_FALLBACK_ENGINES);

  try {
    const recs = await recommendEngines(repositoryPath, null);
    for (const rec of recs) {
      const candidate = rec.engine.trim() as SessionExecutionEngine;
      if (!knownEngines.has(candidate)) continue;
      if (candidate === currentEngine || triedEngines.has(candidate)) continue;
      return {
        engine: candidate,
        reason: `M4 路由推荐备选引擎 ${candidate}（历史通过率 ${Math.round(rec.gatePassRate * 100)}%，综合分 ${rec.score.toFixed(1)}）`,
      };
    }
  } catch {
    // 仓库暂无 M4 画像时退回默认优先级表
  }

  for (const fallback of DEFAULT_FALLBACK_ENGINES) {
    if (fallback !== currentEngine && !triedEngines.has(fallback)) {
      return {
        engine: fallback,
        reason: `当前引擎 ${currentEngine} 连续受阻，按默认容灾优先级切换至 ${fallback}`,
      };
    }
  }
  return null;
}

/**
 * 在隔离 Git Worktree 中执行单个收件箱任务（支持 M1 失败自动自愈循环 + M4 跨引擎回退）：
 * 1. 准备或复用任务专属 Worktree + 分支
 * 2. 注入 M2 Harness 仓库经验与技能目录（若有）
 * 3. 调用引擎执行并自动运行 M1 硬验证门闸
 * 4. 若执行失败或 M1 硬验证未通过且仍有自愈预算：
 *    - 将精确的编译/单测/OpenCodeReview 报错喂回同一 Worktree 发起自愈修复
 *    - 当主引擎异常失败或同一引擎连续未通过时，自动调用 M4 `recommendEngines` 切换备选引擎接力
 * 5. 采集 Diff 统计与输出摘要，流转到 `ready_for_review` 异步验收队列
 */
export async function executeWorktreeInboxTask(
  task: WorktreeInboxTask,
  options?: {
    revisionInstruction?: string | null;
    timeoutMs?: number;
    autoHeal?: boolean;
    maxHealAttempts?: number;
    enableEngineFallback?: boolean;
    skipAutoAction?: boolean;
  },
): Promise<WorktreeInboxTask> {
  const startedAt = Date.now();
  const autonomyPolicy = options?.timeoutMs
    ? null
    : await getWorktreeAutonomyPolicy(task.repositoryPath).catch(() => null);
  const timeoutMs = options?.timeoutMs ?? autonomyPolicy?.maxTaskDurationMs ?? 420_000;
  const autoHeal = options?.autoHeal ?? true;
  const maxHealAttempts = Math.max(
    0,
    Math.min(5, options?.maxHealAttempts ?? task.maxHealAttempts ?? 2),
  );
  const enableEngineFallback = options?.enableEngineFallback ?? true;

  let currentEngine = (task.activeEngine || task.engine || "claude") as SessionExecutionEngine;
  const triedEngines = new Set<string>([currentEngine]);
  const history: WorktreeAutoEvent[] = parseWorktreeAutoHistory(task.fallbackHistoryJson);
  let healAttempt = task.healAttempts ?? 0;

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
        activeEngine: currentEngine,
        maxHealAttempts,
        errorMessage: null,
      },
    });

    const basePrompt = options?.revisionInstruction?.trim()
      ? `${task.prompt}\n\n---\n人工评审修改意见（第 ${task.revisionCount} 轮）：\n${options.revisionInstruction.trim()}\n请直接在当前 Worktree 已有改动基础上完成修正。`
      : task.prompt;

    let currentPrompt = basePrompt;
    let lastInv: SessionEngineInvocationResult | null = null;
    let lastGate: HarnessVerificationRun | null = null;
    let sameEngineFailures = 0;

    for (let round = 0; round <= maxHealAttempts; round += 1) {
      const harnessCtx = await resolveEvolvingHarnessContextForTurn({
        repositoryPath: task.repositoryPath,
        sessionId: "",
        turnKey: `wtbx_${task.id}_r${task.revisionCount}_h${round}`,
        userPrompt: currentPrompt,
        engine: currentEngine,
      }).catch(() => ({ promptBlock: null, injectedAssets: [] }));

      const effectivePrompt = harnessCtx.promptBlock
        ? `${harnessCtx.promptBlock}\n\n${currentPrompt}`
        : currentPrompt;

      const inv = await executeSessionEngineAndWait({
        executionEngine: currentEngine,
        repositoryPath: task.worktreePath,
        prompt: effectivePrompt,
        model: currentEngine === task.engine ? (task.model ?? undefined) : undefined,
        timeoutMs,
      });
      lastInv = inv;

      await invoke("worktree_inbox_update_task", {
        input: {
          taskId: task.id,
          status: "verifying",
          sessionId: inv.invocationKey ?? null,
          activeEngine: currentEngine,
        },
      });

      let gate: HarnessVerificationRun | null = null;
      try {
        gate = await runVerificationGate({
          repositoryPath: task.repositoryPath,
          cwdOverride: task.worktreePath,
          triggerKind: "worktree_inbox",
          resolveAttribution: false,
        });
      } catch {
        // 仓库未配置启用检查项时跳过，不阻塞进入异步验收收件箱
      }
      lastGate = gate;

      const executionFailed = !inv.success;
      const gateFailed = gate !== null && !gate.passed;

      if (!executionFailed && !gateFailed) {
        if (round > 0) {
          history.push({
            round,
            phase: "self_heal",
            engine: currentEngine,
            passed: true,
            reason: `第 ${round} 轮自动自愈成功并通过 M1 硬验证门闸`,
            timestamp: Date.now(),
          });
        }
        break;
      }

      const { shortReason, diagnosticBlock } = formatVerificationFailureDiagnostic(gate, inv);
      sameEngineFailures += 1;

      if (!autoHeal || round >= maxHealAttempts) {
        history.push({
          round,
          phase: round === 0 ? "initial" : "self_heal",
          engine: currentEngine,
          passed: false,
          reason: `未通过且已达自愈上限（${maxHealAttempts} 轮）：${shortReason}`,
          timestamp: Date.now(),
        });
        break;
      }

      healAttempt += 1;
      let switchedFrom: string | null = null;
      let switchReason = "";

      // 若引擎本身执行异常，或同一引擎已经连续失败 >= 2 次，自动按 M4 画像换引擎接力
      if (enableEngineFallback && (executionFailed || sameEngineFailures >= 2)) {
        const nextChoice = await pickFallbackEngine({
          repositoryPath: task.repositoryPath,
          currentEngine,
          triedEngines,
        });
        if (nextChoice) {
          switchedFrom = currentEngine;
          currentEngine = nextChoice.engine;
          triedEngines.add(currentEngine);
          sameEngineFailures = 0;
          switchReason = nextChoice.reason;
        }
      }

      history.push({
        round: healAttempt,
        phase: switchedFrom ? "engine_fallback" : "self_heal",
        engine: currentEngine,
        previousEngine: switchedFrom,
        passed: false,
        reason: switchedFrom ? `${shortReason}；${switchReason}` : `触发自动自愈：${shortReason}`,
        timestamp: Date.now(),
      });

      await invoke("worktree_inbox_update_task", {
        input: {
          taskId: task.id,
          status: "healing",
          sessionId: inv.invocationKey ?? null,
          verificationRunId: gate?.id ?? null,
          gatePassed: gate ? gate.passed : null,
          activeEngine: currentEngine,
          healAttempts: healAttempt,
          fallbackHistoryJson: JSON.stringify(history),
          errorMessage: null,
        },
      });

      currentPrompt = [
        `你正在隔离 Worktree（${task.worktreePath}）中执行自动自愈修复（第 ${healAttempt}/${maxHealAttempts} 轮）。`,
        `原始任务目标：\n${basePrompt}`,
        `上一轮校验失败诊断：\n${diagnosticBlock}`,
        "请直接基于当前 Worktree 已有代码精准修复上述失败项，不要回退已完成的正确改动，并确保编译、类型检查与测试全部通过。",
      ].join("\n\n");
    }

    const diff = await inspectWorktreeInboxDiff(task.worktreePath).catch(() => ({
      diffFilesCount: 0,
      diffInsertions: 0,
      diffDeletions: 0,
      changedFiles: [],
      diffPatch: "",
      truncated: false,
    }));

    const summaryText = (lastInv?.outputLines ?? [])
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-6)
      .join("\n")
      .slice(0, 1200);

    const finalSuccess = Boolean(lastInv?.success);
    const finalGatePassed = lastGate ? lastGate.passed : null;
    const finalError = !finalSuccess
      ? lastInv?.errorLines.slice(-4).join("\n") || "引擎执行失败"
      : finalGatePassed === false
        ? `自动自愈 ${healAttempt} 轮后 M1 硬验证仍未通过，请查看诊断并决定打回或人工介入`
        : null;

    const updated = await invoke<WorktreeInboxTask>("worktree_inbox_update_task", {
      input: {
        taskId: task.id,
        status: finalSuccess ? "ready_for_review" : "failed",
        sessionId: lastInv?.invocationKey ?? null,
        verificationRunId: lastGate?.id ?? null,
        gatePassed: finalGatePassed,
        diffFilesCount: diff.diffFilesCount,
        diffInsertions: diff.diffInsertions,
        diffDeletions: diff.diffDeletions,
        summary: summaryText || null,
        durationMs: Date.now() - startedAt,
        errorMessage: finalError,
        activeEngine: currentEngine,
        healAttempts: healAttempt,
        maxHealAttempts,
        fallbackHistoryJson: history.length > 0 ? JSON.stringify(history) : null,
      },
    });

    // 分级自治策略：低风险全绿产出按仓库/全局策略自动入队合入或自动提 PR
    if (
      finalSuccess &&
      finalGatePassed !== false &&
      options?.skipAutoAction !== true &&
      updated.status === "ready_for_review"
    ) {
      const risk = await evaluateWorktreeTaskRisk(updated.id).catch(() => null);
      if (risk && risk.recommendedAction === "auto_merge") {
        history.push({
          round: healAttempt,
          phase: "autonomy_gate",
          engine: currentEngine,
          passed: true,
          reason: `低风险自治放行（${risk.reasons.join("；") || "满足全绿低风险阈值"}），自动加入 Merge Queue`,
          timestamp: Date.now(),
        });
        await invoke("worktree_inbox_update_task", {
          input: {
            taskId: updated.id,
            fallbackHistoryJson: JSON.stringify(history),
          },
        }).catch(() => {});
        void enqueueWorktreeInboxMerge({ task: updated, strategy: "merge" }).catch(() => {});
      } else if (risk && risk.recommendedAction === "auto_pr" && updated.prNumber === null) {
        history.push({
          round: healAttempt,
          phase: "autonomy_gate",
          engine: currentEngine,
          passed: true,
          reason: `低风险自治放行（${risk.reasons.join("；") || "满足全绿低风险阈值"}），自动推送并创建 PR`,
          timestamp: Date.now(),
        });
        await invoke("worktree_inbox_update_task", {
          input: {
            taskId: updated.id,
            fallbackHistoryJson: JSON.stringify(history),
          },
        }).catch(() => {});
        void import("./worktreePr")
          .then(({ createPrForWorktreeTask }) =>
            createPrForWorktreeTask({ task: updated, autoFixEnabled: true }),
          )
          .catch(() => {});
      }
    }

    return updated;
  } catch (err) {
    return invoke<WorktreeInboxTask>("worktree_inbox_update_task", {
      input: {
        taskId: task.id,
        status: "failed",
        durationMs: Date.now() - startedAt,
        activeEngine: currentEngine,
        healAttempts: healAttempt,
        fallbackHistoryJson: history.length > 0 ? JSON.stringify(history) : null,
        errorMessage: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

/**
 * 将任务加入仓库级串行 Merge Queue：
 * 1. 按仓库串行排队，避免并发 git merge 踩踏
 * 2. 自动将 Worktree 分支 Rebase 到主仓库最新 HEAD
 * 3. 若命中冲突：自动拉起 AI Agent 在隔离 Worktree 内消解冲突标记并继续 Rebase（最多 maxRebaseRounds 轮）
 * 4. 解冲突完成后自动在隔离 Worktree 复跑 M1 硬验证门闸（未通过时保护主分支，不强行合入）
 * 5. 验证通过后无冲突合入主仓库并自动清理临时 Worktree 与分支
 */
export async function enqueueWorktreeInboxMerge(params: {
  task: WorktreeInboxTask;
  strategy?: "merge" | "cherry_pick";
  maxRebaseRounds?: number;
  timeoutMs?: number;
}): Promise<AcceptWorktreeInboxResult> {
  const strategy = params.strategy ?? "merge";
  const maxRebaseRounds = params.maxRebaseRounds ?? 2;
  const timeoutMs = params.timeoutMs ?? 300_000;
  const repoKey = params.task.repositoryPath.trim().replace(/[\\/]+$/, "");

  await invoke("worktree_inbox_update_task", {
    input: {
      taskId: params.task.id,
      status: "merge_queued",
      mergeQueueStatus: "queued",
      mergeStrategy: strategy,
      clearMergeQueueError: true,
      errorMessage: null,
    },
  });

  const prevChain = repoMergeQueues.get(repoKey) ?? Promise.resolve();

  let resolveResult!: (res: AcceptWorktreeInboxResult) => void;
  let rejectResult!: (err: unknown) => void;
  const resultPromise = new Promise<AcceptWorktreeInboxResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const nextChain = prevChain
    .catch(() => {})
    .then(async () => {
      const history = parseWorktreeAutoHistory(params.task.fallbackHistoryJson);
      const engine = (params.task.activeEngine || params.task.engine || "claude") as SessionExecutionEngine;
      let rebaseRound = params.task.rebaseAttempts ?? 0;
      let hadConflicts = false;

      try {
        await invoke("worktree_inbox_update_task", {
          input: {
            taskId: params.task.id,
            status: "merge_queued",
            mergeQueueStatus: "rebasing",
            mergeStrategy: strategy,
          },
        });

        let rebaseRes = await rebaseWorktreeInboxTask(params.task.id);

        let localConflictRound = 0;
        while (rebaseRes.status === "conflicts" && localConflictRound < maxRebaseRounds) {
          hadConflicts = true;
          localConflictRound += 1;
          rebaseRound += 1;

          history.push({
            round: rebaseRound,
            phase: "rebase_conflict",
            engine,
            passed: null,
            reason: `Rebase 命中 ${rebaseRes.conflictFiles.length} 个冲突文件（${rebaseRes.conflictFiles.slice(0, 4).join(", ")}），启动 AI 自动解冲突`,
            timestamp: Date.now(),
          });

          await invoke("worktree_inbox_update_task", {
            input: {
              taskId: params.task.id,
              status: "merge_queued",
              mergeQueueStatus: "resolving_conflicts",
              conflictFilesJson: JSON.stringify(rebaseRes.conflictFiles),
              rebaseAttempts: rebaseRound,
              fallbackHistoryJson: JSON.stringify(history),
            },
          });

          const conflictPrompt = [
            `你正在隔离 Worktree（${params.task.worktreePath}）的 Merge Queue 中执行自动解冲突（第 ${localConflictRound}/${maxRebaseRounds} 轮）。`,
            `本分支原始目标：${params.task.title}\n${params.task.prompt}`,
            `以下文件在 Rebase 到主分支最新 HEAD（${rebaseRes.targetHead.slice(0, 10)}）时发生冲突：\n- ${rebaseRes.conflictFiles.join("\n- ")}`,
            rebaseRes.conflictPreview
              ? `冲突代码片段预览：\n${rebaseRes.conflictPreview}`
              : "",
            "要求：\n1. 打开并完整解决上述所有冲突文件，彻底清除 `<<<<<<<` / `=======` / `>>>>>>>` 冲突标记。\n2. 同时保留主分支最新改动与当前任务的正确功能实现。\n3. 修改保存即可，不要手动执行 `git rebase --abort` 或切换分支。",
          ]
            .filter(Boolean)
            .join("\n\n");

          const resolveInv = await executeSessionEngineAndWait({
            executionEngine: engine,
            repositoryPath: params.task.worktreePath,
            prompt: conflictPrompt,
            model: engine === params.task.engine ? (params.task.model ?? undefined) : undefined,
            timeoutMs,
          });

          if (!resolveInv.success) {
            throw new Error(
              `AI 自动解冲突执行失败：${resolveInv.errorLines.slice(-3).join(" / ") || "引擎异常"}`,
            );
          }

          rebaseRes = await continueWorktreeInboxRebase(params.task.id);
        }

        if (rebaseRes.status === "conflicts") {
          await abortWorktreeInboxRebase(params.task.id).catch(() => {});
          const conflictMsg = `自动解冲突 ${maxRebaseRounds} 轮后仍存在冲突（${rebaseRes.conflictFiles.join(", ")}），已安全中止 Rebase`;
          history.push({
            round: rebaseRound,
            phase: "rebase_conflict",
            engine,
            passed: false,
            reason: conflictMsg,
            timestamp: Date.now(),
          });
          await invoke("worktree_inbox_update_task", {
            input: {
              taskId: params.task.id,
              status: "ready_for_review",
              mergeQueueStatus: "conflict_failed",
              conflictFilesJson: JSON.stringify(rebaseRes.conflictFiles),
              rebaseAttempts: rebaseRound,
              mergeQueueError: conflictMsg,
              fallbackHistoryJson: JSON.stringify(history),
            },
          });
          throw new Error(conflictMsg);
        }

        // 若经过冲突消解，合入前必须在隔离 Worktree 复跑一轮 M1 硬验证门闸，绝不把坏代码合进主分支
        if (hadConflicts) {
          await invoke("worktree_inbox_update_task", {
            input: {
              taskId: params.task.id,
              status: "merge_queued",
              mergeQueueStatus: "re_verifying",
              clearMergeQueueError: true,
              fallbackHistoryJson: JSON.stringify(history),
            },
          });

          let recheckGate: HarnessVerificationRun | null = null;
          try {
            recheckGate = await runVerificationGate({
              repositoryPath: params.task.repositoryPath,
              cwdOverride: params.task.worktreePath,
              triggerKind: "worktree_inbox",
              resolveAttribution: false,
            });
          } catch {
            // 未配置检查项时放行
          }

          if (recheckGate && !recheckGate.passed) {
            const failLabels = recheckGate.checksResult
              .filter((c) => !c.passed && !c.skipped)
              .map((c) => c.label)
              .join("、");
            const msg = `解冲突后 M1 硬验证复检未通过（${failLabels || "检查失败"}），已拦截合入以保护主分支`;
            history.push({
              round: rebaseRound,
              phase: "post_rebase_verify",
              engine,
              passed: false,
              reason: msg,
              timestamp: Date.now(),
            });
            await invoke("worktree_inbox_update_task", {
              input: {
                taskId: params.task.id,
                status: "ready_for_review",
                verificationRunId: recheckGate.id,
                gatePassed: false,
                mergeQueueStatus: "conflict_failed",
                mergeQueueError: msg,
                fallbackHistoryJson: JSON.stringify(history),
              },
            });
            throw new Error(msg);
          }

          history.push({
            round: rebaseRound,
            phase: "post_rebase_verify",
            engine,
            passed: true,
            reason: "冲突消解完成且 M1 硬验证复检通过",
            timestamp: Date.now(),
          });
        }

        const accepted = await acceptWorktreeInboxTask({
          taskId: params.task.id,
          strategy,
        });

        history.push({
          round: rebaseRound,
          phase: "merged",
          engine,
          passed: true,
          reason: `已通过 Merge Queue（${strategy === "cherry_pick" ? "Cherry-pick" : "Merge"}）无冲突合入主分支`,
          timestamp: Date.now(),
        });

        await invoke("worktree_inbox_update_task", {
          input: {
            taskId: params.task.id,
            status: "merged",
            mergeQueueStatus: "merged",
            mergeStrategy: strategy,
            clearMergeQueueError: true,
            fallbackHistoryJson: JSON.stringify(history),
          },
        }).catch(() => {});

        resolveResult(accepted);
      } catch (err) {
        await abortWorktreeInboxRebase(params.task.id).catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        await invoke("worktree_inbox_update_task", {
          input: {
            taskId: params.task.id,
            status: "ready_for_review",
            mergeQueueStatus: "conflict_failed",
            mergeQueueError: msg,
            fallbackHistoryJson: history.length > 0 ? JSON.stringify(history) : null,
          },
        }).catch(() => {});
        rejectResult(err);
      }
    });

  const trackedChain = nextChain.finally(() => {
    if (repoMergeQueues.get(repoKey) === trackedChain) {
      repoMergeQueues.delete(repoKey);
    }
  });
  repoMergeQueues.set(repoKey, trackedChain);
  return resultPromise;
}

/** 批量将多个待验收任务依次加入各自仓库的串行 Merge Queue。 */
export async function enqueueBatchWorktreeInboxMerge(
  tasks: WorktreeInboxTask[],
  strategy: "merge" | "cherry_pick" = "merge",
): Promise<{ succeeded: number; failed: { taskId: string; title: string; error: string }[] }> {
  let succeeded = 0;
  const failed: { taskId: string; title: string; error: string }[] = [];

  await Promise.all(
    tasks.map(async (task) => {
      try {
        await enqueueWorktreeInboxMerge({ task, strategy });
        succeeded += 1;
      } catch (err) {
        failed.push({
          taskId: task.id,
          title: task.title,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );

  return { succeeded, failed };
}

/** 批量并行派发多个隔离 Worktree 任务（支持跨任务 DAG 依赖链；派发前校验并发与 24h 日预算熔断，无前置依赖的任务立即并行启动，有前置依赖的保持 queued 等待解锁）。 */
export async function launchParallelWorktreeTasks(
  specs: CreateWorktreeInboxTaskInput[],
  options?: { enableEngineFallback?: boolean; bypassBudgetCheck?: boolean },
): Promise<WorktreeInboxTask[]> {
  if (specs.length === 0) return [];

  if (!options?.bypassBudgetCheck) {
    const totalByRepo = new Map<string, number>();
    const immediateByRepo = new Map<string, number>();
    for (const spec of specs) {
      const key = spec.repositoryPath.trim();
      totalByRepo.set(key, (totalByRepo.get(key) ?? 0) + 1);
      const hasDep =
        Boolean(spec.dependsOnTaskId) ||
        (typeof spec.dependsOnIndex === "number" && spec.dependsOnIndex >= 0);
      if (!hasDep) {
        immediateByRepo.set(key, (immediateByRepo.get(key) ?? 0) + 1);
      }
    }
    for (const [repoPath, totalCount] of totalByRepo.entries()) {
      const immediateCount = immediateByRepo.get(repoPath) ?? 0;
      const budget = await checkWorktreeBudget(repoPath);
      if (!budget.canDispatch) {
        throw new Error(
          budget.blockedReason || "已触发并发或 24h 日预算熔断，暂不允许继续派发",
        );
      }
      if (budget.activeRunningCount + immediateCount > budget.maxConcurrentWorktrees) {
        throw new Error(
          `本次立即启动 ${immediateCount} 路任务将超出并发上限（当前活跃 ${budget.activeRunningCount}/${budget.maxConcurrentWorktrees}），请减少并发路数或使用前置依赖排队`,
        );
      }
      if (budget.todayTaskCount + totalCount > budget.dailyTaskBudget) {
        throw new Error(
          `本次派发 ${totalCount} 路任务将超出 24h 日预算上限（近 24h 已执行 ${budget.todayTaskCount}/${budget.dailyTaskBudget}）`,
        );
      }
    }
  }

  const created: WorktreeInboxTask[] = [];
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i];
    const depId =
      spec.dependsOnTaskId ??
      (typeof spec.dependsOnIndex === "number" &&
      spec.dependsOnIndex >= 0 &&
      spec.dependsOnIndex < created.length
        ? created[spec.dependsOnIndex].id
        : null);
    const task = await createWorktreeInboxTask({
      ...spec,
      dependsOnTaskId: depId,
    });
    created.push(task);
  }

  for (const task of created) {
    if (!task.dependsOnTaskId) {
      void executeWorktreeInboxTask(task, {
        enableEngineFallback: options?.enableEngineFallback ?? true,
      });
    }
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
