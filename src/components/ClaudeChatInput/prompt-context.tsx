import { createContext, useContext, useState, useCallback, useMemo, useEffect, useRef, type ReactNode } from "react";
import type { Prompt, ContextItem } from "../../types";
import { DEFAULT_PROMPT, isPromptEqual, promptLength } from "./prompt-history";
import { deleteAppSetting, getAppSetting, setAppSetting } from "../../services/appSettingsStore";
import { debounce } from "../../utils/debounce";

const PROMPT_DRAFT_SAVE_DEBOUNCE_MS = 400;
// 覆盖 30 路会话及附属输入桶；仅缓存草稿，淘汰不删除磁盘数据。
const RECENT_DRAFTS_MAX = 64;

// ── Store ──

interface PromptStore {
  prompt: Prompt;
  cursor: number;
  contextItems: ContextItem[];
}

interface PromptActions {
  set: (prompt: Prompt, cursorPos?: number) => void;
  reset: () => void;
  setCursor: (pos: number) => void;
  contextAdd: (item: ContextItem) => void;
  contextRemove: (key: string) => void;
  contextReplaceComments: (items: ContextItem[]) => void;
}

// ── App settings persistence ──

const STORAGE_PREFIX = "wise.prompt.context.v1:";
const LEGACY_APP_SETTING_PREFIX_PROMPT_CONTEXT = "claude-prompt-";

const recentDrafts = new Map<string, PromptStore>();
function rememberDraft(key: string, store: PromptStore): void {
  recentDrafts.delete(key);
  recentDrafts.set(key, store);
  while (recentDrafts.size > RECENT_DRAFTS_MAX) recentDrafts.delete(recentDrafts.keys().next().value!);
}

function emptyStore(): PromptStore {
  return { prompt: [...DEFAULT_PROMPT], cursor: 0, contextItems: [] };
}

function normalizeStore(store: PromptStore): PromptStore {
  const maxCursor = promptLength(store.prompt);
  return {
    ...store,
    cursor: Math.max(0, Math.min(store.cursor ?? maxCursor, maxCursor)),
  };
}

function saveStore(sessionId: string, store: PromptStore) {
  void setAppSetting(STORAGE_PREFIX + sessionId, JSON.stringify(normalizeStore(store)));
}

function createDebouncedSaveStore(bucketKey: string) {
  return debounce((store: PromptStore) => {
    saveStore(bucketKey, store);
  }, PROMPT_DRAFT_SAVE_DEBOUNCE_MS);
}

export async function clearPromptContextSessionKey(sessionId: string): Promise<void> {
  const sid = sessionId.trim();
  if (!sid) {
    return;
  }
  recentDrafts.delete(sid);
  await deleteAppSetting(STORAGE_PREFIX + sid);
}

/** 会话临时 id 合并为真实 Claude session_id 时迁移草稿，避免误读历史草稿导致发送后回填。 */
export async function migratePromptContextSessionKey(fromSessionId: string, toSessionId: string): Promise<void> {
  const fromId = fromSessionId.trim();
  const toId = toSessionId.trim();
  if (!fromId || !toId || fromId === toId) {
    return;
  }
  const fromKey = STORAGE_PREFIX + fromId;
  const toKey = STORAGE_PREFIX + toId;
  const cached = recentDrafts.get(fromId);
  const raw = await getAppSetting(fromKey);
  if (cached) {
    rememberDraft(toId, cached);
    recentDrafts.delete(fromId);
    await setAppSetting(toKey, JSON.stringify(normalizeStore(cached)));
    if (raw !== null && raw !== undefined) {
      await deleteAppSetting(fromKey);
    }
    return;
  }
  if (raw) {
    await setAppSetting(toKey, raw);
    await deleteAppSetting(fromKey);
  }
}

// ── Context ──

interface PromptContextValue extends PromptStore, PromptActions {
  sessionId: string;
  /** 与 `sessionId` 可能不同：用于独立草稿桶（如 sticky 内嵌输入） */
  draftBucketKey: string;
  dirty: boolean;
}

const PromptContext = createContext<PromptContextValue | null>(null);

export function usePrompt(): PromptContextValue {
  const ctx = useContext(PromptContext);
  if (!ctx) throw new Error("usePrompt must be used within PromptProvider");
  return ctx;
}

interface PromptProviderProps {
  children: ReactNode;
  sessionId: string;
  /**
   * 草稿持久化键（`STORAGE_PREFIX` 后缀）。省略时与 `sessionId` 相同。
   * 用于同一会话下第二套输入（如 sticky 内嵌）避免与主 Composer 争草稿。
   */
  draftBucketKey?: string;
}

