import { invoke } from "@tauri-apps/api/core";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { isTauriIpcAlive } from "../utils/tauriEnv";
import { resolveEvolvingHarnessContextForTurn } from "./evolvingContextExtras";
import { runVerificationGate } from "./harnessVerification";
import { executeSessionEngineAndWait } from "./sessionEngineInvocation";

export type ArenaTaskCategory =
  | "general"
  | "bugfix"
  | "feature"
  | "refactor"
  | "test"
  | "docs";

export interface ArenaEngineSpec {
  engine: SessionExecutionEngine;
  model?: string | null;
}

export interface CreateArenaRunInput {
  repositoryPath: string;
  prompt: string;
  taskCategory?: ArenaTaskCategory;
  engines: ArenaEngineSpec[];
}

export interface HarnessArenaRun {
  id: string;
  repositoryPath: string;
  prompt: string;
  taskCategory: ArenaTaskCategory;
  baseCommit: string;
  status: "running" | "completed" | "failed" | "cancelled";
  winnerEntryId: string | null;
  createdAt: number;
  finishedAt: number | null;
}

export interface HarnessArenaEntry {
  id: string;
  arenaRunId: string;
  engine: string;
  model: string | null;
  sessionId: string | null;
  worktreePath: string;
  branchName: string;
  status: "queued" | "running" | "verifying" | "completed" | "failed" | "cancelled";
  verificationRunId: string | null;
  gatePassed: boolean | null;
  ocrIssueCount: number | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number | null;
  diffFilesCount: number;
  diffInsertions: number;
  diffDeletions: number;
  errorMessage: string | null;
  createdAt: number;
  finishedAt: number | null;
}

export interface HarnessArenaRunDetail {
  run: HarnessArenaRun;
  entries: HarnessArenaEntry[];
}

export interface AdoptArenaResult {
  arenaRunId: string;
  winnerEntryId: string;
  strategy: "merge" | "cherry_pick";
  cleanedWorktrees: number;
}

export interface EngineRecommendation {
  engine: string;
  model: string;
  taskCategory: string;
  sampleCount: number;
  gatePassRate: number;
  winRate: number;
  avgDurationMs: number;
  avgCostUsd: number;
  score: number;
  reason: string;
}

export interface WorktreeDiffStat {
  diffFilesCount: number;
  diffInsertions: number;
  diffDeletions: number;
}

export interface ArenaProgressEvent {
  arenaRunId: string;
  entryId: string;
  engine: string;
  phase: "preparing" | "running" | "verifying" | "completed" | "failed";
}

export async function createArenaRun(
  input: CreateArenaRunInput,
): Promise<HarnessArenaRunDetail> {
  return invoke<HarnessArenaRunDetail>("harness_create_arena_run", {
    input: {
      repositoryPath: input.repositoryPath,
      prompt: input.prompt,
      taskCategory: input.taskCategory ?? "general",
      engines: input.engines.map((e) => ({
        engine: e.engine,
        model: e.model ?? null,
      })),
    },
  });
}

export async function listArenaRuns(
  repositoryPath: string,
  limit = 20,
): Promise<HarnessArenaRun[]> {
  if (!isTauriIpcAlive() || !repositoryPath.trim()) return [];
  return invoke<HarnessArenaRun[]>("harness_list_arena_runs", {
    repositoryPath,
    limit,
  });
}

export async function getArenaRunDetail(
  arenaRunId: string,
): Promise<HarnessArenaRunDetail> {
  return invoke<HarnessArenaRunDetail>("harness_get_arena_run_detail", {
    arenaRunId,
  });
}

export async function adoptArenaWinner(params: {
  arenaRunId: string;
  winnerEntryId: string;
  strategy?: "merge" | "cherry_pick";
}): Promise<AdoptArenaResult> {
  return invoke<AdoptArenaResult>("harness_adopt_arena_winner", {
    arenaRunId: params.arenaRunId,
    winnerEntryId: params.winnerEntryId,
    strategy: params.strategy ?? "merge",
  });
}

export async function cleanupArenaRunWorktrees(arenaRunId: string): Promise<number> {
  return invoke<number>("harness_cleanup_arena_run_worktrees", { arenaRunId });
}

export async function recommendEngines(
  repositoryPath: string,
  taskCategory?: ArenaTaskCategory | null,
): Promise<EngineRecommendation[]> {
  if (!isTauriIpcAlive() || !repositoryPath.trim()) return [];
  return invoke<EngineRecommendation[]>("harness_recommend_engines", {
    repositoryPath,
    taskCategory: taskCategory ?? null,
  });
}

/**
 * 并行多引擎 Arena 编排器：
 * 1. 创建 Arena 运行记录与各引擎隔离分支/Worktree 规划
 * 2. 并行执行全部参赛引擎（各自独立 Git Worktree + M2 Harness 上下文注入）
 * 3. 在每个 Worktree 上独立执行 M1 硬验证门闸与 Git Diff 统计
 * 4. 汇总并更新仓库级引擎画像 `repo_engine_profiles`
 */
