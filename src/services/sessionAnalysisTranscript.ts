import type { ClaudeSession } from "../types";
import { loadClaudeSessionJsonl, loadCodexRpcSessionJsonl } from "./claudeDisk";
import { loadNativeCliSessionTranscript } from "./nativeCliSessions";
import { loadCursorSessionJsonl } from "./cursorDisk";
import { normalizeSessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { resolveDiskTranscriptSessionKey, resolveDiskTranscriptSource } from "../utils/sessionExecutionEngine";

export function sessionAnalysisTranscriptTarget(session: ClaudeSession | null) {
  if (!session?.repositoryPath.trim()) return null;
  const engine = normalizeSessionExecutionEngine(session.executionEngine);
  const nativeSource = session.nativeCliSource;
  const nativeKey = session.claudeSessionId?.trim() || session.id.trim();
  if (nativeSource && nativeKey) return { source: `native_${nativeSource}` as const, key: nativeKey, repositoryPath: session.repositoryPath.trim(), ...(nativeSource === "codex" ? { wiseTabSessionId: session.id } : {}) };
  const key = resolveDiskTranscriptSessionKey(session, engine);
  if (!key) return null;
  const codexThreadId = (engine === "codex-rpc" || engine === "codex") && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(session.claudeSessionId ?? "") ? session.claudeSessionId! : undefined;
  return { source: resolveDiskTranscriptSource(engine), key, repositoryPath: session.repositoryPath.trim(), ...(codexThreadId ? { codexThreadId } : {}) };
}

export async function loadSessionAnalysisTranscript(target: NonNullable<ReturnType<typeof sessionAnalysisTranscriptTarget>>, tailLines: number | null) {
  if (target.source === "native_codex" || target.source === "native_cursor" || target.source === "native_deepseek") {
    const engine = target.source === "native_codex" ? "codex" : target.source === "native_cursor" ? "cursor" : "deepseek";
    const original = await loadNativeCliSessionTranscript(engine, target.repositoryPath, target.key, { tailLines, rawForAnalysis: true });
    if (engine === "codex" && "wiseTabSessionId" in target && target.wiseTabSessionId) {
      const wise = await loadCodexRpcSessionJsonl(target.repositoryPath, target.wiseTabSessionId, { tailLines, includeTrace: true });
      return [...original, ...wise];
    }
    return original;
  }
  const loader = target.source === 'codex_rpc' ? loadCodexRpcSessionJsonl : target.source === 'cursor' ? loadCursorSessionJsonl : loadClaudeSessionJsonl;
  const lines = await loader(target.repositoryPath, target.key, { tailLines, includeTrace: true });
  if ("codexThreadId" in target && target.codexThreadId) {
    const native = await loadNativeCliSessionTranscript("codex", target.repositoryPath, target.codexThreadId, { tailLines, rawForAnalysis: true });
    return [...lines, ...native];
  }
  return lines;
}

/** createdAt may be bumped for sidebar ordering; known messages preserve the actual trace window. */
export function sessionAnalysisTraceSinceMs(session: ClaudeSession | null): number | undefined {
  if (!session) return undefined;
  const timestamps = [session.createdAt, ...session.messages.map(message => message.timestamp)].filter(timestamp => Number.isFinite(timestamp) && timestamp > 0);
  return timestamps.length ? timestamps.reduce((earliest, timestamp) => Math.min(earliest, timestamp), Infinity) - 60_000 : undefined;
}
