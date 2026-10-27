let open = false;
const subscribers = new Set<() => void>();

export function getScreenshotEditorOpen(): boolean { return open; }
export function subscribeScreenshotEditor(listener: () => void): () => void {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}
export function setScreenshotEditorOpen(value: boolean): void {
  if (open === value) return;
  open = value;
  for (const listener of subscribers) listener();
}