export async function runMultiEngineArena(params: {
  repositoryPath: string;
  prompt: string;
  taskCategory?: ArenaTaskCategory;
  engines: ArenaEngineSpec[];
  timeoutMsPerEngine?: number;
  onProgress?: (event: ArenaProgressEvent) => void;
}): Promise<HarnessArenaRunDetail> {
  const detail = await createArenaRun({
    repositoryPath: params.repositoryPath,
    prompt: params.prompt,
    taskCategory: params.taskCategory ?? "general",
    engines: params.engines,
  });

  const timeoutMs = params.timeoutMsPerEngine ?? 360_000;

  await Promise.all(
    detail.entries.map(async (entry) => {
      const startedAt = Date.now();
      const engine = entry.engine as SessionExecutionEngine;
      try {
        params.onProgress?.({
          arenaRunId: detail.run.id,
          entryId: entry.id,
          engine: entry.engine,
          phase: "preparing",
        });

        await invoke("harness_prepare_arena_worktree", {
          repositoryPath: detail.run.repositoryPath,
          baseCommit: detail.run.baseCommit,
          branchName: entry.branchName,
          worktreePath: entry.worktreePath,
        });

        await invoke("harness_update_arena_entry", {
          input: {
            entryId: entry.id,
            status: "running",
          },
        });

        params.onProgress?.({
          arenaRunId: detail.run.id,
          entryId: entry.id,
          engine: entry.engine,
          phase: "running",
        });

        const harnessCtx = await resolveEvolvingHarnessContextForTurn({
          repositoryPath: detail.run.repositoryPath,
          sessionId: "",
          turnKey: `arena_${detail.run.id}_${entry.id}`,
          userPrompt: params.prompt,
          engine,
        }).catch(() => ({ promptBlock: null, injectedAssets: [] }));

        const effectivePrompt = harnessCtx.promptBlock
          ? `${harnessCtx.promptBlock}\n\n${params.prompt}`
          : params.prompt;

        const inv = await executeSessionEngineAndWait({
          executionEngine: engine,
          repositoryPath: entry.worktreePath,
          prompt: effectivePrompt,
          model: entry.model ?? undefined,
          timeoutMs,
        });

        await invoke("harness_update_arena_entry", {
          input: {
            entryId: entry.id,
            status: "verifying",
            sessionId: inv.invocationKey ?? null,
          },
        });

        params.onProgress?.({
          arenaRunId: detail.run.id,
          entryId: entry.id,
          engine: entry.engine,
          phase: "verifying",
        });

        let verificationRunId: string | null = null;
        let gatePassed: boolean | null = null;
        try {
          const gate = await runVerificationGate({
            repositoryPath: detail.run.repositoryPath,
            cwdOverride: entry.worktreePath,
            triggerKind: "arena",
            resolveAttribution: false,
          });
          verificationRunId = gate.id;
          gatePassed = gate.passed;
        } catch {
          // 若仓库未启用任何硬验证检查项，保持 gatePassed = null，不阻断 Arena 对比
        }

        const diffStat = await invoke<WorktreeDiffStat>(
          "harness_collect_worktree_diff_stat",
          { worktreePath: entry.worktreePath },
        ).catch(() => ({
          diffFilesCount: 0,
          diffInsertions: 0,
          diffDeletions: 0,
        }));

        const inputTokens = Math.ceil(effectivePrompt.length / 4);
        const outputTokens = Math.ceil(inv.outputLines.join("\n").length / 4);
        const estimatedCostUsd = Number(
          (((inputTokens * 3 + outputTokens * 15) / 1_000_000)).toFixed(4),
        );

        await invoke("harness_update_arena_entry", {
          input: {
            entryId: entry.id,
            status: inv.success ? "completed" : "failed",
            sessionId: inv.invocationKey ?? null,
            verificationRunId,
            gatePassed,
            durationMs: Date.now() - startedAt,
            inputTokens,
            outputTokens,
            estimatedCostUsd,
            diffFilesCount: diffStat.diffFilesCount,
            diffInsertions: diffStat.diffInsertions,
            diffDeletions: diffStat.diffDeletions,
            errorMessage: inv.success
              ? null
              : inv.errorLines.slice(-3).join("\n") || "引擎执行失败",
          },
        });

        params.onProgress?.({
          arenaRunId: detail.run.id,
          entryId: entry.id,
          engine: entry.engine,
          phase: inv.success ? "completed" : "failed",
        });
      } catch (err) {
        await invoke("harness_update_arena_entry", {
          input: {
            entryId: entry.id,
            status: "failed",
            durationMs: Date.now() - startedAt,
            errorMessage: err instanceof Error ? err.message : String(err),
          },
        }).catch(() => {});

        params.onProgress?.({
          arenaRunId: detail.run.id,
          entryId: entry.id,
          engine: entry.engine,
          phase: "failed",
        });
      }
    }),
  );

  return invoke<HarnessArenaRunDetail>("harness_finalize_arena_run", {
    arenaRunId: detail.run.id,
    status: "completed",
  });
}
