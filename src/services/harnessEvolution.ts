import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriIpcAlive } from "../utils/tauriEnv";
import { getAppSettingJson, setAppSettingJson } from "./appSettingsStore";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";

export const HARNESS_EVOLUTION_CHANGED_EVENT = "wise-harness-evolution-changed";
export const HARNESS_EVOLUTION_SETTINGS_KEY = "wise.harnessEvolutionSettings.v1";

export type ExperienceKind = "strategy" | "pitfall" | "fact" | "verification_cmd";
export type ExperienceOutcome = "success" | "failure" | "user_correction" | "unknown";
export type ExperienceTrust = "candidate" | "approved" | "verified" | "archived";

export interface ExperienceMemory {
  id: string;
  scope: "repository" | "project" | "global";
  scopeKey: string;
  kind: ExperienceKind;
  outcome: ExperienceOutcome;
  title: string;
  description: string;
  content: string;
  relatedPaths: string[];
  tags: string[];
  evidence: Record<string, unknown>;
  sourceSessionId: string | null;
  sourceEngine: string | null;
  sourceAttemptId: string | null;
  trust: ExperienceTrust;
  revision: number;
  dedupeKey: string;
  helpfulCount: number;
  harmfulCount: number;
  hitCount: number;
  lastHitAt: number | null;
  promotedRuleProposalId: string | null;
  expiresAt: number | null;
  deletedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateExperienceCandidateInput {
  scope?: "repository" | "project" | "global";
  repositoryPath: string;
  kind: ExperienceKind;
  outcome?: ExperienceOutcome;
  title: string;
  description: string;
  content: string;
  relatedPaths?: string[];
  tags?: string[];
  evidence?: Record<string, unknown>;
  sourceSessionId?: string | null;
  sourceEngine?: string | null;
  sourceAttemptId?: string | null;
  trust?: ExperienceTrust;
}

export interface UpdateExperienceInput {
  id: string;
  expectedRevision: number;
  title?: string;
  description?: string;
  content?: string;
  kind?: ExperienceKind;
  relatedPaths?: string[];
  tags?: string[];
  trust?: ExperienceTrust;
  changeNote?: string;
}

export interface RetrievedExperience {
  memory: ExperienceMemory;
  score: number;
  matchedPaths: string[];
}

export interface ConsolidateExperienceResult {
  memory: ExperienceMemory;
  action: "created" | "merged";
}

export interface HarnessSkillDraft {
  id: string;
  repositoryPath: string;
  skillId: string;
  name: string;
  description: string;
  action: "create" | "refine" | "retire";
  draftPath: string;
  targetRelPath: string;
  rationale: string;
  sourceSessionId: string | null;
  sourceEngine: string | null;
  status: "pending" | "installed" | "rejected" | "rolled_back" | "archived";
  snapshotPath: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateSkillDraftInput {
  repositoryPath: string;
  skillId: string;
  name?: string;
  description: string;
  bodyMarkdown: string;
  action?: "create" | "refine" | "retire";
  rationale?: string;
  sourceSessionId?: string | null;
  sourceEngine?: string | null;
}

export interface SkillDraftPreview {
  draft: HarnessSkillDraft;
  draftContent: string;
  installedContent: string | null;
  estimatedTokens: number;
}

export interface RepoSkillCatalogEntry {
  skillId: string;
  description: string;
  relativePath: string;
}

export type RuleProposalOperation =
  | "append_section"
  | "update_section"
  | "create_rule_file"
  | "prune_obsolete";

export interface HarnessRuleProposal {
  id: string;
  repositoryPath: string;
  targetRelPath: string;
  operation: RuleProposalOperation;
  sectionHeading: string | null;
  proposedContent: string;
  baseFileSha256: string | null;
  estimatedTokenDelta: number;
  rationale: string;
  sourceSessionIds: string[];
  sourceExperienceIds: string[];
  status: "pending" | "applied" | "rejected" | "rolled_back";
  backupPath: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateRuleProposalInput {
  repositoryPath: string;
  targetRelPath: string;
  operation: RuleProposalOperation;
  sectionHeading?: string | null;
  proposedContent: string;
  rationale?: string;
  sourceSessionIds?: string[];
  sourceExperienceIds?: string[];
}

export interface RuleProposalPreview {
  proposal: HarnessRuleProposal;
  currentContent: string | null;
  proposedFileContent: string;
  currentSha256: string | null;
  hasConflict: boolean;
  currentLineCount: number;
  proposedLineCount: number;
  budgetWarning: string | null;
}

export interface StaticRuleFileBudget {
  relativePath: string;
  exists: boolean;
  lineCount: number;
  estimatedTokens: number;
  overBudget: boolean;
}

export interface DistillationRunRecord {
  id: string;
  repositoryPath: string;
  sessionId: string;
  engine: string | null;
  triggerKind: "auto" | "manual";
  fromMessageIndex: number;
  toMessageIndex: number;
  lastMessageHash: string | null;
  verdict: string;
  status: "completed" | "skipped" | "failed";
  experiencesCreated: number;
  skillsCreated: number;
  rulesCreated: number;
  durationMs: number;
  errorMessage: string | null;
  createdAt: number;
}

export interface SessionDistillationCursor {
  sessionId: string;
  lastMessageIndex: number;
  lastMessageHash: string | null;
  lastRunAt: number | null;
}

export interface InjectionAssetRef {
  assetKind: "experience" | "skill";
  assetId: string;
  assetRevision: number;
}

export interface HarnessAuditLogEntry {
  id: string;
  repositoryPath: string;
  eventType: string;
  assetKind: string | null;
  assetId: string | null;
  summary: string;
  detail: Record<string, unknown>;
  createdAt: number;
}

export interface RepoHarnessHealthSummary {
  repositoryPath: string;
  experienceCandidateCount: number;
  experienceApprovedCount: number;
  experienceVerifiedCount: number;
  experienceArchivedCount: number;
  skillDraftPendingCount: number;
  skillInstalledCount: number;
  ruleProposalPendingCount: number;
  ruleProposalAppliedCount: number;
  totalPendingReviewCount: number;
  totalHelpfulHits: number;
  totalHarmfulHits: number;
  hardVerifiedAttributionCount: number;
  softAttributionCount: number;
  hardVerifiedAttributionRatio: number;
  staticRuleBudgets: StaticRuleFileBudget[];
}

export interface RepoHarnessEvolutionOverride {
  autoDistillEnabled?: boolean;
  autoInjectEnabled?: boolean;
  distillerEngine?: SessionExecutionEngine | null;
  distillerModel?: string | null;
}

export interface HarnessEvolutionSettings {
  /** 全局默认关闭，可一键开启或在单仓库覆盖。 */
  defaultAutoDistillEnabled: boolean;
  defaultAutoInjectEnabled: boolean;
  distillerEngine?: SessionExecutionEngine | null;
  distillerModel?: string | null;
  perRepository: Record<string, RepoHarnessEvolutionOverride>;
}

export const DEFAULT_HARNESS_EVOLUTION_SETTINGS: HarnessEvolutionSettings = {
  defaultAutoDistillEnabled: false,
  defaultAutoInjectEnabled: false,
  distillerEngine: null,
  distillerModel: null,
  perRepository: {},
};

let cachedSettings: HarnessEvolutionSettings | null = null;
const settingsListeners = new Set<(settings: HarnessEvolutionSettings) => void>();

export function normalizeHarnessRepoKey(repositoryPath: string): string {
  const trimmed = repositoryPath.trim().replace(/[\\/]+$/, "");
  return trimmed || "";
}

function normalizeSettings(raw: Partial<HarnessEvolutionSettings> | null | undefined): HarnessEvolutionSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_HARNESS_EVOLUTION_SETTINGS, perRepository: {} };
  }
  const perRepository: Record<string, RepoHarnessEvolutionOverride> = {};
  if (raw.perRepository && typeof raw.perRepository === "object") {
    for (const [k, v] of Object.entries(raw.perRepository)) {
      const normKey = normalizeHarnessRepoKey(k);
      if (!normKey || !v || typeof v !== "object") continue;
      perRepository[normKey] = {
        ...(typeof v.autoDistillEnabled === "boolean" ? { autoDistillEnabled: v.autoDistillEnabled } : {}),
        ...(typeof v.autoInjectEnabled === "boolean" ? { autoInjectEnabled: v.autoInjectEnabled } : {}),
        ...(v.distillerEngine !== undefined ? { distillerEngine: v.distillerEngine } : {}),
        ...(v.distillerModel !== undefined ? { distillerModel: v.distillerModel } : {}),
      };
    }
  }
  return {
    defaultAutoDistillEnabled: raw.defaultAutoDistillEnabled === true,
    defaultAutoInjectEnabled: raw.defaultAutoInjectEnabled === true,
    distillerEngine: raw.distillerEngine ?? null,
    distillerModel: raw.distillerModel ?? null,
    perRepository,
  };
}

