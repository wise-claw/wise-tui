import type { ClaudeSession } from "../types";

/** CodeBuddy ACP session ids are UUIDv7-like strings; keep validation permissive. */
const CODEBUDDY_RESUME_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;

export function isLikelyCodebuddyResumeId(id: string | null | undefined): boolean {
  const trimmed = id?.trim() ?? "";
  if (!trimmed) return false;
  return CODEBUDDY_RESUME_SESSION_RE.test(trimmed);
}

export function sessionHasPriorCodebuddyTurn(
  messages: readonly ClaudeSession["messages"][number][],
): boolean {
  return messages.some(
    (message) =>
      message.role === "system" && message.content.includes("CodeBuddy 执行"),
  );
}

export function resolveCodebuddyResumeSessionId(
  session: {
    claudeSessionId?: string | null;
    messages: ClaudeSession["messages"];
  },
  tabSessionId: string,
  sessionIdMap?: ReadonlyMap<string, string>,
): string | null {
  if (!sessionHasPriorCodebuddyTurn(session.messages)) {
    return null;
  }
  const candidates = [session.claudeSessionId, sessionIdMap?.get(tabSessionId)];
  for (const raw of candidates) {
    if (isLikelyCodebuddyResumeId(raw)) return raw!.trim();
  }
  return null;
}
