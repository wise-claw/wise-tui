import {
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import type { MouseEvent } from "react";
import type { MenuProps } from "antd";
import { message } from "antd";
import { emit, listen } from "@tauri-apps/api/event";
import { safeUnlisten } from "../../utils/safeTauriUnlisten";
import { isTauriIpcAlive } from "../../utils/tauriEnv";
import {
  EXPLORER_SEARCH_BACKEND_LIMIT,
  createRepositoryDirectory,
  createRepositoryFile,
  deleteRepositoryEntry,
  listRepositoryExplorerChildren,
  listRepositoryExplorerChildrenCompact,
  listRepositoryExplorerSubtree,
  renameRepositoryEntry,
  searchRepositoryFiles,
  type CompactDirListing,
  type RepositoryExplorerEntry,
} from "../../services/repositoryFiles";
import { openInFinder, openWorkspaceIn } from "../../services/repository";
import { refreshGitRepositoryUi } from "../../services/gitRepositoryUiRefresh";
import { joinRepositoryAbsolutePath } from "../../utils/repositoryPreviewBinary";
import { useDebouncedValue } from "../../hooks/useDebouncedValue";
import { useBusyTimeout } from "../../hooks/useBusyTimeout";
import {
  clearPendingExplorerReveal,
  consumePendingExplorerReveal,
  WISE_EXPLORER_REVEAL_REQUESTED,
  type PendingExplorerReveal,
} from "../../utils/pendingExplorerReveal";
import {
  explorerRevealMatchesTarget,
  type ExplorerRevealTarget,
} from "../../utils/explorerRevealTarget";
import {
  MIN_EXPLORER_SEARCH_QUERY_LEN,
  type ExplorerSearchResultRow,
} from "./fileTree";
import { buildLazyRepositoryFileTree, capLoadedChildrenMap, patchLazyRepositoryFileTree, pruneLoadedChildrenMap, pruneStaleExplorerDirFromMap } from "./lazyExplorerTree";
import {
  shouldApplyExplorerChildLoadResult,
  shouldApplyExplorerLoadResult,
} from "./repositoryExplorerLoad";
import {
  MAX_RESTORED_EXPLORER_EXPANDED_DIRS,
  sanitizeExplorerExpandedDirsForRestore,
} from "./repositoryExplorerSession";
import {
  explorerDirKey,
  explorerParentDir,
  normalizeExplorerEntries,
} from "./repositoryExplorerDirKey";
import { enqueueExplorerLoad, runExplorerUserLoad } from "./repositoryExplorerLoadQueue";
import { resolveRepositoryDirToggleIntent } from "./repositoryExplorerToggle";
import {
  clampExplorerMenuPosition,
  explorerOpenDirectoryAbsPath,
  explorerTargetDirForCreate,
  isMacLikePlatform,
  isWindowsPlatform,
  isWordOfficeDocumentPath,
  readExplorerExpandedFromSession,
  writeExplorerExpandedToSession,
} from "./explorerUtils";
import { yieldToPaint } from "./gitPanelUtils";
import {
  ensureRepositoryExplorerRootChildren,
  EXPLORER_EXPANDED_RESTORE_DEFER_MS,
  EXPLORER_ROOT_BACKGROUND_REFRESH_MS,
  getCachedRepositoryExplorerRootChildren,
  refreshRepositoryExplorerRootChildren,
  setCachedRepositoryExplorerRootChildren,
} from "./repositoryExplorerEntryCache";
import { buildCaptureExtensionContextMenuItems } from "./captureExtensionContextMenu";
import {
  explorerContextMenuLabel,
  explorerContextMenuModKey,
  explorerContextMenuShiftModKey,
} from "./explorerTreeChrome";
import {
  INITIAL_REPOSITORY_EXPLORER_EXPAND_STATE,
  reduceRepositoryExplorerExpandState,
} from "./repositoryExplorerExpandState";
import type {
  ExplorerContextMenuState,
  ExplorerInlineCreateState,
  ExplorerInlineRenameState,
  RepositoryFileTreeNode,
} from "./types";

export type ExplorerChildrenLoadOptions = {
  force?: boolean;
  /** Skip the background queue — show loading immediately on click. */
  userInitiated?: boolean;
};

function addPendingLoadDir(prev: ReadonlySet<string>, dirKey: string): Set<string> {
  const next = new Set(prev);
  next.add(dirKey);
  return next;
}

function removePendingLoadDir(prev: ReadonlySet<string>, dirKey: string): Set<string> {
  if (!prev.has(dirKey)) {
    return prev as Set<string>;
  }
  const next = new Set(prev);
  next.delete(dirKey);
  return next;
}

function searchEntriesToRows(entries: Array<{ path: string; isDir: boolean }>): ExplorerSearchResultRow[] {
  return entries.map((entry) => {
    const path = entry.path;
    const slash = path.lastIndexOf("/");
    const name = slash >= 0 ? path.slice(slash + 1) : path;
    const parentPath = slash >= 0 ? path.slice(0, slash) : "";
    return { path, isDir: entry.isDir, name, parentPath, score: 0 };
  });
}

function isExplorerDirectoryMissingError(message: string): boolean {
  return message === "目录不存在" || message.includes("目录不存在");
}

function explorerDirDisplayName(dirPath: string): string {
  const key = explorerDirKey(dirPath);
  if (!key) {
    return "根目录";
  }
  const slash = key.lastIndexOf("/");
  return slash >= 0 ? key.slice(slash + 1) : key;
}

const EXPLORER_LIVE_SYNC_DEBOUNCE_MS = 280;
const EXPLORER_LIVE_POLL_INTERVAL_MS = 4000;
const EXPLORER_LIVE_POLL_MIN_GAP_MS = 3000;
const MAX_SILENT_SYNC_EXPANDED_DIRS = 24;
const SILENT_SYNC_BATCH_CONCURRENCY = 6;

function normalizeRepoPathKey(path: string | null | undefined): string {
  return (path ?? "").trim().replace(/[\\/]+$/, "");
}

function explorerEntriesEqual(
  a: readonly RepositoryExplorerEntry[] | undefined,
  b: readonly RepositoryExplorerEntry[],
): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.path !== b[i]!.path || a[i]!.isDir !== b[i]!.isDir) {
      return false;
    }
  }
  return true;
}

interface UseRepositoryFilesExplorerInput {
  repositoryPath: string;
  search: string;
  onClearExplorerSearch?: () => void;
  explorerRevealTarget?: ExplorerRevealTarget;
}

/**
 * Lazy repository file tree — see `.trellis/spec/frontend/directory-structure.md`.
 *
 * - `loadedChildrenByDir` ("" = root) is the only mutable cache; tree is useMemo-derived.
 * - `listRepositoryExplorerChildren` runs on user expand (`repositoryExplorerToggle.ts`).
 * - Session may restore expanded paths but never auto-fetches children on mount.
 * - Stale IPC results are dropped via `repositoryExplorerLoad.shouldApplyExplorerLoadResult`.
 */