export function PromptProvider({ children, sessionId, draftBucketKey: draftBucketKeyProp }: PromptProviderProps) {
  const bucketKey = (draftBucketKeyProp?.trim() || sessionId).trim();
  const [bucketState, setBucketState] = useState(() => ({
    key: bucketKey, store: recentDrafts.get(bucketKey) ?? emptyStore(),
  }));
  let store = bucketState.store;
  /**
   * 与 `store` 同步的镜像。落盘必须读它而不是 setState updater 的 `prev`：
   * 布局重建（1 屏 ↔ 多屏切换）卸载本组件时 React 会丢弃更新、不执行 updater，
   * 若把保存写在 updater 里，卸载前最后一次输入就再也写不进 app_settings。
   */
  const storeRef = useRef(store);
  const currentBucketRef = useRef(bucketKey);
  currentBucketRef.current = bucketKey;
  /** 失效旧桶的在途 hydration；桶切换在子树提交前完成，不重建编辑器。 */
  const mutationEpochRef = useRef(0);
  if (bucketState.key !== bucketKey) {
    mutationEpochRef.current++;
    store = recentDrafts.get(bucketKey) ?? emptyStore();
    setBucketState({ key: bucketKey, store });
  }
  storeRef.current = store;
  const debouncedSave = useMemo(() => createDebouncedSaveStore(bucketKey), [bucketKey]);
  useEffect(() => () => debouncedSave.flush(), [debouncedSave]);
  const setStoreRaw = useCallback((next: PromptStore) => {
    if (currentBucketRef.current !== bucketKey) return;
    rememberDraft(bucketKey, next);
    setBucketState({ key: bucketKey, store: next });
  }, [bucketKey]);

  useEffect(() => {
    let cancelled = false;
    const epochAtHydrationStart = mutationEpochRef.current;
    if (recentDrafts.has(bucketKey)) return;
    void (async () => {
      const currentKey = STORAGE_PREFIX + bucketKey;
      let raw = await getAppSetting(currentKey);
      if (!raw && bucketKey === sessionId) {
        const legacyKey = LEGACY_APP_SETTING_PREFIX_PROMPT_CONTEXT + sessionId;
        raw = await getAppSetting(legacyKey);
        if (raw) {
          await setAppSetting(currentKey, raw);
          await deleteAppSetting(legacyKey);
        }
      }
      if (cancelled || currentBucketRef.current !== bucketKey) return;
      if (!raw) {
        rememberDraft(bucketKey, storeRef.current);
        return;
      }
      if (mutationEpochRef.current !== epochAtHydrationStart) {
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        const current = storeRef.current;
        if (!isPromptEqual(current.prompt, DEFAULT_PROMPT) || (current.contextItems?.length ?? 0) > 0) {
          return;
        }
        const hydrated = normalizeStore({
          prompt: parsed.prompt ?? DEFAULT_PROMPT,
          cursor: parsed.cursor ?? 0,
          contextItems: parsed.contextItems ?? [],
        });
        storeRef.current = hydrated;
        setStoreRaw(hydrated);
      } catch {
        // ignore parse failures
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bucketKey, sessionId, setStoreRaw]);

  const setStore = useCallback((updater: (prev: PromptStore) => PromptStore) => {
    if (currentBucketRef.current !== bucketKey) return;
    const next = updater(storeRef.current);
    if (next === storeRef.current) return;
    storeRef.current = next;
    debouncedSave(next);
    setStoreRaw(next);
  }, [bucketKey, debouncedSave, setStoreRaw]);

  const set = useCallback((prompt: Prompt, cursorPos?: number) => {
    setStore((prev) => ({
      ...prev,
      prompt,
      cursor: cursorPos !== undefined ? cursorPos : promptLength(prompt),
    }));
  }, [setStore]);

  const reset = useCallback(() => {
    if (currentBucketRef.current !== bucketKey) return;
    mutationEpochRef.current += 1;
    const next: PromptStore = {
      ...storeRef.current,
      prompt: [...DEFAULT_PROMPT],
      cursor: 0,
      contextItems: [],
    };
    storeRef.current = next;
    debouncedSave.cancel();
    saveStore(bucketKey, next);
    setStoreRaw(next);
  }, [bucketKey, debouncedSave, setStoreRaw]);

  const setCursor = useCallback((pos: number) => {
    setStore((prev) => ({ ...prev, cursor: pos }));
  }, [setStore]);

  const contextAdd = useCallback((item: ContextItem) => {
    setStore((prev) => {
      if (prev.contextItems.some((x) => x.key === item.key)) return prev;
      return { ...prev, contextItems: [...prev.contextItems, item] };
    });
  }, [setStore]);

  const contextRemove = useCallback((key: string) => {
    setStore((prev) => ({
      ...prev,
      contextItems: prev.contextItems.filter((x) => x.key !== key),
    }));
  }, [setStore]);

  const contextReplaceComments = useCallback((items: ContextItem[]) => {
    setStore((prev) => {
      const nonComments = prev.contextItems.filter(
        (item) => !(item.type === "file" && item.comment?.trim()),
      );
      return { ...prev, contextItems: [...nonComments, ...items] };
    });
  }, [setStore]);

  const dirty = useMemo(
    () => !isPromptEqual(store.prompt, DEFAULT_PROMPT),
    [store.prompt],
  );

  const value = useMemo<PromptContextValue>(
    () => ({
      sessionId,
      draftBucketKey: bucketKey,
      prompt: store.prompt,
      cursor: store.cursor,
      contextItems: store.contextItems,
      dirty,
      set,
      reset,
      setCursor,
      contextAdd,
      contextRemove,
      contextReplaceComments,
    }),
    [
      sessionId,
      bucketKey,
      store,
      dirty,
      set,
      reset,
      setCursor,
      contextAdd,
      contextRemove,
      contextReplaceComments,
    ],
  );

  return <PromptContext.Provider value={value}>{children}</PromptContext.Provider>;
}