export function resolveEffectiveRepoHarnessSettings(
  settings: HarnessEvolutionSettings,
  repositoryPath: string,
): {
  autoDistillEnabled: boolean;
  autoInjectEnabled: boolean;
  distillerEngine: SessionExecutionEngine | null;
  distillerModel: string | null;
} {
  const key = normalizeHarnessRepoKey(repositoryPath);
  const repoOverride = key ? settings.perRepository[key] : undefined;
  return {
    autoDistillEnabled: repoOverride?.autoDistillEnabled ?? settings.defaultAutoDistillEnabled,
    autoInjectEnabled: repoOverride?.autoInjectEnabled ?? settings.defaultAutoInjectEnabled,
    distillerEngine: repoOverride?.distillerEngine ?? settings.distillerEngine ?? null,
    distillerModel: repoOverride?.distillerModel ?? settings.distillerModel ?? null,
  };
}

export function getCachedHarnessEvolutionSettings(): HarnessEvolutionSettings {
  return cachedSettings ?? DEFAULT_HARNESS_EVOLUTION_SETTINGS;
}

export function subscribeHarnessEvolutionSettings(
  listener: (settings: HarnessEvolutionSettings) => void,
): () => void {
  settingsListeners.add(listener);
  return () => {
    settingsListeners.delete(listener);
  };
}

