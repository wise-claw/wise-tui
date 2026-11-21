import { invoke } from "@tauri-apps/api/core";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { ClaudeSession } from "../types";
import { isTauriIpcAlive } from "../utils/tauriEnv";
import { runVerificationGate } from "./harnessVerification";
import { executeSessionEngineAndWait } from "./sessionEngineInvocation";
import { buildTrajectoryDigestFromSession } from "./trajectoryDigest";

export interface HarnessEvalCase {
  id: string;
  repositoryPath: string;
  title: string;
  prompt: string;
  baseCommit: string | null;
  verificationCheckIds: string[];
  tags: string[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertEvalCaseInput {
  id?: string | null;
  repositoryPath: string;
  title: string;
  prompt: string;
  baseCommit?: string | null;
  verificationCheckIds?: string[];
  tags?: string[];
  enabled?: boolean;
}

export interface HarnessEvalRun {
  id: string;
  repositoryPath: string;
  targetKind: "skill_draft" | "rule_proposal" | "experience" | "manual_suite";
  targetId: string | null;
  engine: string;
  model: string | null;
  status: "running" | "completed" | "failed" | "cancelled";
  baselinePassRate: number;
  candidatePassRate: number;
  regressedCaseCount: number;
  improvedCaseCount: number;
  avgTokenDelta: number;
  verdict: "pending" | "pass" | "regressed" | "inconclusive";
  createdAt: number;
  finishedAt: number | null;
}

export interface HarnessEvalCaseResult {
  id: string;
  evalRunId: string;
  caseId: string;
  arm: "baseline" | "candidate";
  passed: boolean;
  verificationRunId: string | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  diffStat: Record<string, unknown>;
  errorMessage: string | null;
  createdAt: number;
}

export interface HarnessEvalRunDetail {
  run: HarnessEvalRun;
  results: HarnessEvalCaseResult[];
}

export interface EvalWorktreeHandle {
  repoRoot: string;
  worktreePath: string;
  baseCommit: string;
}

export interface EvalProgressEvent {
  evalRunId: string;
  completedArms: number;
  totalArms: number;
  currentCaseTitle: string;
  currentArm: "baseline" | "candidate";
}

export async function upsertEvalCase(input: UpsertEvalCaseInput): Promise<HarnessEvalCase> {
  return invoke<HarnessEvalCase>("harness_upsert_eval_case", {
    input: {
      id: input.id ?? null,
      repositoryPath: input.repositoryPath,
      title: input.title,
      prompt: input.prompt,
      baseCommit: input.baseCommit ?? null,
      verificationCheckIds: input.verificationCheckIds ?? [],
      tags: input.tags ?? [],
      enabled: input.enabled ?? true,
    },
  });
}

export async function listEvalCases(repositoryPath: string): Promise<HarnessEvalCase[]> {
  if (!isTauriIpcAlive() || !repositoryPath.trim()) return [];
  return invoke<HarnessEvalCase[]>("harness_list_eval_cases", { repositoryPath });
}

export async function deleteEvalCase(id: string): Promise<boolean> {
  return invoke<boolean>("harness_delete_eval_case", { id });
}

export async function listEvalRuns(
  repositoryPath: string,
  limit = 20,
): Promise<HarnessEvalRun[]> {
  if (!isTauriIpcAlive() || !repositoryPath.trim()) return [];
  return invoke<HarnessEvalRun[]>("harness_list_eval_runs", { repositoryPath, limit });
}

export async function getEvalRunDetail(evalRunId: string): Promise<HarnessEvalRunDetail> {
  return invoke<HarnessEvalRunDetail>("harness_get_eval_run_detail", { evalRunId });
}

export async function cancelEvalRun(evalRunId: string): Promise<boolean> {
  return invoke<boolean>("harness_cancel_eval_run", { evalRunId });
}

/** 将历史/当前会话一键提取为留出集回归用例草稿。 */
export function buildEvalCaseDraftFromSession(
  session: Pick<ClaudeSession, "id" | "repositoryPath" | "messages" | "executionEngine" | "status" | "threadName" | "diskPreview">,
): UpsertEvalCaseInput {
  const digest = buildTrajectoryDigestFromSession({ session });
  const title = (session.threadName?.trim() || session.diskPreview?.trim() || digest.userGoal.slice(0, 48) || "会话回归用例").trim();
  return {
    repositoryPath: session.repositoryPath,
    title,
    prompt: digest.userGoal || title,
    tags: digest.touchedPaths.slice(0, 3).map((p) => p.split("/")[0] || "repo"),
    enabled: true,
  };
}

/**
 * 串行编排留出集回归评测（Baseline vs Candidate）：
 * 每个用例在独立 detached Worktree 中执行，执行完毕 100% 清理 Worktree，绝不污染主工作区。
 */
export async function runFrozenEvalSuite(params: {
  repositoryPath: string;
  targetKind: "skill_draft" | "rule_proposal" | "experience" | "manual_suite";
  targetId?: string | null;
  engine: SessionExecutionEngine;
  model?: string | null;
  caseIds?: string[];
  timeoutMsPerArm?: number;
  signal?: AbortSignal;
  onProgress?: (event: EvalProgressEvent) => void;
}): Promise<HarnessEvalRunDetail> {
  const allCases = await listEvalCases(params.repositoryPath);
  const selectedCases = allCases.filter((c) => {
    if (!c.enabled) return false;
    if (params.caseIds && params.caseIds.length > 0) {
      return params.caseIds.includes(c.id);
    }
    return true;
  });
  if (selectedCases.length === 0) {
    throw new Error("当前仓库没有已启用的留出集回归用例，请先添加或从会话导入用例");
  }

  const run = await invoke<HarnessEvalRun>("harness_create_eval_run", {
    input: {
      repositoryPath: params.repositoryPath,
      targetKind: params.targetKind,
      targetId: params.targetId ?? null,
      engine: params.engine,
      model: params.model ?? null,
    },
  });

  const totalArms = selectedCases.length * 2;
  let completedArms = 0;
  let cancelled = false;
  const timeoutMs = params.timeoutMsPerArm ?? 300_000;

  try {
    for (const evalCase of selectedCases) {
      for (const arm of ["baseline", "candidate"] as const) {
        if (params.signal?.aborted) {
          cancelled = true;
          break;
        }
        params.onProgress?.({
          evalRunId: run.id,
          completedArms,
          totalArms,
          currentCaseTitle: evalCase.title,
          currentArm: arm,
        });

        const startedAt = Date.now();
        const slug = `${run.id.slice(-8)}_${evalCase.id.slice(-6)}_${arm}`;
        let wt: EvalWorktreeHandle | null = null;
        try {
          wt = await invoke<EvalWorktreeHandle>("harness_prepare_eval_worktree", {
            repositoryPath: params.repositoryPath,
            baseCommit: evalCase.baseCommit ?? null,
            slug,
            applyCandidate: arm === "candidate",
            targetKind: params.targetKind,
            targetId: params.targetId ?? null,
          });

          const inv = await executeSessionEngineAndWait({
            executionEngine: params.engine,
            repositoryPath: wt.worktreePath,
            prompt: evalCase.prompt,
            model: params.model ?? undefined,
            timeoutMs,
          });

          const gate = await runVerificationGate({
            repositoryPath: params.repositoryPath,
            cwdOverride: wt.worktreePath,
            triggerKind: "eval",
            checkIds:
              evalCase.verificationCheckIds.length > 0
                ? evalCase.verificationCheckIds
                : null,
            resolveAttribution: false,
          });

          const outputChars = inv.outputLines.join("\n").length;
          await invoke("harness_record_eval_case_result", {
            input: {
              evalRunId: run.id,
              caseId: evalCase.id,
              arm,
              passed: inv.success && gate.passed,
              verificationRunId: gate.id,
              durationMs: Date.now() - startedAt,
              inputTokens: Math.ceil(evalCase.prompt.length / 4),
              outputTokens: Math.ceil(outputChars / 4),
              diffStat: { dirty: gate.dirty, requiredFailedCount: gate.requiredFailedCount },
              errorMessage: inv.success ? null : inv.errorLines.slice(-3).join("\n") || "执行失败",
            },
          });
        } catch (err) {
          await invoke("harness_record_eval_case_result", {
            input: {
              evalRunId: run.id,
              caseId: evalCase.id,
              arm,
              passed: false,
              verificationRunId: null,
              durationMs: Date.now() - startedAt,
              inputTokens: 0,
              outputTokens: 0,
              diffStat: {},
              errorMessage: err instanceof Error ? err.message : String(err),
            },
          });
        } finally {
          if (wt) {
            await invoke("harness_cleanup_eval_worktree", {
              repoRoot: wt.repoRoot,
              worktreePath: wt.worktreePath,
            }).catch(() => {});
          }
          completedArms += 1;
        }
      }
      if (cancelled) break;
    }
  } finally {
    await invoke("harness_finalize_eval_run", {
      evalRunId: run.id,
      finalStatus: cancelled ? "cancelled" : "completed",
    }).catch(() => {});
  }

  return getEvalRunDetail(run.id);
}
