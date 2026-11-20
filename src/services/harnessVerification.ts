import { invoke } from "@tauri-apps/api/core";
import { isTauriIpcAlive } from "../utils/tauriEnv";

export type VerificationCheckKind = "command" | "ocr" | "browse";

export interface VerificationCheckSpec {
  id: string;
  label: string;
  kind: VerificationCheckKind;
  enabled: boolean;
  required: boolean;
  timeoutMs: number;
  command?: string | null;
  ocrScope?: "staged" | "uncommitted" | "branch" | null;
  ocrMaxBlockingSeverity?: "critical" | "high" | "medium" | null;
  browseScriptPath?: string | null;
}

export interface RepoVerificationProfile {
  repositoryPath: string;
  enabled: boolean;
  autoRunOnSessionSettled: boolean;
  checks: VerificationCheckSpec[];
  updatedAt: number;
}

export interface SaveVerificationProfileInput {
  repositoryPath: string;
  enabled: boolean;
  autoRunOnSessionSettled: boolean;
  checks: VerificationCheckSpec[];
}

export interface VerificationCheckResult {
  checkId: string;
  label: string;
  kind: VerificationCheckKind;
  required: boolean;
  passed: boolean;
  skipped: boolean;
  exitCode: number | null;
  durationMs: number;
  summary: string;
  outputTail: string | null;
}

export type VerificationTriggerKind =
  | "manual"
  | "session_settled"
  | "eval"
  | "arena"
  | "worktree_inbox"
  | "incident_pipeline";

export interface RunVerificationGateInput {
  repositoryPath: string;
  sessionId?: string | null;
  triggerKind?: VerificationTriggerKind;
  cwdOverride?: string | null;
  checkIds?: string[] | null;
  resolveAttribution?: boolean;
}

export interface HarnessVerificationRun {
  id: string;
  repositoryPath: string;
  sessionId: string | null;
  triggerKind: VerificationTriggerKind;
  cwd: string;
  headCommit: string | null;
  dirty: boolean;
  passed: boolean;
  requiredFailedCount: number;
  durationMs: number;
  checksResult: VerificationCheckResult[];
  createdAt: number;
}

export async function detectVerificationChecks(
  repositoryPath: string,
): Promise<VerificationCheckSpec[]> {
  if (!isTauriIpcAlive() || !repositoryPath.trim()) return [];
  return invoke<VerificationCheckSpec[]>("harness_detect_verification_checks", {
    repositoryPath,
  });
}

export async function getVerificationProfile(
  repositoryPath: string,
): Promise<RepoVerificationProfile | null> {
  if (!isTauriIpcAlive() || !repositoryPath.trim()) return null;
  return invoke<RepoVerificationProfile>("harness_get_verification_profile", {
    repositoryPath,
  });
}

export async function saveVerificationProfile(
  input: SaveVerificationProfileInput,
): Promise<RepoVerificationProfile> {
  return invoke<RepoVerificationProfile>("harness_save_verification_profile", {
    input,
  });
}

export async function runVerificationGate(
  input: RunVerificationGateInput,
): Promise<HarnessVerificationRun> {
  return invoke<HarnessVerificationRun>("harness_run_verification_gate", {
    input,
  });
}

export async function listVerificationRuns(
  repositoryPath: string,
  options?: { sessionId?: string | null; limit?: number },
): Promise<HarnessVerificationRun[]> {
  if (!isTauriIpcAlive() || !repositoryPath.trim()) return [];
  return invoke<HarnessVerificationRun[]>("harness_list_verification_runs", {
    repositoryPath,
    sessionId: options?.sessionId ?? null,
    limit: options?.limit ?? 30,
  });
}
