import { useSyncExternalStore } from "react";
import { getAppSetting, setAppSetting } from "../services/appSettingsStore";
import type { ClaudeSession } from "../types";
import { normalizeRepositoryPathKey } from "../utils/repositoryMainSessionBinding";

const KEY = "wise.sidebar.sessionPreferences.v1";
export type SidebarSessionPreference = {
  pinned?: boolean;
  /** 用户手动重命名的标题（最高优先级，不会被自动标题覆盖）。 */
  title?: string;
  /** 异步轻模型旁路生成的会话核心标题（低于手动重命名，高于本地规则提取）。 */
  autoTitle?: string;
};
type Preferences = Record<string, SidebarSessionPreference>;
let snapshot: Preferences = {};
let cachedPinnedIds = new Set<string>();
let loading: Promise<void> | undefined;
let writes = Promise.resolve();
const listeners = new Set<() => void>();

function rebuildPinnedIds(prefs: Preferences): Set<string> {
  const ids = new Set<string>();
  for (const [key, value] of Object.entries(prefs)) {
    if (!value.pinned) continue;
    try {
      const parsed: unknown = JSON.parse(key);
      if (Array.isArray(parsed) && typeof parsed[1] === "string") ids.add(parsed[1]);
    } catch {
      /* 损坏的偏好键忽略 */
    }
  }
  return ids;
}

function setSnapshot(next: Preferences): void {
  snapshot = next;
  cachedPinnedIds = rebuildPinnedIds(next);
}

// Wise IDs survive disk hydration; include the repository to isolate sidebar aliases.
export function sidebarSessionPreferenceKey(repositoryPath: string, session: Pick<ClaudeSession, "id">): string {
  return JSON.stringify([normalizeRepositoryPathKey(repositoryPath), session.id]);
}

export function resolveSidebarSessionTitle(
  preference: Pick<SidebarSessionPreference, "title" | "autoTitle"> | undefined,
  fallback: string,
): string {
  return preference?.title || preference?.autoTitle || fallback;
}

export function parseSidebarSessionPreferences(raw: string | null): Preferences {
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).flatMap(([key, value]) => {
      if (!value || typeof value !== "object") return [];
      const item = value as SidebarSessionPreference;
      const title = typeof item.title === "string" ? item.title.trim() || undefined : undefined;
      const autoTitle = typeof item.autoTitle === "string" ? item.autoTitle.trim() || undefined : undefined;
      return [[key, { pinned: item.pinned === true, title, autoTitle }]];
    }));
  } catch { return {}; }
}

function load() {
  return loading ??= getAppSetting(KEY).then((raw) => {
    setSnapshot(parseSidebarSessionPreferences(raw));
    listeners.forEach((listener) => listener());
  });
}

export function ensureSidebarSessionPreferencesLoaded(): Promise<void> {
  return load();
}

export function getSidebarSessionPreferenceSnapshot(key: string): SidebarSessionPreference | undefined {
  return snapshot[key];
}

export async function updateSidebarSessionPreference(key: string, patch: SidebarSessionPreference): Promise<void> {
  const write = writes.catch(() => {}).then(async () => {
    await load();
    const next = { ...snapshot, [key]: { ...snapshot[key], ...patch } };
    await setAppSetting(KEY, JSON.stringify(next));
    setSnapshot(next);
    listeners.forEach((listener) => listener());
  });
  writes = write;
  return write;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  void load();
  return () => { listeners.delete(listener); };
}
const getSnapshot = () => snapshot;
export function useSidebarSessionPreferences() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 置顶会话 id（不限仓库路径）：置顶行不占默认展示行数、永远可见，内存回收需保留其正文。 */
export function getPinnedSidebarSessionIds(): Set<string> {
  return cachedPinnedIds;
}
