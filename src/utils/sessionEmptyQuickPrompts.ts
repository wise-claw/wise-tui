import {
  normalizeSessionExecutionEngine,
  SESSION_EXECUTION_ENGINE_LABELS,
  type SessionExecutionEngine,
} from "../constants/sessionExecutionEngine";

export interface EmptySessionContextSummary {
  repositoryLabel: string | null;
  repositoryPath: string | null;
  engineLabel: string;
}

export function resolveEmptySessionContextSummary(input: {
  repositoryName?: string | null;
  repositoryPath?: string | null;
  executionEngine?: SessionExecutionEngine;
}): EmptySessionContextSummary {
  const path = input.repositoryPath?.trim() || null;
  const rawName = input.repositoryName?.trim() || "";
  const fallbackFromPath = path
    ? path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() ?? null
    : null;
  const repositoryLabel = rawName || fallbackFromPath || null;
  const normalizedEngine = normalizeSessionExecutionEngine(input.executionEngine);
  const engineLabel = SESSION_EXECUTION_ENGINE_LABELS[normalizedEngine]?.title ?? "Claude Code";
  return {
    repositoryLabel,
    repositoryPath: path,
    engineLabel,
  };
}
