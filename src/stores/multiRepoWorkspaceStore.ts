import { useSyncExternalStore } from "react";
import { deleteAppSetting, getAppSettingsBatch, setAppSetting } from "../services/appSettingsStore";
import type { Repository } from "../types";
import type { MultiRepoWorkspace } from "../types/multiRepoWorkspace";
import {
  ACTIVE_MULTI_REPO_WORKSPACE_ID_STORAGE_KEY,
  MULTI_REPO_WORKSPACES_STORAGE_KEY,
  parseMultiRepoWorkspaces,
  pruneMissingRepositoriesFromWorkspaces,
  resolveMultiRepoWorkspaceMembers,
  serializeMultiRepoWorkspaces,
} from "../utils/multiRepoWorkspace";

export interface MultiRepoWorkspaceModalState {
  open: boolean;
  mode: "create" | "edit";
  workspaceId: string | null;
  preselectedRepositoryIds: number[];
}

export interface MultiRepoWorkspaceStoreSnapshot {
  workspaces: MultiRepoWorkspace[];
  activeWorkspaceId: string | null;
  hydrated: boolean;
  modal: MultiRepoWorkspaceModalState;
}

export interface MultiRepoWorkspaceScopeChangeEvent {
  workspaceId: string;
  previousRepositoryIds: number[];
  nextRepositoryIds: number[];
}

const CLOSED_MODAL: MultiRepoWorkspaceModalState = {
  open: false,
  mode: "create",
  workspaceId: null,
  preselectedRepositoryIds: [],
};

const INITIAL_SNAPSHOT: MultiRepoWorkspaceStoreSnapshot = {
  workspaces: [],
  activeWorkspaceId: null,
  hydrated: false,
  modal: CLOSED_MODAL,
};

let snapshot: MultiRepoWorkspaceStoreSnapshot = INITIAL_SNAPSHOT;
let hydratePromise: Promise<void> | null = null;
const listeners = new Set<() => void>();
const scopeChangeListeners = new Set<(event: MultiRepoWorkspaceScopeChangeEvent) => void>();

function emit(): void {
  listeners.forEach((listener) => listener());
}

function updateSnapshot(next: MultiRepoWorkspaceStoreSnapshot): void {
  snapshot = next;
  emit();
}

function generateMultiRepoWorkspaceId(): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  return `mrw_${random}`;
}

