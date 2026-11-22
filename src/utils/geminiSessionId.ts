import type { ClaudeSession } from "../types";

/** Gemini CLI session ids are typically UUID or slug-shaped; keep validation permissive. */
const GEMINI_RESUME_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

export function isLikelyGeminiResumeId(id: string | null | undefined): boolean {
  const trimmed = id?.trim() ?? "";
  if (!trimmed) return false;
  return GEMINI_RESUME_SESSION_RE.test(trimmed);
}

export function sessionHasPriorGeminiTurn(
  messages: readonly ClaudeSession["messages"][number][],
): boolean {
  return messages.some(
    (message) =>
      message.role === "system" && message.content.includes("Gemini CLI 执行"),
  );
}

export function resolveGeminiResumeSessionId(
  session: { claudeSessionId?: string | null; messages: ClaudeSession["messages"] },
  tabSessionId: string,
  sessionIdMap?: ReadonlyMap<string, string>,
): string | null {
  if (!sessionHasPriorGeminiTurn(session.messages)) {
    return null;
  }
  const candidates = [session.claudeSessionId, sessionIdMap?.get(tabSessionId)];
  for (const raw of candidates) {
    if (isLikelyGeminiResumeId(raw)) return raw!.trim();
  }
  return null;
}
