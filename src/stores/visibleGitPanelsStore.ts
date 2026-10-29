import { useSyncExternalStore } from "react";

const panels = new Map<symbol, ReadonlySet<string>>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const notify = () => { for (const listener of listeners) listener(); };

/** Register only expanded, visible panels; each owner cleans up independently. */
export function registerVisibleGitPanel(paths: string[]): () => void {
  const owner = Symbol();
  panels.set(owner, new Set(paths.map(path => path.trim()).filter(Boolean)));
  notify();
  return () => { panels.delete(owner); notify(); };
}

export function isGitPanelVisible(path: string): boolean {
  const key = path.trim();
  return !!key && [...panels.values()].some(paths => paths.has(key));
}

export function useGitPanelVisible(path: string): boolean {
  return useSyncExternalStore(subscribe, () => isGitPanelVisible(path), () => false);
}
