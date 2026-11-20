import { useSyncExternalStore } from "react";
import {
  getCachedHarnessEvolutionSettings,
  loadHarnessEvolutionSettings,
  normalizeHarnessRepoKey,
  resolveEffectiveRepoHarnessSettings,
  subscribeHarnessEvolutionSettings,
} from "../services/harnessEvolution";

export interface SessionHarvestBadge {
  sessionId: string;
  repositoryPath: string;
  status: "running" | "completed" | "skipped" | "failed";
  experiencesCreated: number;
  skillsCreated: number;
  rulesCreated: number;
  message?: string;
  updatedAt: number;
}

export interface HarnessEvolutionDrawerState {
  open: boolean;
  repositoryPath: string;
  repositoryName: string | null;
}

interface HarnessEvolutionRuntimeSnapshot {
  bySessionId: Record<string, SessionHarvestBadge>;
  runningRepoPaths: Record<string, string>; // repoKey -> sessionId
  pendingReviewByRepo: Record<string, number>;
  drawer: HarnessEvolutionDrawerState;
}

let state: HarnessEvolutionRuntimeSnapshot = {
  bySessionId: {},
  runningRepoPaths: {},
  pendingReviewByRepo: {},
  drawer: {
    open: false,
    repositoryPath: "",
    repositoryName: null,
  },
};

const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // ignore subscriber failure
    }
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setSessionHarvestBadge(badge: SessionHarvestBadge): void {
  const repoKey = normalizeHarnessRepoKey(badge.repositoryPath);
  const nextRunning = { ...state.runningRepoPaths };
  if (badge.status === "running" && repoKey) {
    nextRunning[repoKey] = badge.sessionId;
  } else if (repoKey && nextRunning[repoKey] === badge.sessionId) {
    delete nextRunning[repoKey];
  }
  state = {
    ...state,
    bySessionId: {
      ...state.bySessionId,
      [badge.sessionId]: badge,
    },
    runningRepoPaths: nextRunning,
  };
  emit();
}

export function dismissSessionHarvestBadge(sessionId: string): void {
  if (!state.bySessionId[sessionId]) return;
  const next = { ...state.bySessionId };
  delete next[sessionId];
  state = { ...state, bySessionId: next };
  emit();
}

export function setRepoPendingReviewCount(repositoryPath: string, count: number): void {
  const repoKey = normalizeHarnessRepoKey(repositoryPath);
  if (!repoKey) return;
  if (state.pendingReviewByRepo[repoKey] === count) return;
  state = {
    ...state,
    pendingReviewByRepo: {
      ...state.pendingReviewByRepo,
      [repoKey]: Math.max(0, count),
    },
  };
  emit();
}

export function isRepoDistillationRunning(repositoryPath: string): boolean {
  const repoKey = normalizeHarnessRepoKey(repositoryPath);
  return Boolean(repoKey && state.runningRepoPaths[repoKey]);
}

export function useSessionHarvestBadge(sessionId: string | null | undefined): SessionHarvestBadge | null {
  const key = sessionId ?? "";
  return useSyncExternalStore(
    subscribe,
    () => (key ? state.bySessionId[key] ?? null : null),
    () => null,
  );
}

export function useRepoPendingReviewCount(repositoryPath: string | null | undefined): number {
  const key = repositoryPath ? normalizeHarnessRepoKey(repositoryPath) : "";
  return useSyncExternalStore(
    subscribe,
    () => (key ? state.pendingReviewByRepo[key] ?? 0 : 0),
    () => 0,
  );
}

export function useIsRepoDistillationRunning(repositoryPath: string | null | undefined): boolean {
  const key = repositoryPath ? normalizeHarnessRepoKey(repositoryPath) : "";
  return useSyncExternalStore(
    subscribe,
    () => Boolean(key && state.runningRepoPaths[key]),
    () => false,
  );
}

export function openHarnessEvolutionDrawer(repositoryPath: string, repositoryName?: string | null): void {
  const trimmed = repositoryPath.trim();
  if (!trimmed) return;
  state = {
    ...state,
    drawer: {
      open: true,
      repositoryPath: trimmed,
      repositoryName: repositoryName?.trim() || null,
    },
  };
  emit();
}

export function closeHarnessEvolutionDrawer(): void {
  if (!state.drawer.open) return;
  state = {
    ...state,
    drawer: {
      ...state.drawer,
      open: false,
    },
  };
  emit();
}

const getDrawerSnapshot = (): HarnessEvolutionDrawerState => state.drawer;

export function useHarnessEvolutionDrawer(): HarnessEvolutionDrawerState {
  return useSyncExternalStore(subscribe, getDrawerSnapshot, getDrawerSnapshot);
}

let settingsHydrationRequested = false;

function subscribeSettingsWithHydration(onStoreChange: () => void): () => void {
  if (!settingsHydrationRequested) {
    settingsHydrationRequested = true;
    void loadHarnessEvolutionSettings().catch(() => {
      settingsHydrationRequested = false;
    });
  }
  return subscribeHarnessEvolutionSettings(() => {
    onStoreChange();
  });
}

export function useRepoHarnessEvolutionEnabled(repositoryPath: string | null | undefined): boolean {
  const settings = useSyncExternalStore(
    subscribeSettingsWithHydration,
    getCachedHarnessEvolutionSettings,
    getCachedHarnessEvolutionSettings,
  );
  if (!repositoryPath?.trim()) return false;
  const effective = resolveEffectiveRepoHarnessSettings(settings, repositoryPath);
  return effective.autoDistillEnabled || effective.autoInjectEnabled;
}