function normalizeRepositoryIdList(ids: readonly number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const raw of ids) {
    if (!Number.isInteger(raw) || raw <= 0 || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

function sameIdSequence(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function persistWorkspaces(workspaces: readonly MultiRepoWorkspace[]): void {
  void setAppSetting(
    MULTI_REPO_WORKSPACES_STORAGE_KEY,
    serializeMultiRepoWorkspaces(workspaces),
  ).catch((err) => {
    console.warn("[wise] 持久化多仓工作区失败：", err);
  });
}

function persistActiveWorkspaceId(workspaceId: string | null): void {
  const trimmed = workspaceId?.trim() || "";
  if (trimmed) {
    void setAppSetting(ACTIVE_MULTI_REPO_WORKSPACE_ID_STORAGE_KEY, trimmed).catch(() => undefined);
  } else {
    void deleteAppSetting(ACTIVE_MULTI_REPO_WORKSPACE_ID_STORAGE_KEY).catch(() => undefined);
  }
}

function notifyScopeChange(event: MultiRepoWorkspaceScopeChangeEvent): void {
  scopeChangeListeners.forEach((listener) => {
    try {
      listener(event);
    } catch {
      /* ignore listener errors */
    }
  });
}

export function subscribeMultiRepoWorkspaceStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function onMultiRepoWorkspaceScopeChanged(
  listener: (event: MultiRepoWorkspaceScopeChangeEvent) => void,
): () => void {
  scopeChangeListeners.add(listener);
  return () => {
    scopeChangeListeners.delete(listener);
  };
}

export function getMultiRepoWorkspaceStoreSnapshot(): MultiRepoWorkspaceStoreSnapshot {
  return snapshot;
}

export function getMultiRepoWorkspaceById(workspaceId: string | null | undefined): MultiRepoWorkspace | null {
  const id = workspaceId?.trim();
  if (!id) return null;
  return snapshot.workspaces.find((ws) => ws.id === id) ?? null;
}

export function hydrateMultiRepoWorkspaces(): Promise<void> {
  if (snapshot.hydrated) return Promise.resolve();
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    try {
      const batch = await getAppSettingsBatch([
        MULTI_REPO_WORKSPACES_STORAGE_KEY,
        ACTIVE_MULTI_REPO_WORKSPACE_ID_STORAGE_KEY,
      ]);
      const workspaces = parseMultiRepoWorkspaces(batch[MULTI_REPO_WORKSPACES_STORAGE_KEY]);
      const storedActiveId = batch[ACTIVE_MULTI_REPO_WORKSPACE_ID_STORAGE_KEY]?.trim() || null;
      const validActiveId =
        storedActiveId && workspaces.some((ws) => ws.id === storedActiveId) ? storedActiveId : null;
      updateSnapshot({
        ...snapshot,
        workspaces,
        // 若用户在 hydration 完成前已手动激活，则保留当前选择。
        activeWorkspaceId: snapshot.activeWorkspaceId ?? validActiveId,
        hydrated: true,
      });
    } catch {
      updateSnapshot({
        ...snapshot,
        hydrated: true,
      });
    } finally {
      hydratePromise = null;
    }
  })();
  return hydratePromise;
}

export function createMultiRepoWorkspace(input: {
  name: string;
  repositoryIds: readonly number[];
}): MultiRepoWorkspace {
  const name = input.name.trim() || "多仓工作区";
  const repositoryIds = normalizeRepositoryIdList(input.repositoryIds);
  const now = Date.now();
  const created: MultiRepoWorkspace = {
    id: generateMultiRepoWorkspaceId(),
    name,
    repositoryIds,
    createdAt: now,
    updatedAt: now,
  };
  const nextWorkspaces = [created, ...snapshot.workspaces];
  updateSnapshot({
    ...snapshot,
    workspaces: nextWorkspaces,
    hydrated: true,
  });
  persistWorkspaces(nextWorkspaces);
  return created;
}

export function updateMultiRepoWorkspace(
  workspaceId: string,
  patch: { name?: string; repositoryIds?: readonly number[] },
): MultiRepoWorkspace | null {
  const id = workspaceId.trim();
  if (!id) return null;
  const existing = snapshot.workspaces.find((ws) => ws.id === id);
  if (!existing) return null;

  const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
  const nextRepositoryIds =
    patch.repositoryIds !== undefined
      ? normalizeRepositoryIdList(patch.repositoryIds)
      : existing.repositoryIds;
  const scopeChanged = !sameIdSequence(existing.repositoryIds, nextRepositoryIds);
  const nameChanged = nextName !== existing.name;
  if (!scopeChanged && !nameChanged) return existing;

  const updated: MultiRepoWorkspace = {
    ...existing,
    name: nextName,
    repositoryIds: nextRepositoryIds,
    updatedAt: Date.now(),
  };
  const nextWorkspaces = snapshot.workspaces.map((ws) => (ws.id === id ? updated : ws));
  updateSnapshot({
    ...snapshot,
    workspaces: nextWorkspaces,
  });
  persistWorkspaces(nextWorkspaces);
  if (scopeChanged) {
    notifyScopeChange({
      workspaceId: id,
      previousRepositoryIds: existing.repositoryIds,
      nextRepositoryIds,
    });
  }
  return updated;
}

export function addRepositoriesToMultiRepoWorkspace(
  workspaceId: string,
  repositoryIdsToAdd: readonly number[],
): MultiRepoWorkspace | null {
  const existing = getMultiRepoWorkspaceById(workspaceId);
  if (!existing) return null;
  const merged = normalizeRepositoryIdList([...existing.repositoryIds, ...repositoryIdsToAdd]);
  return updateMultiRepoWorkspace(existing.id, { repositoryIds: merged });
}

export function removeRepositoryFromMultiRepoWorkspace(
  workspaceId: string,
  repositoryId: number,
): MultiRepoWorkspace | null {
  const existing = getMultiRepoWorkspaceById(workspaceId);
  if (!existing) return null;
  const nextIds = existing.repositoryIds.filter((id) => id !== repositoryId);
  return updateMultiRepoWorkspace(existing.id, { repositoryIds: nextIds });
}

export function deleteMultiRepoWorkspace(workspaceId: string): void {
  const id = workspaceId.trim();
  if (!id) return;
  const existing = snapshot.workspaces.find((ws) => ws.id === id);
  if (!existing) return;
  const nextWorkspaces = snapshot.workspaces.filter((ws) => ws.id !== id);
  const nextActiveId = snapshot.activeWorkspaceId === id ? null : snapshot.activeWorkspaceId;
  const nextModal =
    snapshot.modal.open && snapshot.modal.workspaceId === id ? CLOSED_MODAL : snapshot.modal;
  updateSnapshot({
    ...snapshot,
    workspaces: nextWorkspaces,
    activeWorkspaceId: nextActiveId,
    modal: nextModal,
  });
  persistWorkspaces(nextWorkspaces);
  if (snapshot.activeWorkspaceId !== nextActiveId || nextActiveId === null) {
    persistActiveWorkspaceId(nextActiveId);
  }
  if (existing.repositoryIds.length > 0) {
    notifyScopeChange({
      workspaceId: id,
      previousRepositoryIds: existing.repositoryIds,
      nextRepositoryIds: [],
    });
  }
}

export function setActiveMultiRepoWorkspaceId(workspaceId: string | null): void {
  const normalized = workspaceId?.trim() || null;
  const validId =
    normalized && snapshot.workspaces.some((ws) => ws.id === normalized) ? normalized : null;
  if (snapshot.activeWorkspaceId === validId) return;
  updateSnapshot({
    ...snapshot,
    activeWorkspaceId: validId,
  });
  persistActiveWorkspaceId(validId);
}

export function pruneDeletedRepositoriesFromMultiRepoWorkspaces(
  validRepositoryIds: ReadonlySet<number>,
): void {
  if (!snapshot.hydrated || snapshot.workspaces.length === 0) return;
  const { workspaces: nextWorkspaces, changed } = pruneMissingRepositoriesFromWorkspaces(
    snapshot.workspaces,
    validRepositoryIds,
  );
  if (!changed) return;
  const prevById = new Map(snapshot.workspaces.map((ws) => [ws.id, ws] as const));
  updateSnapshot({
    ...snapshot,
    workspaces: nextWorkspaces,
  });
  persistWorkspaces(nextWorkspaces);
  for (const nextWs of nextWorkspaces) {
    const prev = prevById.get(nextWs.id);
    if (prev && !sameIdSequence(prev.repositoryIds, nextWs.repositoryIds)) {
      notifyScopeChange({
        workspaceId: nextWs.id,
        previousRepositoryIds: prev.repositoryIds,
        nextRepositoryIds: nextWs.repositoryIds,
      });
    }
  }
}

export function openCreateMultiRepoWorkspaceModal(preselectedRepositoryIds: readonly number[] = []): void {
  updateSnapshot({
    ...snapshot,
    modal: {
      open: true,
      mode: "create",
      workspaceId: null,
      preselectedRepositoryIds: normalizeRepositoryIdList(preselectedRepositoryIds),
    },
  });
}

export function openEditMultiRepoWorkspaceModal(workspaceId: string): void {
  const existing = getMultiRepoWorkspaceById(workspaceId);
  if (!existing) return;
  updateSnapshot({
    ...snapshot,
    modal: {
      open: true,
      mode: "edit",
      workspaceId: existing.id,
      preselectedRepositoryIds: existing.repositoryIds,
    },
  });
}

export function closeMultiRepoWorkspaceModal(): void {
  if (!snapshot.modal.open) return;
  updateSnapshot({
    ...snapshot,
    modal: CLOSED_MODAL,
  });
}

export function useMultiRepoWorkspaceStore(): MultiRepoWorkspaceStoreSnapshot {
  return useSyncExternalStore(
    subscribeMultiRepoWorkspaceStore,
    getMultiRepoWorkspaceStoreSnapshot,
    () => INITIAL_SNAPSHOT,
  );
}

export function useActiveMultiRepoWorkspace(repositories: readonly Repository[]): {
  workspace: MultiRepoWorkspace | null;
  members: Repository[];
} {
  const store = useMultiRepoWorkspaceStore();
  const workspace = store.activeWorkspaceId
    ? store.workspaces.find((ws) => ws.id === store.activeWorkspaceId) ?? null
    : null;
  const members = workspace ? resolveMultiRepoWorkspaceMembers(workspace, repositories) : [];
  return { workspace, members };
}

export function __resetMultiRepoWorkspaceStoreForTest(): void {
  snapshot = INITIAL_SNAPSHOT;
  hydratePromise = null;
  listeners.clear();
  scopeChangeListeners.clear();
}