function notifySettingsListeners(next: HarnessEvolutionSettings) {
  cachedSettings = next;
  for (const listener of settingsListeners) {
    try {
      listener(next);
    } catch {
      // ignore subscriber failure
    }
  }
}

export async function loadHarnessEvolutionSettings(): Promise<HarnessEvolutionSettings> {
  const raw = await getAppSettingJson<Partial<HarnessEvolutionSettings>>(
    HARNESS_EVOLUTION_SETTINGS_KEY,
  );
  const normalized = normalizeSettings(raw);
  notifySettingsListeners(normalized);
  return normalized;
}

export async function saveHarnessEvolutionSettings(
  next: HarnessEvolutionSettings,
): Promise<HarnessEvolutionSettings> {
  const normalized = normalizeSettings(next);
  notifySettingsListeners(normalized);
  await setAppSettingJson(HARNESS_EVOLUTION_SETTINGS_KEY, normalized);
  return normalized;
}

export async function updateRepoHarnessEvolutionOverride(
  repositoryPath: string,
  patch: RepoHarnessEvolutionOverride,
): Promise<HarnessEvolutionSettings> {
  const current = cachedSettings ?? (await loadHarnessEvolutionSettings());
  const key = normalizeHarnessRepoKey(repositoryPath);
  if (!key) return current;
  const next: HarnessEvolutionSettings = {
    ...current,
    perRepository: {
      ...current.perRepository,
      [key]: {
        ...(current.perRepository[key] ?? {}),
        ...patch,
      },
    },
  };
  return saveHarnessEvolutionSettings(next);
}

export function subscribeHarnessEvolutionChanged(
  handler: (payload: { repositoryPath: string }) => void,
): Promise<UnlistenFn> {
  if (!isTauriIpcAlive()) {
    return Promise.resolve(() => {});
  }
  return listen<{ repositoryPath: string }>(HARNESS_EVOLUTION_CHANGED_EVENT, (event) => {
    handler(event.payload);
  });
}

// ---------- Experience Memory IPC ----------

