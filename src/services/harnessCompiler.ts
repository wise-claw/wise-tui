import { invoke } from "@tauri-apps/api/core";
import { isTauriIpcAlive } from "../utils/tauriEnv";
import type { HarnessSkillDraft } from "./harnessEvolution";

export interface HarnessSkillMetric {
  repositoryPath: string;
  skillId: string;
  description: string | null;
  relativePath: string | null;
  installed: boolean;
  catalogInjectedCount: number;
  actualLoadedCount: number;
  hardPassCount: number;
  hardFailCount: number;
  selectionRate: number;
  hardPassRate: number | null;
  lastLoadedAt: number | null;
  lifecycleStatus: "active" | "refine_suggested" | "retire_suggested" | "retired";
  updatedAt: number;
}

export interface ResolveAttributionV2Input {
  repositoryPath: string;
  sessionId: string;
  outcome: "helpful" | "harmful" | "neutral";
  evidenceSource?: "soft" | "hard_gate";
  verificationRunId?: string | null;
  loadedSkillIds?: string[];
}

export interface AttributionResolutionSummary {
  resolvedExperiences: number;
  resolvedSkills: number;
}

export interface CompilerTargetSpec {
  targetEngine: "claude" | "codex" | "cursor" | "deepseek" | "codebuddy" | "opencode" | "gemini" | "qoder" | "antigravity";
  targetRelPath: string;
}

export interface CompilerSyncPreview {
  targetEngine: string;
  targetRelPath: string;
  currentContent: string | null;
  proposedContent: string;
  currentSha256: string | null;
  hasConflict: boolean;
  changed: boolean;
  estimatedTokenDelta: number;
  proposedLineCount: number;
  overBudget: boolean;
}

export interface CompilerSyncApplyResult {
  batchId: string;
  repositoryPath: string;
  appliedTargets: CompilerTargetSpec[];
  skippedUnchangedCount: number;
}

export async function listSkillMetrics(repositoryPath: string): Promise<HarnessSkillMetric[]> {
  if (!isTauriIpcAlive() || !repositoryPath.trim()) return [];
  return invoke<HarnessSkillMetric[]>("harness_list_skill_metrics", { repositoryPath });
}

export async function resolveSessionAttributionV2(
  input: ResolveAttributionV2Input,
): Promise<AttributionResolutionSummary> {
  if (!isTauriIpcAlive() || !input.repositoryPath.trim() || !input.sessionId.trim()) {
    return { resolvedExperiences: 0, resolvedSkills: 0 };
  }
  return invoke<AttributionResolutionSummary>("harness_resolve_session_attribution_v2", {
    input: {
      repositoryPath: input.repositoryPath,
      sessionId: input.sessionId,
      outcome: input.outcome,
      evidenceSource: input.evidenceSource ?? "soft",
      verificationRunId: input.verificationRunId ?? null,
      loadedSkillIds: input.loadedSkillIds ?? [],
    },
  });
}

export async function retireInstalledSkill(
  repositoryPath: string,
  skillId: string,
): Promise<HarnessSkillDraft> {
  return invoke<HarnessSkillDraft>("harness_retire_installed_skill", {
    repositoryPath,
    skillId,
  });
}

export async function previewCompilerSync(
  repositoryPath: string,
  targets?: CompilerTargetSpec[] | null,
): Promise<CompilerSyncPreview[]> {
  if (!isTauriIpcAlive() || !repositoryPath.trim()) return [];
  return invoke<CompilerSyncPreview[]>("harness_preview_compiler_sync", {
    repositoryPath,
    targets: targets ?? null,
  });
}

export async function applyCompilerSync(
  repositoryPath: string,
  targets?: CompilerTargetSpec[] | null,
  forceOnConflict = false,
): Promise<CompilerSyncApplyResult> {
  return invoke<CompilerSyncApplyResult>("harness_apply_compiler_sync", {
    repositoryPath,
    targets: targets ?? null,
    forceOnConflict,
  });
}

export async function rollbackCompilerSync(
  repositoryPath: string,
  syncBatchId: string,
): Promise<number> {
  return invoke<number>("harness_rollback_compiler_sync", {
    repositoryPath,
    syncBatchId,
  });
}