export function useRepositoryFilesExplorer({
  repositoryPath,
  search,
  onClearExplorerSearch,
  explorerRevealTarget,
}: UseRepositoryFilesExplorerInput) {
  const [loading, setLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  useBusyTimeout(loading || isRefreshing, () => {
    setLoading(false);
    setIsRefreshing(false);
    setLoadError((prev) => prev ?? "加载仓库文件超时，请重试");
  });
  const [loadedRepositoryPath, setLoadedRepositoryPath] = useState(repositoryPath);
  const [loadedChildrenByDir, setLoadedChildrenByDir] = useState<
    Map<string, RepositoryExplorerEntry[]>
  >(() => new Map());
  const [loadingDirPath, setLoadingDirPath] = useState<string | null>(null);
  const [pendingLoadDirs, setPendingLoadDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [childrenMapRevision, setChildrenMapRevision] = useState(0);
  const [searchResultRows, setSearchResultRows] = useState<ExplorerSearchResultRow[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchPending, setSearchPending] = useState(false);
  const [expandState, dispatchExpand] = useReducer(
    reduceRepositoryExplorerExpandState,
    INITIAL_REPOSITORY_EXPLORER_EXPAND_STATE,
  );
  const expandedDirs = expandState.dirs;
  const expandEpoch = expandState.epoch;
  const lastExpandPath = expandState.lastPath;
  const [selected, setSelected] = useState<{ path: string; isDir: boolean } | null>(null);
  const [inlineCreate, setInlineCreate] = useState<ExplorerInlineCreateState | null>(null);
  const [inlineRowKey, setInlineRowKey] = useState(0);
  const [inlineRename, setInlineRename] = useState<ExplorerInlineRenameState | null>(null);
  const [explorerCtx, setExplorerCtx] = useState<ExplorerContextMenuState | null>(null);
  const [deletePop, setDeletePop] = useState<{
    x: number;
    y: number;
    path: string;
    isDir: boolean;
  } | null>(null);
  const inlineCreateRef = useRef<ExplorerInlineCreateState | null>(null);
  const explorerScanGenerationRef = useRef(0);
  const loadInFlightRef = useRef(new Set<string>());
  const loadedChildrenByDirRef = useRef(loadedChildrenByDir);
  const pendingLoadDirsRef = useRef(pendingLoadDirs);
  const repositoryPathRef = useRef(repositoryPath);
  const restoreExpandedDirsDeferredRef = useRef(true);
  loadedChildrenByDirRef.current = loadedChildrenByDir;
  pendingLoadDirsRef.current = pendingLoadDirs;
  repositoryPathRef.current = repositoryPath;

  /** 变更目录追踪：增量 patch 需要知道哪些目录的子节点变了。 */
  const changedDirKeysRef = useRef<Set<string>>(new Set());

  const commitLoadedChildrenByDir = useCallback(
    (mutate: (prev: Map<string, RepositoryExplorerEntry[]>) => Map<string, RepositoryExplorerEntry[]>, changedDirs?: string[]) => {
      setLoadedChildrenByDir((prev) => {
        const next = capLoadedChildrenMap(mutate(new Map(prev)));
        // 检测哪些 key 变化了（新增或子节点内容不同）
        for (const key of next.keys()) {
          if (!prev.has(key) || prev.get(key) !== next.get(key)) {
            changedDirKeysRef.current.add(key);
          }
        }
        for (const key of prev.keys()) {
          if (!next.has(key)) {
            changedDirKeysRef.current.add(key);
          }
        }
        // 显式传入的 changedDirs 也记录
        if (changedDirs) {
          for (const d of changedDirs) {
            changedDirKeysRef.current.add(d);
          }
        }
        loadedChildrenByDirRef.current = next;
        return next;
      });
      setChildrenMapRevision((revision) => revision + 1);
    },
    [],
  );

  const treeStale = loadedRepositoryPath !== repositoryPath;
  const debouncedSearch = useDebouncedValue(search, 150);
  const searchQuery = debouncedSearch.trim();
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const explorerSearchPending = searchPending || deferredSearchQuery !== searchQuery;
  const explorerSearchTooShort =
    deferredSearchQuery.length > 0 && deferredSearchQuery.length < MIN_EXPLORER_SEARCH_QUERY_LEN;

  const hasRootLoaded = !treeStale && loadedChildrenByDir.has("");

  const loadingDirKeys = useMemo(() => {
    const keys = new Set(pendingLoadDirs);
    if (loadingDirPath) {
      keys.add(loadingDirPath);
    }
    return keys;
  }, [loadingDirPath, pendingLoadDirs]);

  const prevTreeRef = useRef<RepositoryFileTreeNode[]>([]);
  const filteredTree = useMemo(() => {
    if (treeStale || !loadedChildrenByDir.has("")) {
      prevTreeRef.current = [];
      return [];
    }
    const changedDirs = changedDirKeysRef.current;
    // 无变化时保持上一次引用
    if (changedDirs.size === 0 && prevTreeRef.current.length > 0) {
      return prevTreeRef.current;
    }
    // 少量目录变化时使用增量 patch
    if (prevTreeRef.current.length > 0 && changedDirs.size > 0 && changedDirs.size <= 4) {
      let tree = prevTreeRef.current;
      for (const dirKey of changedDirs) {
        if (dirKey === "") {
          // 根目录变化 → 全量重建
          tree = buildLazyRepositoryFileTree(loadedChildrenByDir);
          break;
        }
        tree = patchLazyRepositoryFileTree(tree, loadedChildrenByDir, dirKey);
      }
      changedDirs.clear();
      prevTreeRef.current = tree;
      return tree;
    }
    // 多目录同时变化（刷新/初始化）或首次构建 → 全量重建
    changedDirs.clear();
    const tree = buildLazyRepositoryFileTree(loadedChildrenByDir);
    prevTreeRef.current = tree;
    return tree;
  }, [childrenMapRevision, loadedChildrenByDir, treeStale]);

  const prevSearchQueryRef = useRef("");
  useEffect(() => {
    const prev = prevSearchQueryRef.current;
    prevSearchQueryRef.current = searchQuery;
    if (prev && !searchQuery) {
      const restored = readExplorerExpandedFromSession(repositoryPath);
      if (restored?.size) {
        startTransition(() => {
          dispatchExpand({
            type: "replace",
            dirs: sanitizeExplorerExpandedDirsForRestore(restored),
          });
        });
      }
    }
  }, [repositoryPath, searchQuery]);

  const loadChildrenForDirInner = useCallback(
    async (dirPath: string, options?: ExplorerChildrenLoadOptions) => {
      const normalizedDir = explorerDirKey(dirPath);
      const requestPath = repositoryPathRef.current.trim();
      if (!requestPath) {
        return;
      }
      if (!options?.force && loadedChildrenByDirRef.current.has(normalizedDir)) {
        return;
      }
      if (loadInFlightRef.current.has(normalizedDir)) {
        return;
      }
      const requestGeneration = explorerScanGenerationRef.current;
      const isRootDir = normalizedDir === "";
      loadInFlightRef.current.add(normalizedDir);
      setLoadingDirPath(normalizedDir);
      try {
        let children: RepositoryExplorerEntry[];
        let compactDirs: CompactDirListing[] = [];
        try {
          const compact = await listRepositoryExplorerChildrenCompact(requestPath, normalizedDir);
          children = normalizeExplorerEntries(compact.entries);
          compactDirs = compact.compactDirs ?? [];
        } catch {
          children = normalizeExplorerEntries(
            await listRepositoryExplorerChildren(requestPath, normalizedDir),
          );
        }
        const applyResult = isRootDir
          ? shouldApplyExplorerLoadResult({
              requestGeneration,
              currentGeneration: explorerScanGenerationRef.current,
              requestRepositoryPath: requestPath,
              currentRepositoryPath: repositoryPathRef.current.trim(),
            })
          : shouldApplyExplorerChildLoadResult({
              requestRepositoryPath: requestPath,
              currentRepositoryPath: repositoryPathRef.current.trim(),
            });
        if (!applyResult) {
          return;
        }
        commitLoadedChildrenByDir((prev) => {
          prev.set(normalizedDir, children);
          for (const extra of compactDirs) {
            const extraKey = explorerDirKey(extra.dir);
            if (extraKey && !prev.has(extraKey)) {
              prev.set(extraKey, normalizeExplorerEntries(extra.entries));
            }
          }
          return prev;
        });
        loadInFlightRef.current.delete(normalizedDir);
        setLoadingDirPath((current) => (current === normalizedDir ? null : current));
        setPendingLoadDirs((prev) => removePendingLoadDir(prev, normalizedDir));
        if (isRootDir) {
          setCachedRepositoryExplorerRootChildren(requestPath, children);
          setLoadedRepositoryPath(requestPath);
          setLoadError(null);
        }
      } catch (error) {
        const applyResult = isRootDir
          ? shouldApplyExplorerLoadResult({
              requestGeneration,
              currentGeneration: explorerScanGenerationRef.current,
              requestRepositoryPath: requestPath,
              currentRepositoryPath: repositoryPathRef.current.trim(),
            })
          : shouldApplyExplorerChildLoadResult({
              requestRepositoryPath: requestPath,
              currentRepositoryPath: repositoryPathRef.current.trim(),
            });
        if (!applyResult) {
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        if (isRootDir) {
          setLoadError(msg);
          commitLoadedChildrenByDir(() => new Map());
        } else if (isExplorerDirectoryMissingError(msg)) {
          let updatedRootChildren: RepositoryExplorerEntry[] | undefined;
          commitLoadedChildrenByDir((prev) => {
            const next = pruneStaleExplorerDirFromMap(prev, normalizedDir);
            if (!explorerParentDir(normalizedDir)) {
              updatedRootChildren = next.get("") ?? [];
            }
            return next;
          });
          if (updatedRootChildren) {
            setCachedRepositoryExplorerRootChildren(requestPath, updatedRootChildren);
          }
          dispatchExpand({ type: "pruneSubtree", rootPath: normalizedDir });
          if (options?.userInitiated) {
            message.warning(
              `文件夹「${explorerDirDisplayName(normalizedDir)}」已不存在，已从列表移除`,
            );
          }
        } else if (options?.userInitiated) {
          message.error(`读取目录失败：${msg}`);
        }
      } finally {
        loadInFlightRef.current.delete(normalizedDir);
        setLoadingDirPath((current) => (current === normalizedDir ? null : current));
      }
    },
    [commitLoadedChildrenByDir],
  );

  const loadChildrenForDir = useCallback(
    (dirPath: string, options?: ExplorerChildrenLoadOptions) => {
      const normalizedDir = explorerDirKey(dirPath);
      setPendingLoadDirs((prev) => addPendingLoadDir(prev, normalizedDir));
      const run = async () => {
        try {
          await loadChildrenForDirInner(dirPath, options);
        } finally {
          setPendingLoadDirs((prev) => removePendingLoadDir(prev, normalizedDir));
        }
      };
      if (options?.userInitiated) {
        return runExplorerUserLoad(run);
      }
      return new Promise<void>((resolve) => {
        enqueueExplorerLoad(async () => {
          await run();
          resolve();
        });
      });
    },
    [loadChildrenForDirInner],
  );

  const loadDirWithAncestors = useCallback(
    async (dirPath: string, options?: ExplorerChildrenLoadOptions) => {
      const key = explorerDirKey(dirPath);
      if (!key) {
        await loadChildrenForDir("", options);
        return;
      }
      const parts = key.split("/").filter(Boolean);
      const ancestors: string[] = [];
      let acc = "";
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        ancestors.push(acc);
      }
      await Promise.all(ancestors.map((dir) => loadChildrenForDir(dir, options)));
    },
    [loadChildrenForDir],
  );

  const reloadExplorer = useCallback(async () => {
    explorerScanGenerationRef.current += 1;
    loadInFlightRef.current.clear();
    setLoadingDirPath(null);
    setPendingLoadDirs(new Set());
    changedDirKeysRef.current.clear();
    prevTreeRef.current = [];
    setLoading(true);
    try {
      await yieldToPaint();
      setLoadedChildrenByDir(new Map());
      await loadChildrenForDir("", { force: true });
    } finally {
      setLoading(false);
      setIsRefreshing(false);
    }
  }, [loadChildrenForDir]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const dirs = expandedDirs;
      const path = repositoryPath;
      const persist = () => writeExplorerExpandedToSession(path, dirs);
      if (typeof requestIdleCallback === "function") {
        requestIdleCallback(persist, { timeout: 3000 });
      } else {
        persist();
      }
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [repositoryPath, expandedDirs]);

  useEffect(() => {
    let cancelled = false;
    const path = repositoryPath.trim();
    if (!path) {
      setLoadedChildrenByDir(new Map());
      setLoadedRepositoryPath("");
      setLoadError(null);
      setIsRefreshing(false);
      setLoading(false);
      loadInFlightRef.current.clear();
      setLoadingDirPath(null);
      setPendingLoadDirs(new Set());
      changedDirKeysRef.current.clear();
      prevTreeRef.current = [];
      setInlineRename(null);
      setInlineCreate(null);
      setExplorerCtx(null);
      return;
    }
    setLoadError(null);
    explorerScanGenerationRef.current += 1;
    loadInFlightRef.current.clear();
    restoreExpandedDirsDeferredRef.current = true;
    setLoadingDirPath(null);
    setPendingLoadDirs(new Set());
    changedDirKeysRef.current.clear();
    prevTreeRef.current = [];
    // 仓库变更：旧 inline 行对应路径不再存在，必须清掉避免悬挂 row。
    setInlineRename(null);
    setInlineCreate(null);
    setExplorerCtx(null);
    const generation = explorerScanGenerationRef.current;

    const cachedRoot = getCachedRepositoryExplorerRootChildren(path);
    const restoredExpanded = sanitizeExplorerExpandedDirsForRestore(
      readExplorerExpandedFromSession(path) ?? new Set(),
    );

    if (cachedRoot) {
      const initial = new Map([["", normalizeExplorerEntries(cachedRoot)]]);
      loadedChildrenByDirRef.current = initial;
      setLoadedChildrenByDir(initial);
      setChildrenMapRevision((revision) => revision + 1);
      setLoadedRepositoryPath(path);
      dispatchExpand({ type: "replace", dirs: restoredExpanded });
      setSelected(null);
      setInlineCreate(null);
      setInlineRename(null);
      setDeletePop(null);
      setIsRefreshing(false);
      setLoading(false);
    } else {
      setLoadedChildrenByDir(new Map());
      setLoadedRepositoryPath(path);
      setLoading(true);
    }

    const canApplyRootLoad = () =>
      shouldApplyExplorerLoadResult({
        requestGeneration: generation,
        currentGeneration: explorerScanGenerationRef.current,
        requestRepositoryPath: path,
        currentRepositoryPath: repositoryPathRef.current.trim(),
        cancelled,
      });

    let backgroundRefreshTimer: number | null = null;
    if (cachedRoot) {
      // 已有 hover / 上次 listing：切仓先画缓存，1.5s 后再静默刷新。
      backgroundRefreshTimer = window.setTimeout(() => {
        void (async () => {
          try {
            const children = await refreshRepositoryExplorerRootChildren(path);
            if (!canApplyRootLoad()) return;
            setCachedRepositoryExplorerRootChildren(path, children);
            commitLoadedChildrenByDir((prev) => {
              const existing = prev.get("");
              if (
                existing &&
                existing.length === children.length &&
                existing.every(
                  (item, index) =>
                    item.path === children[index]!.path && item.isDir === children[index]!.isDir,
                )
              ) {
                return prev;
              }
              const next = new Map(prev);
              next.set("", children);
              return next;
            });
          } catch {
            /* 保留切仓时画出的缓存树 */
          }
        })();
      }, EXPLORER_ROOT_BACKGROUND_REFRESH_MS);
    } else {
      void (async () => {
        try {
          let children: RepositoryExplorerEntry[];
          let compactDirs: CompactDirListing[] = [];
          try {
            const compact = await listRepositoryExplorerChildrenCompact(path, "");
            children = normalizeExplorerEntries(compact.entries);
            compactDirs = compact.compactDirs ?? [];
          } catch {
            children = await ensureRepositoryExplorerRootChildren(path);
          }
          if (!canApplyRootLoad()) return;
          setCachedRepositoryExplorerRootChildren(path, children);
          const initial = new Map<string, RepositoryExplorerEntry[]>([["", children]]);
          for (const extra of compactDirs) {
            const extraKey = explorerDirKey(extra.dir);
            if (extraKey) {
              initial.set(extraKey, normalizeExplorerEntries(extra.entries));
            }
          }
          loadedChildrenByDirRef.current = initial;
          setLoadedChildrenByDir(initial);
          setChildrenMapRevision((revision) => revision + 1);
          dispatchExpand({ type: "replace", dirs: restoredExpanded });
          setLoadedRepositoryPath(path);
          setLoadError(null);
        } catch (error) {
          if (!canApplyRootLoad()) return;
          const msg = error instanceof Error ? error.message : String(error);
          setLoadError(msg);
          setLoadedChildrenByDir(new Map());
          setLoadedRepositoryPath(path);
        } finally {
          if (canApplyRootLoad()) {
            setIsRefreshing(false);
            setLoading(false);
          }
        }
      })();
    }

    return () => {
      cancelled = true;
      if (backgroundRefreshTimer != null) {
        window.clearTimeout(backgroundRefreshTimer);
      }
      loadInFlightRef.current.clear();
      setLoadingDirPath(null);
      setPendingLoadDirs(new Set());
    };
  }, [repositoryPath]);

  useEffect(() => {
    const path = repositoryPath.trim();
    // 抹掉所有前导 `/`，让 `/core/index` / `///core/index` 与 `core/index` 等价；
    // 抹完后长度不足（输入仅 `/` 或纯空白）则按未输入处理。
    const normalizedQuery = deferredSearchQuery.replace(/^\/+/, "");
    if (
      !path ||
      !normalizedQuery ||
      normalizedQuery.length < MIN_EXPLORER_SEARCH_QUERY_LEN
    ) {
      setSearchResultRows([]);
      setSearchTruncated(false);
      setSearchPending(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setSearchPending(true);
    void (async () => {
      try {
        const entries = await searchRepositoryFiles(path, normalizedQuery, undefined, { signal });
        if (signal.aborted) {
          return;
        }
        setSearchResultRows(searchEntriesToRows(entries));
        setSearchTruncated(entries.length >= EXPLORER_SEARCH_BACKEND_LIMIT);
      } catch {
        if (!signal.aborted) {
          setSearchResultRows([]);
          setSearchTruncated(false);
        }
      } finally {
        if (!signal.aborted) {
          setSearchPending(false);
        }
      }
    })();
    return () => {
      controller.abort();
    };
  }, [deferredSearchQuery, repositoryPath]);

  useEffect(() => {
    inlineCreateRef.current = inlineCreate;
  }, [inlineCreate]);

  /** Session-expanded folders: shallow-first background loads; re-run when parents land in the map. */
  useEffect(() => {
    if (!hasRootLoaded || treeStale) {
      return;
    }
    const sorted = [...expandedDirs]
      .map(explorerDirKey)
      .filter(Boolean)
      .sort((a, b) => a.length - b.length || a.localeCompare(b))
      .slice(0, MAX_RESTORED_EXPLORER_EXPANDED_DIRS);
    const startLoads = () => {
      for (const dir of sorted) {
        if (loadedChildrenByDirRef.current.has(dir) || loadInFlightRef.current.has(dir)) {
          continue;
        }
        const parent = explorerParentDir(dir);
        if (parent && !loadedChildrenByDirRef.current.has(parent)) {
          continue;
        }
        void loadChildrenForDir(dir);
      }
    };
    if (restoreExpandedDirsDeferredRef.current) {
      const timer = window.setTimeout(() => {
        restoreExpandedDirsDeferredRef.current = false;
        startLoads();
      }, EXPLORER_EXPANDED_RESTORE_DEFER_MS);
      return () => window.clearTimeout(timer);
    }
    startLoads();
    return undefined;
  }, [childrenMapRevision, expandedDirs, hasRootLoaded, loadChildrenForDir, treeStale]);

  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;

  const handleToggleDir = useCallback(
    (dirPath: string) => {
      const normalizedDir = explorerDirKey(dirPath);
      const loadStillRunning =
        loadInFlightRef.current.has(normalizedDir) ||
        pendingLoadDirsRef.current.has(normalizedDir);
      const intent = resolveRepositoryDirToggleIntent({
        isExpanded: expandedDirsRef.current.has(normalizedDir),
        childrenLoaded:
          loadedChildrenByDirRef.current.has(normalizedDir) && !loadStillRunning,
      });
      const userLoad: ExplorerChildrenLoadOptions = { userInitiated: true, force: true };
      if (intent === "load-children-only") {
        void loadDirWithAncestors(normalizedDir, userLoad);
        return;
      }
      if (intent === "expand-and-load") {
        flushSync(() => {
          dispatchExpand({ type: "expandAncestors", parentDir: normalizedDir });
        });
        void loadDirWithAncestors(normalizedDir, userLoad);
        return;
      }
      dispatchExpand({ type: "toggle", path: normalizedDir });
    },
    [loadDirWithAncestors],
  );

  const inlineRenameRef = useRef<ExplorerInlineRenameState | null>(null);
  inlineRenameRef.current = inlineRename;
  const silentSyncInFlightRef = useRef(false);
  const lastSilentSyncFinishedAtRef = useRef(0);
  const deferredSearchQueryRef = useRef(deferredSearchQuery);
  deferredSearchQueryRef.current = deferredSearchQuery;

  /**
   * 静默增量同步根目录与已展开子目录：
   * - 仅在文件列表实际发生变化（新增/删除/重命名）时才更新 React 状态，零闪烁、零多余重渲染
   * - 用户正在行内新建或重命名时自动跳过，避免打断输入
   */
  const syncVisibleDirsSilently = useCallback(async () => {
    const requestPath = repositoryPathRef.current.trim();
    if (!requestPath || silentSyncInFlightRef.current) return;
    if (inlineCreateRef.current || inlineRenameRef.current) return;
    const loadedMap = loadedChildrenByDirRef.current;
    if (!loadedMap.has("")) return;

    silentSyncInFlightRef.current = true;
    try {
      const expandedLoadedDirs = [...expandedDirsRef.current]
        .map(explorerDirKey)
        .filter((dir) => Boolean(dir) && loadedMap.has(dir))
        .sort((a, b) => a.length - b.length || a.localeCompare(b))
        .slice(0, MAX_SILENT_SYNC_EXPANDED_DIRS);
      const dirsToSync = ["", ...expandedLoadedDirs].filter(
        (dirKey) => !loadInFlightRef.current.has(dirKey),
      );

      const updates = new Map<string, RepositoryExplorerEntry[]>();
      const missingDirs: string[] = [];

      for (let i = 0; i < dirsToSync.length; i += SILENT_SYNC_BATCH_CONCURRENCY) {
        const batch = dirsToSync.slice(i, i + SILENT_SYNC_BATCH_CONCURRENCY);
        const results = await Promise.all(
          batch.map(async (dirKey) => {
            try {
              const latest = normalizeExplorerEntries(
                await listRepositoryExplorerChildren(requestPath, dirKey),
              );
              return { dirKey, latest, missing: false as const };
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              return {
                dirKey,
                latest: null,
                missing: Boolean(dirKey && isExplorerDirectoryMissingError(msg)),
              };
            }
          }),
        );
        if (
          !shouldApplyExplorerChildLoadResult({
            requestRepositoryPath: requestPath,
            currentRepositoryPath: repositoryPathRef.current.trim(),
          })
        ) {
          return;
        }
        for (const item of results) {
          if (item.missing) {
            missingDirs.push(item.dirKey);
            continue;
          }
          if (!item.latest) continue;
          const prev = loadedChildrenByDirRef.current.get(item.dirKey);
          if (!explorerEntriesEqual(prev, item.latest)) {
            updates.set(item.dirKey, item.latest);
          }
        }
      }

      if (updates.size > 0 || missingDirs.length > 0) {
        const changedKeys = [...updates.keys(), ...missingDirs];
        commitLoadedChildrenByDir((prev) => {
          let next = new Map(prev);
          for (const [dirKey, entries] of updates.entries()) {
            next.set(dirKey, entries);
          }
          for (const missingDir of missingDirs) {
            next = pruneStaleExplorerDirFromMap(next, missingDir);
          }
          return next;
        }, changedKeys);
        const nextRoot = updates.get("");
        if (nextRoot) {
          setCachedRepositoryExplorerRootChildren(requestPath, nextRoot);
        }
        for (const missingDir of missingDirs) {
          dispatchExpand({ type: "pruneSubtree", rootPath: missingDir });
        }
        // 若当前处于文件搜索态，同步刷新搜索结果让新建文件立即可搜到
        const activeQuery = deferredSearchQueryRef.current.replace(/^\/+/, "");
        if (activeQuery.length >= MIN_EXPLORER_SEARCH_QUERY_LEN) {
          void searchRepositoryFiles(requestPath, activeQuery)
            .then((entries) => {
              if (
                repositoryPathRef.current.trim() === requestPath &&
                deferredSearchQueryRef.current.replace(/^\/+/, "") === activeQuery
              ) {
                setSearchResultRows(searchEntriesToRows(entries));
                setSearchTruncated(entries.length >= EXPLORER_SEARCH_BACKEND_LIMIT);
              }
            })
            .catch(() => {});
        }
      }
    } finally {
      silentSyncInFlightRef.current = false;
      lastSilentSyncFinishedAtRef.current = Date.now();
    }
  }, [commitLoadedChildrenByDir]);

  // 三层自动同步：1) 后端 notify 文件监听(git-changed) 2) 窗口回焦/可见 3) 前台轻量兜底轮询
  useEffect(() => {
    const targetRepoKey = normalizeRepoPathKey(repositoryPath);
    if (!targetRepoKey || !hasRootLoaded || treeStale) return;

    let disposed = false;
    let debounceTimer: number | null = null;
    let unlistenGitChanged: (() => void) | null = null;

    const scheduleSync = () => {
      if (disposed) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (debounceTimer != null) {
        window.clearTimeout(debounceTimer);
      }
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        if (!disposed) {
          void syncVisibleDirsSilently();
        }
      }, EXPLORER_LIVE_SYNC_DEBOUNCE_MS);
    };

    if (isTauriIpcAlive()) {
      void listen<{ path?: string }>("git-changed", (event) => {
        const changedRepo = normalizeRepoPathKey(event.payload?.path);
        if (!changedRepo || changedRepo === targetRepoKey) {
          scheduleSync();
        }
      })
        .then((unlisten) => {
          if (disposed) {
            safeUnlisten(unlisten);
            return;
          }
          unlistenGitChanged = () => safeUnlisten(unlisten);
        })
        .catch(() => {});
    }

    const onWindowFocus = () => scheduleSync();
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        scheduleSync();
      }
    };
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    const pollTimer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (Date.now() - lastSilentSyncFinishedAtRef.current < EXPLORER_LIVE_POLL_MIN_GAP_MS) return;
      void syncVisibleDirsSilently();
    }, EXPLORER_LIVE_POLL_INTERVAL_MS);

    return () => {
      disposed = true;
      if (debounceTimer != null) {
        window.clearTimeout(debounceTimer);
      }
      window.clearInterval(pollTimer);
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unlistenGitChanged?.();
    };
  }, [hasRootLoaded, repositoryPath, syncVisibleDirsSilently, treeStale]);

  const handleRefresh = useCallback(() => {
    void reloadExplorer();
  }, [reloadExplorer]);

  const handleCollapseAll = useCallback(() => {
    dispatchExpand({ type: "collapseAll" });
  }, []);

  const handleExpandSubtree = useCallback(
    async (dirPath: string) => {
      const normalizedDir = explorerDirKey(dirPath);
      const requestPath = repositoryPathRef.current.trim();
      if (!requestPath || !normalizedDir) {
        return;
      }
      setPendingLoadDirs((prev) => addPendingLoadDir(prev, normalizedDir));
      try {
        const listings = await listRepositoryExplorerSubtree(requestPath, normalizedDir);
        if (
          !shouldApplyExplorerChildLoadResult({
            requestRepositoryPath: requestPath,
            currentRepositoryPath: repositoryPathRef.current.trim(),
          })
        ) {
          return;
        }
        const expandedKeys: string[] = [];
        commitLoadedChildrenByDir((prev) => {
          for (const listing of listings) {
            const key = explorerDirKey(listing.dir);
            prev.set(key, normalizeExplorerEntries(listing.entries));
            if (key) {
              expandedKeys.push(key);
            }
          }
          return prev;
        });
        dispatchExpand({ type: "expandMany", dirs: expandedKeys });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        message.error(`展开子目录失败：${msg}`);
      } finally {
        setPendingLoadDirs((prev) => removePendingLoadDir(prev, normalizedDir));
      }
    },
    [commitLoadedChildrenByDir],
  );

  const handleCollapseSubtree = useCallback((dirPath: string) => {
    const normalizedDir = explorerDirKey(dirPath);
    if (!normalizedDir) {
      return;
    }
    dispatchExpand({ type: "pruneSubtree", rootPath: normalizedDir });
  }, []);

  const handleToggleDirRecursive = useCallback(
    (dirPath: string) => {
      const normalizedDir = explorerDirKey(dirPath);
      if (!normalizedDir) {
        return;
      }
      if (expandedDirsRef.current.has(normalizedDir)) {
        handleCollapseSubtree(normalizedDir);
      } else {
        void handleExpandSubtree(normalizedDir);
      }
    },
    [handleCollapseSubtree, handleExpandSubtree],
  );

  const handleExplorerContextMenu = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-repo-inline-create], [data-repo-inline-rename]")) {
      return;
    }
    const row = (event.target as HTMLElement).closest("[data-repo-path]");
    if (!row) {
      return;
    }
    event.preventDefault();
    const path = row.getAttribute("data-repo-path") ?? "";
    const isDir = row.getAttribute("data-repo-is-dir") === "1";
    const { x, y } = clampExplorerMenuPosition(event.clientX, event.clientY);
    setExplorerCtx({ x, y, path, isDir });
  }, []);

  const performDeletePath = useCallback(
    async (relativePath: string): Promise<boolean> => {
      try {
        await deleteRepositoryEntry(repositoryPath, relativePath);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        message.error(`删除失败：${msg}`);
        return false;
      }
      refreshGitRepositoryUi(repositoryPath);
      setLoadedChildrenByDir((prev) => pruneLoadedChildrenMap(prev, relativePath));
      const parentDir = relativePath.includes("/")
        ? relativePath.slice(0, relativePath.lastIndexOf("/"))
        : "";
      await loadChildrenForDir(parentDir, { force: true });
      setSelected((prev) => {
        if (!prev) {
          return prev;
        }
        if (prev.path === relativePath || prev.path.startsWith(`${relativePath}/`)) {
          return null;
        }
        return prev;
      });
      dispatchExpand({ type: "pruneSubtree", rootPath: relativePath });
      return true;
    },
    [loadChildrenForDir, repositoryPath],
  );

  const expandAncestorsForDir = useCallback(
    (parentDir: string) => {
      const normalizedParent = explorerDirKey(parentDir);
      if (!normalizedParent) {
        return;
      }
      dispatchExpand({ type: "expandAncestors", parentDir: normalizedParent });
      void loadDirWithAncestors(normalizedParent);
    },
    [loadDirWithAncestors],
  );

  const revealExplorerPath = useCallback(
    async (relativePath: string, isDir: boolean) => {
      const normalized = relativePath.replace(/^[/\\]+/, "").replace(/[/\\]+$/, "").trim();
      if (!normalized) {
        return;
      }
      if (isDir) {
        expandAncestorsForDir(normalized);
        await loadDirWithAncestors(normalized, { userInitiated: true });
      } else {
        const parent = normalized.includes("/")
          ? normalized.slice(0, normalized.lastIndexOf("/"))
          : "";
        expandAncestorsForDir(parent);
        await loadDirWithAncestors(parent, { userInitiated: true });
      }
      setSelected({ path: normalized, isDir });
    },
    [expandAncestorsForDir, loadDirWithAncestors],
  );

  const handleRevealSearchDir = useCallback(
    (dirPath: string) => {
      onClearExplorerSearch?.();
      void revealExplorerPath(dirPath, true);
    },
    [onClearExplorerSearch, revealExplorerPath],
  );

  useEffect(() => {
    if (!repositoryPath.trim() || !hasRootLoaded || !explorerRevealTarget) {
      return;
    }
    const pending = consumePendingExplorerReveal(repositoryPath, explorerRevealTarget);
    if (!pending) {
      return;
    }
    void revealExplorerPath(pending.relativePath, pending.isDirectory);
  }, [explorerRevealTarget, hasRootLoaded, repositoryPath, revealExplorerPath]);

  useEffect(() => {
    if (typeof window === "undefined" || !explorerRevealTarget) {
      return;
    }
    const onRevealRequested = (event: Event) => {
      const detail = (event as CustomEvent<PendingExplorerReveal>).detail;
      if (!detail) {
        return;
      }
      if (detail.repositoryPath.trim() !== repositoryPath.trim()) {
        return;
      }
      if (!explorerRevealMatchesTarget(detail, explorerRevealTarget)) {
        return;
      }
      if (!hasRootLoaded) {
        return;
      }
      clearPendingExplorerReveal();
      void revealExplorerPath(detail.relativePath, detail.isDirectory);
    };
    window.addEventListener(WISE_EXPLORER_REVEAL_REQUESTED, onRevealRequested);
    return () => {
      window.removeEventListener(WISE_EXPLORER_REVEAL_REQUESTED, onRevealRequested);
    };
  }, [explorerRevealTarget, hasRootLoaded, repositoryPath, revealExplorerPath]);

  const openInlineCreate = useCallback(
    (type: "file" | "folder", parentDir: string) => {
      if (search.trim()) {
        onClearExplorerSearch?.();
      }
      expandAncestorsForDir(parentDir);
      setInlineRowKey((k) => k + 1);
      setInlineCreate({
        type,
        parentDir,
        value: type === "file" ? "新文件.txt" : "新建文件夹",
      });
    },
    [expandAncestorsForDir, onClearExplorerSearch, search],
  );

  /**
   * 启动行内重命名：右击菜单或后续 F2 入口调用；先清掉其他 inline 状态避免冲突。
   * 必须在 `explorerContextMenuItems` 之前声明：其 useMemo 闭包内同步引用本标识符（依赖数组
   * 也是按 ES 严格模式求值），否则会触发 `Cannot access 'startInlineRename' before initialization`
   * TDZ。
   */
  const startInlineRename = useCallback((path: string, isDir: boolean) => {
    if (!path) return;
    const slash = path.lastIndexOf("/");
    const originalName = slash >= 0 ? path.slice(slash + 1) : path;
    if (!originalName) return;
    setInlineCreate(null);
    setExplorerCtx(null);
    setInlineRename({ path, isDir, originalName, value: originalName });
  }, []);

  const explorerContextMenuItems = useMemo((): MenuProps["items"] => {
    const snap = explorerCtx;
    if (!snap) {
      return [];
    }
    const close = () => setExplorerCtx(null);
    const targetForCreate = explorerTargetDirForCreate({
      path: snap.path,
      isDir: snap.isDir,
    });

    const abs = joinRepositoryAbsolutePath(repositoryPath, snap.path);
    const openDirAbs = explorerOpenDirectoryAbsPath(repositoryPath, {
      path: snap.path,
      isDir: snap.isDir,
    });
    const tryOpenWithApp = (label: string, appName: string) => () => {
      close();
      void openWorkspaceIn(abs, { appName }).catch((e) => {
        message.error(`${label} 打开失败：${e instanceof Error ? e.message : String(e)}`);
      });
    };
    const tryOpenWithCommand = (label: string, command: string, args: string[] = []) => () => {
      close();
      void openWorkspaceIn(abs, { command, args }).catch((e) => {
        message.error(`${label} 打开失败：${e instanceof Error ? e.message : String(e)}`);
      });
    };
    const openWithDefaultApp = () => {
      close();
      void openInFinder(abs).catch((e) => {
        message.error(`打开失败：${e instanceof Error ? e.message : String(e)}`);
      });
    };

    const captureItems = buildCaptureExtensionContextMenuItems({
      repositoryPath,
      relativePath: snap.path,
      onClose: close,
      onSuccess: (_name) => {},
      onError: (err) => {
        message.error(err);
      },
    });

    const copyText = async (label: string, value: string) => {
      close();
      try {
        await navigator.clipboard.writeText(value);
        message.success(`${label}已复制`);
      } catch {
        message.error("复制失败");
      }
    };
    // 名称取路径末尾段；根目录点击时 snap.path 为空，回退到完整相对路径或仓库名。
    const entryName =
      snap.path.split("/").filter(Boolean).pop() ||
      snap.path ||
      repositoryPath.split(/[/\\]/).filter(Boolean).pop() ||
      "";

    const mod = explorerContextMenuModKey();
    const shiftMod = explorerContextMenuShiftModKey();

    const standardItems: NonNullable<MenuProps["items"]> = [
      ...captureItems,
      {
        key: "nf",
        label: "新建文件",
        onClick: () => {
          close();
          openInlineCreate("file", targetForCreate);
        },
      },
      {
        key: "nd",
        label: "新建文件夹",
        onClick: () => {
          close();
          openInlineCreate("folder", targetForCreate);
        },
      },
      { type: "divider" },
      {
        key: "rename",
        label: "重命名",
        disabled: !snap.path,
        onClick: () => {
          close();
          startInlineRename(snap.path, snap.isDir);
        },
      },
      { type: "divider" },
      {
        key: "copy-name",
        label: "复制名称",
        disabled: !entryName,
        onClick: () => {
          void copyText("名称", entryName);
        },
      },
      {
        key: "copy-relpath",
        label: "复制相对路径",
        disabled: !snap.path,
        onClick: () => {
          void copyText("相对路径", snap.path);
        },
      },
      {
        key: "copy-abspath",
        label: "复制绝对路径",
        onClick: () => {
          void copyText("绝对路径", abs);
        },
      },
      {
        key: "open-directory",
        label: snap.isDir ? "打开目录" : "打开上级目录",
        disabled: !openDirAbs,
        onClick: () => {
          close();
          void openInFinder(openDirAbs).catch((e) => {
            message.error(`打开目录失败：${e instanceof Error ? e.message : String(e)}`);
          });
        },
      },
      ...(snap.isDir && snap.path
        ? [
            { type: "divider" as const },
            {
              key: "expand-subtree",
              label: "展开所有子目录",
              onClick: () => {
                close();
                void handleExpandSubtree(snap.path);
              },
            },
            {
              key: "collapse-subtree",
              label: "收起所有子目录",
              onClick: () => {
                close();
                handleCollapseSubtree(snap.path);
              },
            },
          ]
        : []),
      { type: "divider" },
      {
        key: "search-file",
        label: explorerContextMenuLabel("搜索文件", `${mod}F`),
        onClick: () => {
          close();
          // 携带右键目标目录作为搜索范围；AppImpl 监听读取后预置命令面板 scopeDir。
          void emit("global-open-filename-search", { scopeDir: targetForCreate });
        },
      },
      {
        key: "search-content",
        label: explorerContextMenuLabel("搜索内容", `${shiftMod}F`),
        onClick: () => {
          close();
          void emit("global-open-content-search", { scopeDir: targetForCreate });
        },
      },
      { type: "divider" },
      {
        key: "del",
        label: "删除",
        danger: true,
        onClick: (info) => {
          const ev = info.domEvent;
          if (!("clientX" in ev)) {
            close();
            return;
          }
          close();
          setDeletePop({
            x: ev.clientX,
            y: ev.clientY,
            path: snap.path,
            isDir: snap.isDir,
          });
        },
      },
    ];

    const isWordFile = !snap.isDir && isWordOfficeDocumentPath(snap.path);
    if (!isWordFile) {
      return standardItems;
    }

    return [
      { key: "ext-root", label: "在外部应用中打开", children: externalOpenItems(openWithDefaultApp, tryOpenWithApp, tryOpenWithCommand) },
      { type: "divider" },
      ...standardItems,
    ];
  }, [
    explorerCtx,
    repositoryPath,
    openInlineCreate,
    startInlineRename,
    handleExpandSubtree,
    handleCollapseSubtree,
  ]);

  const cancelInlineCreate = useCallback(() => {
    setInlineCreate(null);
    setInlineRename(null);
  }, []);

  /**
   * 提交重命名：调后端 rename_repository_entry。
   * 成功 → 清状态、刷新父目录缓存、把选中态迁到新路径；
   * 失败 → 保持 inlineRename 行（保留用户输入），弹错提示。
   */
  const commitInlineRename = useCallback(
    async (nextValue: string) => {
      const cur = inlineRename;
      if (!cur) return;
      const trimmed = nextValue.trim();
      if (!trimmed) {
        setInlineRename(null);
        return;
      }
      if (trimmed === cur.originalName) {
        // 与原名相同：不触发后端请求，保留 inline 行让用户继续修改。
        return;
      }
      if (
        trimmed.includes("..") ||
        trimmed.includes("/") ||
        trimmed.includes("\\") ||
        trimmed.startsWith(".")
      ) {
        message.warning("名称不合法");
        return;
      }
      const parentDir = cur.path.includes("/")
        ? cur.path.slice(0, cur.path.lastIndexOf("/"))
        : "";
      const newRelative = parentDir ? `${parentDir}/${trimmed}` : trimmed;
      try {
        await renameRepositoryEntry(repositoryPath, cur.path, newRelative);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        message.error(`重命名失败：${msg}`);
        return;
      }
      setInlineRename(null);
      // 原子 rename 后，原路径已不存在；丢掉父目录缓存并强制重读，避免 delete+create 双流程竞态。
      setLoadedChildrenByDir((prev) => {
        const next = new Map(prev);
        next.delete(parentDir);
        return next;
      });
      // 文件夹重命名：旧路径子树缓存需整体丢弃。
      if (cur.isDir) {
        dispatchExpand({ type: "pruneSubtree", rootPath: cur.path });
      }
      await loadChildrenForDir(parentDir, { force: true });
      // 保留展开态：若用户已展开被重命名的目录，迁移其路径并刷新对应目录缓存。
      if (cur.isDir && expandedDirsRef.current.has(cur.path)) {
        dispatchExpand({ type: "renameDir", fromPath: cur.path, toPath: newRelative });
        await loadChildrenForDir(newRelative, { force: true });
      }
      setSelected({ path: newRelative, isDir: cur.isDir });
    },
    [inlineRename, loadChildrenForDir, repositoryPath],
  );

  const moveInFlightRef = useRef(false);
  const moveExplorerEntry = useCallback(
    async (fromPath: string, toPath: string, isDir: boolean) => {
      if (moveInFlightRef.current || fromPath === toPath) {
        return;
      }
      moveInFlightRef.current = true;
      try {
        await renameRepositoryEntry(repositoryPath, fromPath, toPath);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        message.error(`移动失败：${msg}`);
        return;
      }
      try {
        const fromParent = explorerParentDir(fromPath);
        const toParent = explorerParentDir(toPath);
        const wasExpanded = isDir && expandedDirsRef.current.has(fromPath);
        setLoadedChildrenByDir((prev) => {
          let next = new Map(prev);
          next.delete(fromParent);
          next.delete(toParent);
          if (isDir) {
            next = pruneLoadedChildrenMap(next, fromPath);
          }
          return next;
        });
        if (isDir) {
          dispatchExpand({ type: "renameDir", fromPath, toPath });
        }
        if (toParent) {
          dispatchExpand({ type: "expandAncestors", parentDir: toParent });
        }
        await loadChildrenForDir(fromParent, { force: true });
        if (toParent !== fromParent) {
          await loadChildrenForDir(toParent, { force: true });
        }
        if (wasExpanded) {
          await loadChildrenForDir(toPath, { force: true });
        }
        setSelected({ path: toPath, isDir });
      } finally {
        moveInFlightRef.current = false;
      }
    },
    [loadChildrenForDir, repositoryPath],
  );

  const handleDropHoverExpandDir = useCallback(
    (dirPath: string) => {
      expandAncestorsForDir(dirPath);
    },
    [expandAncestorsForDir],
  );

  const handleInlineRenameCommit = useCallback(
    (value: string) => {
      void commitInlineRename(value);
    },
    [commitInlineRename],
  );

  const handleToolbarNewFile = useCallback(() => {
    openInlineCreate("file", explorerTargetDirForCreate(selected));
  }, [openInlineCreate, selected]);

  const handleToolbarNewFolder = useCallback(() => {
    openInlineCreate("folder", explorerTargetDirForCreate(selected));
  }, [openInlineCreate, selected]);

  const expandAncestorDirs = useCallback((relativePath: string, isDir: boolean) => {
    const parts = relativePath.split("/").filter(Boolean);
    const dirDepth = isDir ? parts.length : Math.max(0, parts.length - 1);
    if (dirDepth === 0) {
      return;
    }
    const parentDir = parts.slice(0, dirDepth).join("/");
    dispatchExpand({ type: "expandAncestors", parentDir });
  }, []);

  const commitInlineCreate = useCallback(async () => {
    const cur = inlineCreateRef.current;
    if (!cur) {
      return;
    }
    const name = cur.value.trim();
    if (!name) {
      setInlineCreate(null);
      return;
    }
    if (name.includes("..") || name.startsWith("/") || name.startsWith("\\")) {
      message.warning("名称不合法");
      return;
    }
    const relative = cur.parentDir ? `${cur.parentDir}/${name}` : name;
    try {
      if (cur.type === "file") {
        await createRepositoryFile(repositoryPath, relative);
      } else {
        await createRepositoryDirectory(repositoryPath, relative);
      }
      setInlineCreate(null);
      const parentDir = cur.parentDir;
      setLoadedChildrenByDir((prev) => {
        const next = new Map(prev);
        next.delete(parentDir || "");
        return next;
      });
      await loadChildrenForDir(parentDir || "", { force: true });
      expandAncestorDirs(relative, cur.type === "folder");
      setSelected({
        path: relative,
        isDir: cur.type === "folder",
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      message.error(`创建失败：${msg}`);
    }
  }, [expandAncestorDirs, loadChildrenForDir, repositoryPath]);

  const handleInlineValueChange = useCallback((value: string) => {
    setInlineCreate((prev) => (prev ? { ...prev, value } : null));
  }, []);

  const handleSelectNode = useCallback((path: string, isDir: boolean) => {
    setSelected({ path, isDir });
  }, []);

  const clearSelection = useCallback(() => {
    setSelected(null);
  }, []);

  const handleInlineCommit = useCallback(() => {
    void commitInlineCreate();
  }, [commitInlineCreate]);

  return {
    loading,
    isRefreshing,
    loadError,
    treeStale,
    hasRootLoaded,
    loadingDirKeys,
    expandedDirs,
    selected,
    inlineCreate,
    inlineRowKey,
    explorerCtx,
    setExplorerCtx,
    deletePop,
    setDeletePop,
    filteredTree,
    childrenMapRevision,
    searchResultRows,
    explorerSearchTruncated: searchTruncated,
    explorerSearchTooShort,
    explorerSearchPending,
    explorerContextMenuItems,
    handleToggleDir,
    handleToggleDirRecursive,
    handleExpandSubtree,
    handleCollapseSubtree,
    handleRevealSearchDir,
    expandEpoch,
    lastExpandPath,
    handleRefresh,
    handleCollapseAll,
    handleExplorerContextMenu,
    performDeletePath,
    handleToolbarNewFile,
    handleToolbarNewFolder,
    commitInlineCreate,
    handleInlineValueChange,
    handleSelectNode,
    clearSelection,
    handleInlineCommit,
    cancelInlineCreate,
    inlineRename,
    startInlineRename,
    commitInlineRename,
    handleInlineRenameCommit,
    moveExplorerEntry,
    handleDropHoverExpandDir,
  };
}

function externalOpenItems(
  openWithDefaultApp: () => void,
  tryOpenWithApp: (label: string, appName: string) => () => void,
  tryOpenWithCommand: (label: string, command: string, args?: string[]) => () => void,
): NonNullable<MenuProps["items"]> {
  if (isMacLikePlatform()) {
    return [
      { key: "ext-default", label: "用默认应用打开", onClick: openWithDefaultApp },
      { type: "divider" },
      { key: "ext-wps", label: "WPS Office", onClick: tryOpenWithApp("WPS Office", "WPS Office") },
      { key: "ext-word", label: "Microsoft Word", onClick: tryOpenWithApp("Microsoft Word", "Microsoft Word") },
      { key: "ext-pages", label: "Pages", onClick: tryOpenWithApp("Pages", "Pages") },
      { key: "ext-lo", label: "LibreOffice", onClick: tryOpenWithApp("LibreOffice", "LibreOffice") },
    ];
  }
  if (isWindowsPlatform()) {
    return [
      { key: "ext-default", label: "用默认应用打开", onClick: openWithDefaultApp },
      { type: "divider" },
      { key: "ext-wps", label: "WPS Office", onClick: tryOpenWithApp("WPS Office", "wps") },
      { key: "ext-word", label: "Microsoft Word", onClick: tryOpenWithApp("Microsoft Word", "WINWORD") },
    ];
  }
  return [
    { key: "ext-default", label: "用默认应用打开", onClick: openWithDefaultApp },
    { type: "divider" },
    { key: "ext-lo", label: "LibreOffice", onClick: tryOpenWithCommand("LibreOffice", "libreoffice") },
  ];
}