export async function createOrConsolidateExperience(
  input: CreateExperienceCandidateInput,
): Promise<ConsolidateExperienceResult> {
  return invoke<ConsolidateExperienceResult>("harness_create_or_consolidate_experience", { input });
}

export async function listExperiences(
  repositoryPath: string,
  options?: { trustFilter?: ExperienceTrust | "all"; includeDeleted?: boolean; limit?: number },
): Promise<ExperienceMemory[]> {
  if (!isTauriIpcAlive()) return [];
  return invoke<ExperienceMemory[]>("harness_list_experiences", {
    repositoryPath,
    trustFilter: options?.trustFilter ?? null,
    includeDeleted: options?.includeDeleted ?? false,
    limit: options?.limit ?? 100,
  });
}

export async function updateExperience(input: UpdateExperienceInput): Promise<ExperienceMemory> {
  return invoke<ExperienceMemory>("harness_update_experience", { input });
}

export async function deleteExperience(
  id: string,
  expectedRevision: number,
): Promise<ExperienceMemory> {
  return invoke<ExperienceMemory>("harness_delete_experience", { id, expectedRevision });
}

export async function retrieveExperiences(input: {
  repositoryPath: string;
  query: string;
  touchedPaths?: string[];
  topK?: number;
  maxTokens?: number;
}): Promise<RetrievedExperience[]> {
  if (!isTauriIpcAlive()) return [];
  return invoke<RetrievedExperience[]>("harness_retrieve_experiences", {
    input: {
      repositoryPath: input.repositoryPath,
      query: input.query,
      touchedPaths: input.touchedPaths ?? [],
      topK: input.topK ?? 3,
      maxTokens: input.maxTokens ?? 600,
    },
  });
}

export async function runStaleDecaySweep(repositoryPath: string): Promise<number> {
  if (!isTauriIpcAlive()) return 0;
  return invoke<number>("harness_run_stale_decay_sweep", { repositoryPath });
}

// ---------- Skill Draft & Catalog IPC ----------

export async function createSkillDraft(input: CreateSkillDraftInput): Promise<HarnessSkillDraft> {
  return invoke<HarnessSkillDraft>("harness_create_skill_draft", { input });
}

export async function listSkillDrafts(
  repositoryPath: string,
  options?: { statusFilter?: string; limit?: number },
): Promise<HarnessSkillDraft[]> {
  if (!isTauriIpcAlive()) return [];
  return invoke<HarnessSkillDraft[]>("harness_list_skill_drafts", {
    repositoryPath,
    statusFilter: options?.statusFilter ?? null,
    limit: options?.limit ?? 100,
  });
}

export async function previewSkillDraft(id: string): Promise<SkillDraftPreview> {
  return invoke<SkillDraftPreview>("harness_preview_skill_draft", { id });
}

export async function installSkillDraft(
  id: string,
  overrideContent?: string | null,
): Promise<HarnessSkillDraft> {
  return invoke<HarnessSkillDraft>("harness_install_skill_draft", {
    id,
    overrideContent: overrideContent ?? null,
  });
}

export async function rejectSkillDraft(id: string): Promise<HarnessSkillDraft> {
  return invoke<HarnessSkillDraft>("harness_reject_skill_draft", { id });
}

export async function rollbackSkillDraft(id: string): Promise<HarnessSkillDraft> {
  return invoke<HarnessSkillDraft>("harness_rollback_skill_draft", { id });
}

export async function listRepoSkillsCatalog(
  repositoryPath: string,
): Promise<RepoSkillCatalogEntry[]> {
  if (!isTauriIpcAlive()) return [];
  return invoke<RepoSkillCatalogEntry[]>("harness_list_repo_skills_catalog", { repositoryPath });
}

// ---------- Rule Proposal IPC ----------

export async function createRuleProposal(
  input: CreateRuleProposalInput,
): Promise<HarnessRuleProposal> {
  return invoke<HarnessRuleProposal>("harness_create_rule_proposal", { input });
}

export async function listRuleProposals(
  repositoryPath: string,
  options?: { statusFilter?: string; limit?: number },
): Promise<HarnessRuleProposal[]> {
  if (!isTauriIpcAlive()) return [];
  return invoke<HarnessRuleProposal[]>("harness_list_rule_proposals", {
    repositoryPath,
    statusFilter: options?.statusFilter ?? null,
    limit: options?.limit ?? 100,
  });
}

