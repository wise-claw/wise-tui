import { lazyWithRetry } from "../../utils/lazyWithRetry";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Button, Empty, Popover, Segmented, Select, Spin, Switch, Tooltip } from "antd";
import {
  BranchesOutlined,
  LeftOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
  RightOutlined,
  SlidersOutlined,
  SwapOutlined,
} from "@ant-design/icons";
import { gitCompareBranchesPage, gitListBranches } from "../../services/git";
import type {
  GitBranchCompareFile,
  GitBranchEntry,
  GitCompareBranchesPageResponse,
} from "../../types";
import {
  buildCompactCompareFileTree,
  flattenCompareTreeFileOrder,
} from "../../utils/branchCompareDiff";
import {
  pickDefaultCompareBranches,
  type BranchCompareDiffMode,
  type BranchCompareTabState,
} from "../../utils/branchCompareTab";
import type { GitPanelOpenFileOptions } from "../GitPanel/types";
import { IconKeyboardShortcuts } from "../icons/IconKeyboardShortcuts";
import {
  BranchCompareDiffCard,
  type BranchCompareFileContentCacheEntry,
  type BranchCompareLayoutMode,
} from "./BranchCompareDiffCard";
import {
  BranchCompareFileTree,
  type BranchCompareStatusFilter,
} from "./BranchCompareFileTree";
import "./BranchCompareTabSurface.css";

const LazyGraphBlameModal = lazyWithRetry(() =>
  import("../GitPanel/GraphBlameModal").then((m) => ({ default: m.GraphBlameModal })),
);
const LazyGitBlameCommitModal = lazyWithRetry(() =>
  import("../GitBlameCommitModal").then((m) => ({ default: m.GitBlameCommitModal })),
);

const DEFAULT_SIDEBAR_WIDTH_PX = 240;
const MIN_SIDEBAR_WIDTH_PX = 184;
const MAX_SIDEBAR_WIDTH_PX = 400;
/** 后端与前端统一分页大小：每页只计算并渲染 50 个文件的差异，大分支对比秒开 */
const DIFF_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 200;

export interface BranchCompareTabSurfaceProps {
  relativePath: string;
  state: BranchCompareTabState;
  isActive: boolean;
  onStateChange?: (relativePath: string, patch: Partial<BranchCompareTabState>) => void;
  onOpenRepositoryFile?: (relativePath: string, options?: GitPanelOpenFileOptions) => void;
}

