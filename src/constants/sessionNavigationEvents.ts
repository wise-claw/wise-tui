export const OPEN_FAILED_SESSION_EVENT = "wise:open-failed-session";

export function requestOpenFailedSession(sessionId: string): void {
  if (typeof window === "undefined" || !sessionId.trim()) return;
  window.dispatchEvent(new CustomEvent<string>(OPEN_FAILED_SESSION_EVENT, { detail: sessionId }));
}