export async function previewRuleProposal(id: string): Promise<RuleProposalPreview> {
  return invoke<RuleProposalPreview>("harness_preview_rule_proposal", { id });
}

export async function applyRuleProposal(
  id: string,
  forceOnConflict = false,
): Promise<HarnessRuleProposal> {
  return invoke<HarnessRuleProposal>("harness_apply_rule_proposal", { id, forceOnConflict });
}

export async function rejectRuleProposal(id: string): Promise<HarnessRuleProposal> {
  return invoke<HarnessRuleProposal>("harness_reject_rule_proposal", { id });
}

export async function rollbackRuleProposal(id: string): Promise<HarnessRuleProposal> {
  return invoke<HarnessRuleProposal>("harness_rollback_rule_proposal", { id });
}

export async function promoteExperienceToRule(
  experienceId: string,
  targetRelPath?: string | null,
): Promise<HarnessRuleProposal> {
  return invoke<HarnessRuleProposal>("harness_promote_experience_to_rule", {
    experienceId,
    targetRelPath: targetRelPath ?? null,
  });
}

// ---------- Distillation Runs, Attribution & Health IPC ----------

export async function recordDistillationRun(input: {
  repositoryPath: string;
  sessionId: string;
  engine?: string | null;
  triggerKind: "auto" | "manual";
  fromMessageIndex: number;
  toMessageIndex: number;
  lastMessageHash?: string | null;
  verdict: string;
  status: "completed" | "skipped" | "failed";
  experiencesCreated: number;
  skillsCreated: number;
  rulesCreated: number;
  durationMs: number;
  errorMessage?: string | null;
}): Promise<DistillationRunRecord> {
  return invoke<DistillationRunRecord>("harness_record_distillation_run", { input });
}

export async function getSessionDistillationCursor(
  repositoryPath: string,
  sessionId: string,
): Promise<SessionDistillationCursor> {
  if (!isTauriIpcAlive()) {
    return { sessionId, lastMessageIndex: 0, lastMessageHash: null, lastRunAt: null };
  }
  return invoke<SessionDistillationCursor>("harness_get_session_distillation_cursor", {
    repositoryPath,
    sessionId,
  });
}

export async function listDistillationRuns(
  repositoryPath: string,
  limit = 50,
): Promise<DistillationRunRecord[]> {
  if (!isTauriIpcAlive()) return [];
  return invoke<DistillationRunRecord[]>("harness_list_distillation_runs", {
    repositoryPath,
    limit,
  });
}

export async function recordInjectionSnapshot(input: {
  repositoryPath: string;
  sessionId: string;
  turnKey: string;
  assets: InjectionAssetRef[];
}): Promise<number> {
  if (!isTauriIpcAlive() || input.assets.length === 0) return 0;
  return invoke<number>("harness_record_injection_snapshot", { input });
}

export async function resolveSessionAttribution(
  repositoryPath: string,
  sessionId: string,
  outcome: "helpful" | "harmful" | "neutral",
  options?: { evidenceSource?: "soft" | "hard_gate"; verificationRunId?: string | null },
): Promise<number> {
  if (!isTauriIpcAlive()) return 0;
  return invoke<number>("harness_resolve_session_attribution", {
    repositoryPath,
    sessionId,
    outcome,
    evidenceSource: options?.evidenceSource ?? "soft",
    verificationRunId: options?.verificationRunId ?? null,
  });
}

export async function listHarnessAuditLogs(
  repositoryPath: string,
  limit = 80,
): Promise<HarnessAuditLogEntry[]> {
  if (!isTauriIpcAlive()) return [];
  return invoke<HarnessAuditLogEntry[]>("harness_list_audit_logs", {
    repositoryPath,
    limit,
  });
}

export async function getRepoHarnessHealth(
  repositoryPath: string,
): Promise<RepoHarnessHealthSummary | null> {
  if (!isTauriIpcAlive() || !repositoryPath.trim()) return null;
  return invoke<RepoHarnessHealthSummary>("harness_get_repo_health", { repositoryPath });
}