export function BranchCompareTabSurface({
  relativePath,
  state,
  isActive,
  onStateChange,
  onOpenRepositoryFile,
}: BranchCompareTabSurfaceProps) {
  const repositoryPath = state.repositoryPath;
  const baseRef = state.baseRef;
  const headRef = state.headRef;
  const mode = state.mode;
  const refreshNonce = state.refreshNonce ?? 0;

  const [branches, setBranches] = useState<GitBranchEntry[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [compare, setCompare] = useState<GitCompareBranchesPageResponse | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localRefreshSeq, setLocalRefreshSeq] = useState(0);

  // View preferences
  const [layoutMode, setLayoutMode] = useState<BranchCompareLayoutMode>("split");
  const [browseMode, setBrowseMode] = useState<"stream" | "single">("stream");
  const [wrapLines, setWrapLines] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH_PX);

  // Tree & card interaction state
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<BranchCompareStatusFilter>("all");
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [viewedPaths, setViewedPaths] = useState<Set<string>>(() => new Set());
  const [collapsedPaths, setCollapsedPaths] = useState<Set<string>>(() => new Set());
  const [pageIndex, setPageIndex] = useState(0);

  // Blame / Commit detail modals
  const [blameTarget, setBlameTarget] = useState<{ path: string; revision: string; label: string } | null>(null);
  const [commitModalSha, setCommitModalSha] = useState<string | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const cardNodesRef = useRef<Map<string, HTMLElement>>(new Map());
  const contentCacheRef = useRef<Map<string, BranchCompareFileContentCacheEntry>>(new Map());
  const suppressScrollSpyUntilRef = useRef(0);
  const pendingSelectEdgeRef = useRef<"first" | "last" | null>(null);
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;

  const patchState = useCallback(
    (patch: Partial<BranchCompareTabState>) => {
      onStateChangeRef.current?.(relativePath, patch);
    },
    [relativePath],
  );

  // Load branch list for repository and auto-pick sensible defaults when unset
  useEffect(() => {
    if (!repositoryPath) return;
    let cancelled = false;
    setBranchesLoading(true);
    void gitListBranches(repositoryPath)
      .then((list) => {
        if (cancelled) return;
        setBranches(list);
        if (!baseRef.trim() || !headRef.trim()) {
          const picked = pickDefaultCompareBranches(list);
          const nextBase = baseRef.trim() || picked.baseRef;
          const nextHead = headRef.trim() || picked.headRef;
          if (nextBase !== baseRef || nextHead !== headRef) {
            patchState({ baseRef: nextBase, headRef: nextHead });
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setBranchesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repositoryPath, localRefreshSeq, refreshNonce]);

  const compareScopeKey = `${repositoryPath}\0${baseRef.trim()}\0${headRef.trim()}\0${mode}\0${localRefreshSeq}\0${refreshNonce}`;
  const lastScopeKeyRef = useRef(compareScopeKey);

  // Debounce search input before hitting backend pagination query
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setDebouncedSearchQuery("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedSearchQuery(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  // Reset pagination & interaction state when branch pair / mode / refresh changes
  useEffect(() => {
    if (lastScopeKeyRef.current === compareScopeKey) return;
    lastScopeKeyRef.current = compareScopeKey;
    setCompare(null);
    setViewedPaths(new Set());
    setCollapsedPaths(new Set());
    setSearchQuery("");
    setDebouncedSearchQuery("");
    setStatusFilter("all");
    setPageIndex(0);
    setActiveFilePath(null);
    pendingSelectEdgeRef.current = null;
  }, [compareScopeKey]);

  // Only include viewedPaths in backend query deps when "unviewed" filter is active
  const unviewedExcludePaths = useMemo(
    () => (statusFilter === "unviewed" ? Array.from(viewedPaths).sort() : null),
    [statusFilter, viewedPaths],
  );

  // Fetch current page of branch comparison from backend
  useEffect(() => {
    if (!repositoryPath || !baseRef.trim() || !headRef.trim()) {
      setCompare(null);
      setCompareLoading(false);
      return;
    }
    // Wait one render for scope reset so we don't fetch a stale pageIndex/filter on branch switch
    if (lastScopeKeyRef.current !== compareScopeKey) {
      return;
    }
    let cancelled = false;
    setCompareLoading(true);
    setError(null);
    void gitCompareBranchesPage({
      path: repositoryPath,
      baseRef: baseRef.trim(),
      headRef: headRef.trim(),
      mode,
      offset: pageIndex * DIFF_PAGE_SIZE,
      limit: DIFF_PAGE_SIZE,
      search: debouncedSearchQuery || undefined,
      statusFilter,
      excludePaths: unviewedExcludePaths ?? undefined,
    })
      .then((res) => {
        if (cancelled) return;
        setCompare(res);
        const edge = pendingSelectEdgeRef.current;
        pendingSelectEdgeRef.current = null;
        if (res.files.length === 0) {
          setActiveFilePath(null);
        } else {
          const ordered = flattenCompareTreeFileOrder(buildCompactCompareFileTree(res.files, viewedPaths));
          if (edge === "last") {
            setActiveFilePath(ordered[ordered.length - 1]?.path ?? res.files[res.files.length - 1]!.path);
          } else {
            setActiveFilePath(ordered[0]?.path ?? res.files[0]!.path);
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setCompareLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    repositoryPath,
    baseRef,
    headRef,
    mode,
    localRefreshSeq,
    refreshNonce,
    compareScopeKey,
    pageIndex,
    debouncedSearchQuery,
    statusFilter,
    unviewedExcludePaths,
  ]);

  // Build searchable grouped branch Select options
  const branchSelectOptions = useMemo(() => {
    const locals = branches.filter((b) => !b.isRemote);
    const remotes = branches.filter((b) => b.isRemote);
    const groups: Array<{
      label: string;
      value?: string;
      isCurrent?: boolean;
      options: Array<{ value: string; label: string; isCurrent: boolean }>;
    }> = [];
    if (locals.length > 0) {
      groups.push({
        label: "本地分支",
        options: locals.map((b) => ({
          value: b.name,
          label: b.name,
          isCurrent: b.isCurrent,
        })),
      });
    }
    if (remotes.length > 0) {
      groups.push({
        label: "远程分支",
        options: remotes.map((b) => ({
          value: b.name,
          label: b.name,
          isCurrent: b.isCurrent,
        })),
      });
    }
    return groups;
  }, [branches]);

  // Current page files from backend pagination (already filtered by search / statusFilter)
  const pageFiles = compare?.files ?? [];
  const totalFiles = compare?.totalFiles ?? 0;
  const filteredTotalFiles = compare?.filteredTotalFiles ?? 0;
  const statusCounts = useMemo(
    () => ({
      added: compare?.addedCount ?? 0,
      modified: compare?.modifiedCount ?? 0,
      deleted: compare?.deletedCount ?? 0,
    }),
    [compare?.addedCount, compare?.deletedCount, compare?.modifiedCount],
  );

  // Align current page's diff card order with compact directory tree order
  const orderedFiles = useMemo(() => {
    const tree = buildCompactCompareFileTree(pageFiles, viewedPaths);
    return flattenCompareTreeFileOrder(tree);
  }, [pageFiles, viewedPaths]);

  // Reset pagination when search or status filter changes
  useEffect(() => {
    setPageIndex(0);
  }, [debouncedSearchQuery, statusFilter]);

  // Keep activeFilePath valid when current page changes
  useEffect(() => {
    if (orderedFiles.length === 0) {
      setActiveFilePath(null);
      return;
    }
    if (!activeFilePath || !orderedFiles.some((f) => f.path === activeFilePath)) {
      setActiveFilePath(orderedFiles[0]!.path);
    }
  }, [activeFilePath, orderedFiles]);

  const cardRefCallback = useCallback((path: string, node: HTMLElement | null) => {
    if (node) {
      cardNodesRef.current.set(path, node);
    } else {
      cardNodesRef.current.delete(path);
    }
  }, []);

  const handleSelectFile = useCallback(
    (filePath: string) => {
      setActiveFilePath(filePath);
      setCollapsedPaths((prev) => {
        if (!prev.has(filePath)) return prev;
        const next = new Set(prev);
        next.delete(filePath);
        return next;
      });
      if (browseMode === "stream") {
        suppressScrollSpyUntilRef.current = Date.now() + 500;
        requestAnimationFrame(() => {
          const el = cardNodesRef.current.get(filePath);
          const container = scrollContainerRef.current;
          if (el && container) {
            const top = el.offsetTop - 8;
            container.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
          } else {
            el?.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        });
      } else {
        scrollContainerRef.current?.scrollTo({ top: 0 });
      }
    },
    [browseMode],
  );

  // Scroll spy: highlight the topmost visible card in the file tree
  const handleStreamScroll = useCallback(() => {
    if (browseMode !== "stream" || Date.now() < suppressScrollSpyUntilRef.current) return;
    const container = scrollContainerRef.current;
    if (!container || orderedFiles.length === 0) return;
    const scrollTop = container.scrollTop + 28;
    let matchedPath = orderedFiles[0]!.path;
    for (const file of orderedFiles) {
      const node = cardNodesRef.current.get(file.path);
      if (!node) continue;
      if (node.offsetTop <= scrollTop) {
        matchedPath = file.path;
      } else {
        break;
      }
    }
    setActiveFilePath((prev) => (prev === matchedPath ? prev : matchedPath));
  }, [browseMode, orderedFiles]);

  const handleToggleCollapse = useCallback((filePath: string) => {
    setCollapsedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) {
        next.delete(filePath);
      } else {
        next.add(filePath);
      }
      return next;
    });
  }, []);

  const handleToggleViewed = useCallback(
    (filePath: string, nextViewed: boolean) => {
      setViewedPaths((prev) => {
        const next = new Set(prev);
        if (nextViewed) next.add(filePath);
        else next.delete(filePath);
        return next;
      });
      if (browseMode === "stream") {
        setCollapsedPaths((prev) => {
          const next = new Set(prev);
          if (nextViewed) next.add(filePath);
          else next.delete(filePath);
          return next;
        });
      }
    },
    [browseMode],
  );

  const allCardsCollapsed =
    orderedFiles.length > 0 && orderedFiles.every((f) => collapsedPaths.has(f.path));

  const handleToggleAllCards = useCallback(() => {
    if (allCardsCollapsed) {
      setCollapsedPaths(new Set());
    } else {
      setCollapsedPaths(new Set(orderedFiles.map((f) => f.path)));
    }
  }, [allCardsCollapsed, orderedFiles]);

  const handleSwapBranches = useCallback(() => {
    if (!baseRef || !headRef) return;
    patchState({ baseRef: headRef, headRef: baseRef });
  }, [baseRef, headRef, patchState]);

  const handleRefresh = useCallback(() => {
    contentCacheRef.current.clear();
    setLocalRefreshSeq((n) => n + 1);
  }, []);

  const handleOpenBlame = useCallback(
    (file: GitBranchCompareFile) => {
      if (!compare) return;
      const useBase = file.status === "D";
      setBlameTarget({
        path: useBase ? (file.oldPath || file.path) : file.path,
        revision: useBase ? compare.effectiveBaseSha : compare.headSha,
        label: useBase ? `${baseRef} (基准)` : headRef,
      });
    },
    [baseRef, compare, headRef],
  );

  const handleOpenFileInEditor = useCallback(
    (filePath: string) => {
      onOpenRepositoryFile?.(filePath, { fileRootPath: repositoryPath });
    },
    [onOpenRepositoryFile, repositoryPath],
  );

  const handleOpenFileInMonacoDiff = useCallback(
    (filePath: string) => {
      if (!compare) return;
      onOpenRepositoryFile?.(filePath, {
        fileRootPath: repositoryPath,
        fromCommitCompare: {
          baseSha: compare.effectiveBaseSha,
          headSha: compare.headSha,
        },
      });
    },
    [compare, onOpenRepositoryFile, repositoryPath],
  );

  // Resizable left sidebar drag handler
  const handleStartResizeSidebar = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = sidebarWidth;
      const onMove = (moveEvent: MouseEvent) => {
        const delta = moveEvent.clientX - startX;
        const clamped = Math.max(MIN_SIDEBAR_WIDTH_PX, Math.min(MAX_SIDEBAR_WIDTH_PX, startWidth + delta));
        setSidebarWidth(clamped);
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [sidebarWidth],
  );

  const pageCount = Math.max(1, Math.ceil(filteredTotalFiles / DIFF_PAGE_SIZE));

  // Clamp page index when the filtered file set shrinks
  useEffect(() => {
    setPageIndex((prev) => Math.min(prev, pageCount - 1));
  }, [pageCount]);

  // Previous / Next file step helper (supports stepping across pages)
  const activeIndex = useMemo(
    () => (activeFilePath ? orderedFiles.findIndex((f) => f.path === activeFilePath) : -1),
    [activeFilePath, orderedFiles],
  );

  const globalActiveIndex =
    activeIndex >= 0 ? pageIndex * DIFF_PAGE_SIZE + activeIndex : pageIndex * DIFF_PAGE_SIZE;

  const handleStepFile = useCallback(
    (delta: -1 | 1) => {
      if (orderedFiles.length === 0) return;
      const baseIdx = activeIndex >= 0 ? activeIndex : 0;
      const nextIdx = baseIdx + delta;
      if (nextIdx >= 0 && nextIdx < orderedFiles.length) {
        const target = orderedFiles[nextIdx];
        if (target) handleSelectFile(target.path);
        return;
      }
      if (delta === 1 && pageIndex < pageCount - 1) {
        pendingSelectEdgeRef.current = "first";
        setPageIndex((prev) => Math.min(pageCount - 1, prev + 1));
        scrollContainerRef.current?.scrollTo({ top: 0 });
      } else if (delta === -1 && pageIndex > 0) {
        pendingSelectEdgeRef.current = "last";
        setPageIndex((prev) => Math.max(0, prev - 1));
        scrollContainerRef.current?.scrollTo({ top: 0 });
      }
    },
    [activeIndex, handleSelectFile, orderedFiles, pageCount, pageIndex],
  );

  const displayedFiles = useMemo(() => {
    if (browseMode === "single") {
      const target =
        orderedFiles.find((f) => f.path === activeFilePath) ?? orderedFiles[0] ?? null;
      return target ? [target] : [];
    }
    return orderedFiles;
  }, [activeFilePath, browseMode, orderedFiles]);

  const handleStepPage = useCallback(
    (delta: -1 | 1) => {
      pendingSelectEdgeRef.current = "first";
      setPageIndex((prev) => Math.max(0, Math.min(pageCount - 1, prev + delta)));
      scrollContainerRef.current?.scrollTo({ top: 0 });
    },
    [pageCount],
  );

  // 对比页快捷键：仅标签页激活、无修饰键、未处于输入/弹层时生效
  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (blameTarget || commitModalSha) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          target.closest(".ant-select, .ant-modal, .ant-popover, .ant-dropdown, .ant-picker"))
      ) {
        return;
      }
      switch (e.key) {
        case "ArrowUp":
        case "k":
          e.preventDefault();
          handleStepFile(-1);
          break;
        case "ArrowDown":
        case "j":
          e.preventDefault();
          handleStepFile(1);
          break;
        case "PageUp":
          if (browseMode !== "stream") return;
          e.preventDefault();
          handleStepPage(-1);
          break;
        case "PageDown":
          if (browseMode !== "stream") return;
          e.preventDefault();
          handleStepPage(1);
          break;
        case "r":
          e.preventDefault();
          handleRefresh();
          break;
        case "b":
          e.preventDefault();
          setSidebarOpen((open) => !open);
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isActive, blameTarget, commitModalSha, browseMode, handleStepFile, handleStepPage, handleRefresh]);

  const shortcutGuidePopover = (
    <div className="bc-shortcut-guide">
      <div className="bc-shortcut-guide__title">快捷键指引</div>
      {[
        { keys: "↑ / K", desc: "上一个文件" },
        { keys: "↓ / J", desc: "下一个文件" },
        { keys: "PageUp / PageDown", desc: "上一页 / 下一页差异文件（平铺连续）" },
        { keys: "R", desc: "刷新分支与差异" },
        { keys: "B", desc: "显示 / 隐藏文件列表" },
      ].map((row) => (
        <div className="bc-shortcut-guide__row" key={row.keys}>
          <kbd className="bc-shortcut-guide__kbd">{row.keys}</kbd>
          <span className="bc-shortcut-guide__desc">{row.desc}</span>
        </div>
      ))}
      <div className="bc-shortcut-guide__hint">仅在当前对比标签页激活、且未在输入框或弹层中时生效</div>
    </div>
  );

  const viewedCount = viewedPaths.size;

  const sameBranchSelected = Boolean(baseRef.trim() && headRef.trim() && baseRef.trim() === headRef.trim());
  const hasNonDefaultOption = mode !== "three-dot" || browseMode !== "stream" || !wrapLines;

  const displayOptionsPopover = (
    <div className="bc-options-popover">
      <div className="bc-options-popover__group">
        <div className="bc-options-popover__label">
          <span>对比范围</span>
          {compare && (compare.aheadCount > 0 || compare.behindCount > 0) ? (
            <span className="bc-options-popover__hint">
              领先 {compare.aheadCount} · 落后 {compare.behindCount}
            </span>
          ) : null}
        </div>
        <Segmented<BranchCompareDiffMode>
          block
          size="small"
          value={mode}
          onChange={(nextMode) => patchState({ mode: nextMode })}
          options={[
            { label: "PR 变更 (...)", value: "three-dot" },
            { label: "全量差异 (..)", value: "two-dot" },
          ]}
        />
        <div className="bc-options-popover__desc">
          {mode === "three-dot"
            ? "仅看对比分支自共同祖先以来的改动（推荐）"
            : "直接对比两个分支最新提交的全部差异"}
        </div>
      </div>

      <div className="bc-options-popover__group">
        <div className="bc-options-popover__label">浏览方式</div>
        <Segmented<"stream" | "single">
          block
          size="small"
          value={browseMode}
          onChange={setBrowseMode}
          options={[
            { label: "平铺连续", value: "stream" },
            { label: "单文件聚焦", value: "single" },
          ]}
        />
      </div>

      <div className="bc-options-popover__row">
        <span>代码自动换行</span>
        <Switch size="small" checked={wrapLines} onChange={setWrapLines} />
      </div>

      {browseMode === "stream" && orderedFiles.length > 0 ? (
        <div className="bc-options-popover__footer">
          <Button size="small" block onClick={handleToggleAllCards}>
            {allCardsCollapsed ? "展开全部文件差异" : "收起全部文件差异"}
          </Button>
        </div>
      ) : null}
    </div>
  );

  return (
    <div
      className="bc-surface"
      data-active={isActive ? "true" : "false"}
      aria-label="分支代码对比"
    >
      {/* Clean, focused Top Toolbar */}
      <div className="bc-toolbar">
        <div className="bc-toolbar__left">
          {!sidebarOpen ? (
            <Tooltip title="展开文件列表">
              <Button
                type="text"
                size="small"
                className="bc-icon-btn"
                aria-label="展开文件列表"
                icon={<MenuUnfoldOutlined />}
                onClick={() => setSidebarOpen(true)}
              />
            </Tooltip>
          ) : null}

          <div className="bc-branch-pair">
            <Select
              size="small"
              showSearch
              loading={branchesLoading}
              className="bc-branch-select"
              placeholder="选择基准分支"
              value={baseRef || undefined}
              optionFilterProp="label"
              popupMatchSelectWidth={false}
              options={branchSelectOptions}
              labelRender={(item) => (
                <span className="bc-branch-select-value" title={`基准分支：${String(item.value ?? "")}`}>
                  <span className="bc-branch-select-prefix">基准</span>
                  <span className="bc-branch-select-text">{item.label}</span>
                </span>
              )}
              optionRender={(opt) => (
                <div className="bc-branch-option">
                  <BranchesOutlined className="bc-branch-option__icon" />
                  <span className="bc-branch-option__name">{opt.data.label}</span>
                  {opt.data.isCurrent ? <span className="bc-branch-option__tag">当前</span> : null}
                </div>
              )}
              onChange={(val) => patchState({ baseRef: val })}
            />

            <Tooltip title="交换基准与对比分支">
              <Button
                type="text"
                size="small"
                className="bc-swap-btn"
                aria-label="交换分支方向"
                icon={<SwapOutlined />}
                disabled={!baseRef || !headRef}
                onClick={handleSwapBranches}
              />
            </Tooltip>

            <Select
              size="small"
              showSearch
              loading={branchesLoading}
              className="bc-branch-select"
              placeholder="选择对比分支"
              value={headRef || undefined}
              optionFilterProp="label"
              popupMatchSelectWidth={false}
              options={branchSelectOptions}
              labelRender={(item) => (
                <span className="bc-branch-select-value" title={`对比分支：${String(item.value ?? "")}`}>
                  <span className="bc-branch-select-prefix">对比</span>
                  <span className="bc-branch-select-text">{item.label}</span>
                </span>
              )}
              optionRender={(opt) => (
                <div className="bc-branch-option">
                  <BranchesOutlined className="bc-branch-option__icon" />
                  <span className="bc-branch-option__name">{opt.data.label}</span>
                  {opt.data.isCurrent ? <span className="bc-branch-option__tag">当前</span> : null}
                </div>
              )}
              onChange={(val) => patchState({ headRef: val })}
            />
          </div>

          <Tooltip title="刷新分支与差异">
            <Button
              type="text"
              size="small"
              className="bc-icon-btn"
              aria-label="刷新对比"
              icon={<ReloadOutlined spin={compareLoading || branchesLoading} />}
              onClick={handleRefresh}
            />
          </Tooltip>
        </div>

        <div className="bc-toolbar__right">
          {compare ? (
            <>
              <Tooltip
                title={
                  pageCount > 1
                    ? `当前页（${pageFiles.length} 个文件）新增 ${compare.pageAdditions} 行，删除 ${compare.pageDeletions} 行 · 共 ${totalFiles} 个变更文件`
                    : `共 ${totalFiles} 个文件，新增 ${compare.pageAdditions} 行，删除 ${compare.pageDeletions} 行`
                }
              >
                <span
                  className="bc-total-stats"
                  aria-label={`当前页新增 ${compare.pageAdditions} 行，删除 ${compare.pageDeletions} 行，共 ${totalFiles} 个文件`}
                >
                  <span className="bc-stat-add">+{compare.pageAdditions}</span>
                  <span className="bc-stat-del">-{compare.pageDeletions}</span>
                </span>
              </Tooltip>

              <Tooltip title={statusFilter === "unviewed" ? "点击显示全部文件" : "点击只看未查看文件"}>
                <button
                  type="button"
                  className={`bc-reviewed-pill${statusFilter === "unviewed" ? " bc-reviewed-pill--active" : ""}`}
                  onClick={() =>
                    setStatusFilter((prev) => (prev === "unviewed" ? "all" : "unviewed"))
                  }
                >
                  已查看 {viewedCount}/{totalFiles}
                </button>
              </Tooltip>
            </>
          ) : null}

          {browseMode === "single" && filteredTotalFiles > 1 ? (
            <span className="bc-step-nav">
              <Button
                type="text"
                size="small"
                className="bc-icon-btn"
                aria-label="上一个文件"
                icon={<LeftOutlined />}
                disabled={compareLoading || globalActiveIndex <= 0}
                onClick={() => handleStepFile(-1)}
              />
              <span className="bc-step-nav__index">
                {Math.min(globalActiveIndex + 1, filteredTotalFiles)}/{filteredTotalFiles}
              </span>
              <Button
                type="text"
                size="small"
                className="bc-icon-btn"
                aria-label="下一个文件"
                icon={<RightOutlined />}
                disabled={compareLoading || globalActiveIndex >= filteredTotalFiles - 1}
                onClick={() => handleStepFile(1)}
              />
            </span>
          ) : null}

          <Segmented<BranchCompareLayoutMode>
            size="small"
            className="bc-layout-segmented"
            value={layoutMode}
            onChange={setLayoutMode}
            options={[
              { label: "分栏", value: "split" },
              { label: "单栏", value: "unified" },
            ]}
          />

          <Popover
            trigger="click"
            placement="bottomRight"
            content={shortcutGuidePopover}
            overlayClassName="bc-options-popover-overlay"
          >
            <Tooltip title="快捷键指引">
              <Button
                type="text"
                size="small"
                className="bc-icon-btn bc-shortcut-btn"
                aria-label="快捷键指引"
                icon={<IconKeyboardShortcuts />}
              />
            </Tooltip>
          </Popover>

          <Popover
            trigger="click"
            placement="bottomRight"
            content={displayOptionsPopover}
            overlayClassName="bc-options-popover-overlay"
          >
            <Tooltip title="显示与对比选项">
              <Button
                type="text"
                size="small"
                className={`bc-icon-btn bc-options-btn${hasNonDefaultOption ? " bc-options-btn--modified" : ""}`}
                aria-label="显示与对比选项"
                icon={<SlidersOutlined />}
              />
            </Tooltip>
          </Popover>
        </div>
      </div>

      {/* Main Split Workspace: Left File Tree + Right Diff Stream */}
      <div className="bc-workspace">
        {sidebarOpen ? (
          <>
            <aside className="bc-sidebar" style={{ width: sidebarWidth }}>
              <BranchCompareFileTree
                files={pageFiles}
                totalFiles={totalFiles}
                filteredTotalFiles={filteredTotalFiles}
                statusCounts={statusCounts}
                pageIndex={pageIndex}
                pageCount={pageCount}
                loading={compareLoading}
                viewedPaths={viewedPaths}
                activeFilePath={activeFilePath}
                searchQuery={searchQuery}
                statusFilter={statusFilter}
                onSearchChange={setSearchQuery}
                onStatusFilterChange={setStatusFilter}
                onSelectFile={handleSelectFile}
                onStepPage={handleStepPage}
                onCollapseSidebar={() => setSidebarOpen(false)}
              />
            </aside>
            <div
              className="bc-splitter bc-splitter--resizable"
              onMouseDown={handleStartResizeSidebar}
            />
          </>
        ) : null}

        <main
          ref={scrollContainerRef}
          className="bc-diff-stream"
          onScroll={handleStreamScroll}
        >
          {compareLoading && !compare ? (
            <div className="bc-center-state">
              <Spin size="default" />
              <span>正在对比 {baseRef} 与 {headRef} 的代码变更…</span>
            </div>
          ) : error ? (
            <div className="bc-center-state">
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`对比失败：${error}`} />
              <Button size="small" onClick={handleRefresh}>
                重试
              </Button>
            </div>
          ) : sameBranchSelected ? (
            <div className="bc-center-state">
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="基准分支与对比分支相同，请在上方选择两个不同的分支"
              />
            </div>
          ) : !compare ? (
            <div className="bc-center-state">
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="请在上方选择两个分支开始代码对比"
              />
            </div>
          ) : totalFiles === 0 ? (
            <div className="bc-center-state">
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={`${baseRef} 与 ${headRef} 之间没有代码差异`}
              />
              {mode === "three-dot" && compare.behindCount > 0 ? (
                <Button
                  size="small"
                  type="link"
                  onClick={() => patchState({ mode: "two-dot" })}
                >
                  基准分支领先 {compare.behindCount} 个提交，切换「全量差异」查看双向变更
                </Button>
              ) : null}
            </div>
          ) : displayedFiles.length === 0 ? (
            <div className="bc-center-state">
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前筛选条件下没有变更文件" />
              <Button
                size="small"
                onClick={() => {
                  setSearchQuery("");
                  setDebouncedSearchQuery("");
                  setStatusFilter("all");
                }}
              >
                重置筛选
              </Button>
            </div>
          ) : (
            <div className="bc-diff-cards-list">
              {compareLoading ? (
                <div className="bc-stream-refreshing">
                  <Spin size="small" />
                  <span>正在加载第 {pageIndex + 1} 页差异…</span>
                </div>
              ) : null}
              {displayedFiles.map((file, idx) => (
                <BranchCompareDiffCard
                  key={`${compare.effectiveBaseSha}:${compare.headSha}:${file.path}`}
                  repositoryPath={repositoryPath}
                  file={file}
                  effectiveBaseSha={compare.effectiveBaseSha}
                  headSha={compare.headSha}
                  layoutMode={layoutMode}
                  wrapLines={wrapLines}
                  collapsed={browseMode === "stream" && collapsedPaths.has(file.path)}
                  viewed={viewedPaths.has(file.path)}
                  active={activeFilePath === file.path}
                  eagerLoad={browseMode === "single" || idx < 4 || activeFilePath === file.path}
                  scrollContainerRef={scrollContainerRef}
                  contentCacheRef={contentCacheRef}
                  cardRefCallback={cardRefCallback}
                  onToggleCollapse={handleToggleCollapse}
                  onToggleViewed={handleToggleViewed}
                  onOpenBlame={handleOpenBlame}
                  onOpenFileInEditor={onOpenRepositoryFile ? handleOpenFileInEditor : undefined}
                  onOpenFileInMonacoDiff={onOpenRepositoryFile ? handleOpenFileInMonacoDiff : undefined}
                />
              ))}
              {browseMode === "stream" && pageCount > 1 ? (
                <div className="bc-load-more">
                  <Button
                    size="small"
                    disabled={compareLoading || pageIndex <= 0}
                    onClick={() => handleStepPage(-1)}
                  >
                    上一页
                  </Button>
                  <span className="bc-load-more__hint">
                    第 {pageIndex + 1}/{pageCount} 页 · 本页 {displayedFiles.length} 个 / 共{" "}
                    {filteredTotalFiles} 个文件差异
                  </span>
                  <Button
                    size="small"
                    disabled={compareLoading || pageIndex >= pageCount - 1}
                    onClick={() => handleStepPage(1)}
                  >
                    下一页
                  </Button>
                </div>
              ) : null}
            </div>
          )}
        </main>
      </div>

      {/* File Blame Modal */}
      {blameTarget ? (
        <Suspense fallback={null}>
          <LazyGraphBlameModal
            open
            repositoryPath={repositoryPath}
            revision={blameTarget.revision}
            filePath={blameTarget.path}
            revisionLabel={blameTarget.label}
            onClose={() => setBlameTarget(null)}
            onSelectCommit={(sha) => {
              setBlameTarget(null);
              setCommitModalSha(sha);
            }}
          />
        </Suspense>
      ) : null}

      {/* Commit Detail Modal triggered from Blame */}
      {commitModalSha ? (
        <Suspense fallback={null}>
          <LazyGitBlameCommitModal
            repositoryPath={repositoryPath}
            sha={commitModalSha}
            onClose={() => setCommitModalSha(null)}
            onOpenFile={
              onOpenRepositoryFile
                ? (path, options) => {
                    setCommitModalSha(null);
                    onOpenRepositoryFile(path, { ...options, fileRootPath: repositoryPath });
                  }
                : undefined
            }
          />
        </Suspense>
      ) : null}
    </div>
  );
}
