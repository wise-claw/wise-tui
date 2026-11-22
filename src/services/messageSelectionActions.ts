export const OPEN_SELECTION_IN_SPLIT = "wise:open-selection-in-split";
const MAX_PENDING_SESSIONS = 32;
const MAX_PENDING_ITEMS_PER_SESSION = 20;
const pending = new Map<string, string[]>();

export function queueSelectionForComposer(sessionId: string, text: string): void {
  const entries = pending.get(sessionId) ?? [];
  entries.push(text);
  if (entries.length > MAX_PENDING_ITEMS_PER_SESSION) {
    entries.splice(0, entries.length - MAX_PENDING_ITEMS_PER_SESSION);
  }
  pending.delete(sessionId);
  pending.set(sessionId, entries);
  while (pending.size > MAX_PENDING_SESSIONS) {
    const oldest = pending.keys().next().value;
    if (oldest === undefined) break;
    pending.delete(oldest);
  }
  window.dispatchEvent(new CustomEvent("wise:selection-composer-ready", { detail: sessionId }));
}

export function takePendingSelections(sessionId: string): string[] {
  const entries = pending.get(sessionId) ?? [];
  pending.delete(sessionId);
  return entries;
}

export function prunePendingSelections(liveSessionIds: ReadonlySet<string>): void {
  for (const sessionId of [...pending.keys()]) {
    if (!liveSessionIds.has(sessionId)) {
      pending.delete(sessionId);
    }
  }
}
