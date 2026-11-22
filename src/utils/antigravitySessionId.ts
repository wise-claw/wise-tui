import type { ClaudeSession } from "../types";

/** Antigravity CLI conversation ids are typically UUID or slug strings; keep validation permissive. */
const ANTIGRAVITY_RESUME_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/;

export function isLikelyAntigravityResumeId(id: string | null | undefined): boolean {
  const trimmed = id?.trim() ?? "";
  if (!trimmed) return false;
  return ANTIGRAVITY_RESUME_SESSION_RE.test(trimmed);
}

export function sessionHasPriorAntigravityTurn(
  messages: readonly ClaudeSession["messages"][number][],
): boolean {
  return messages.some(
    (message) =>
      message.role === "system" && message.content.includes("Antigravity CLI 执行"),
  );
}

export function resolveAntigravityResumeSessionId(
  session: { claudeSessionId?: string | null; messages: ClaudeSession["messages"] },
  tabSessionId: string,
  sessionIdMap?: ReadonlyMap<string, string>,
): string | null {
  if (!sessionHasPriorAntigravityTurn(session.messages)) {
    return null;
  }
  const candidates = [session.claudeSessionId, sessionIdMap?.get(tabSessionId)];
  for (const raw of candidates) {
    if (isLikelyAntigravityResumeId(raw)) return raw!.trim();
  }
  return null;
}
