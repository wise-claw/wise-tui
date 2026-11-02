export const OPEN_SELECTION_IN_SPLIT = "wise:open-selection-in-split";
const pending = new Map<string, string[]>();

export function queueSelectionForComposer(sessionId: string, text: string): void {
  const entries = pending.get(sessionId) ?? [];
  entries.push(text);
  pending.set(sessionId, entries);
  window.dispatchEvent(new CustomEvent("wise:selection-composer-ready", { detail: sessionId }));
}

export function takePendingSelections(sessionId: string): string[] {
  const entries = pending.get(sessionId) ?? [];
  pending.delete(sessionId);
  return entries;
}
