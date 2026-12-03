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
import { gitCompareBranches, gitListBranches } from "../../services/git";
import type {
  GitBranchCompareFile,
  GitBranchEntry,
  GitCompareBranchesResponse,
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
  const [compare, setCompare] = useState<GitCompareBranchesResponse | null>(null);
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
  const [statusFilter, setStatusFilter] = useState<BranchCompareStatusFilter>("all");
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [viewedPaths, setViewedPaths] = useState<Set<string>>(() => new Set());
  const [collapsedPaths, setCollapsedPaths] = useState<Set<string>>(() => new Set());

  // Blame / Commit detail modals
  const [blameTarget, setBlameTarget] = useState<{ path: string; revision: string; label: string } | null>(null);
  const [commitModalSha, setCommitModalSha] = useState<string | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const cardNodesRef = useRef<Map<string, HTMLElement>>(new Map());
  const contentCacheRef = useRef<Map<string, BranchCompareFileContentCacheEntry>>(new Map());
  const suppressScrollSpyUntilRef = useRef(0);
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

  // Run branch comparison whenever refs / mode / refresh change
  useEffect(() => {
    if (!repositoryPath || !baseRef.trim() || !headRef.trim()) {
      setCompare(null);
      return;
    }
    let cancelled = false;
    setCompareLoading(true);
    setError(null);
    void gitCompareBranches(repositoryPath, baseRef.trim(), headRef.trim(), mode)
      .then((res) => {
        if (cancelled) return;
        setCompare(res);
        setViewedPaths(new Set());
        setCollapsedPaths(new Set());
        setStatusFilter("all");
        setActiveFilePath(res.files[0]?.path ?? null);
      })
      .catch((err) => {
        if (!cancelled) {
          setCompare(null);
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setCompareLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repositoryPath, baseRef, headRef, mode, localRefreshSeq, refreshNonce]);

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

  // Filter files by keyword and status/viewed filter
  const allFiles = compare?.files ?? [];
  const filteredFiles = useMemo(() => {
    const kw = searchQuery.trim().toLowerCase();
    return allFiles.filter((file) => {
      if (statusFilter === "unviewed" && viewedPaths.has(file.path)) return false;
      if (statusFilter === "A" && file.status !== "A") return false;
      if (statusFilter === "D" && file.status !== "D") return false;
      if (statusFilter === "M" && (file.status === "A" || file.status === "D")) return false;
      if (kw) {
        const hay = `${file.path} ${file.oldPath ?? ""}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }, [allFiles, searchQuery, statusFilter, viewedPaths]);

  // Align diff card order with compact directory tree order
  const orderedFiles = useMemo(() => {
    const tree = buildCompactCompareFileTree(filteredFiles, viewedPaths);
    return flattenCompareTreeFileOrder(tree);
  }, [filteredFiles, viewedPaths]);

  // Keep activeFilePath valid when filters change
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

  // Previous / Next file step helper
  const activeIndex = useMemo(
    () => (activeFilePath ? orderedFiles.findIndex((f) => f.path === activeFilePath) : -1),
    [activeFilePath, orderedFiles],
  );

  const handleStepFile = useCallback(
    (delta: -1 | 1) => {
      if (orderedFiles.length === 0) return;
      const baseIdx = activeIndex >= 0 ? activeIndex : 0;
      const nextIdx = Math.max(0, Math.min(orderedFiles.length - 1, baseIdx + delta));
      const target = orderedFiles[nextIdx];
      if (target) handleSelectFile(target.path);
    },
    [activeIndex, handleSelectFile, orderedFiles],
  );

  const displayedFiles = useMemo(() => {
    if (browseMode === "single") {
      const target =
        orderedFiles.find((f) => f.path === activeFilePath) ?? orderedFiles[0] ?? null;
      return target ? [target] : [];
    }
    return orderedFiles;
  }, [activeFilePath, browseMode, orderedFiles]);

  const viewedCount = useMemo(() => {
    let count = 0;
    for (const f of allFiles) {
      if (viewedPaths.has(f.path)) count += 1;
    }
    return count;
  }, [allFiles, viewedPaths]);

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
              <span
                className="bc-total-stats"
                aria-label={`共 ${allFiles.length} 个文件，新增 ${compare.totalAdditions} 行，删除 ${compare.totalDeletions} 行`}
              >
                <span className="bc-stat-add">+{compare.totalAdditions}</span>
                <span className="bc-stat-del">-{compare.totalDeletions}</span>
              </span>

              <Tooltip title={statusFilter === "unviewed" ? "点击显示全部文件" : "点击只看未查看文件"}>
                <button
                  type="button"
                  className={`bc-reviewed-pill${statusFilter === "unviewed" ? " bc-reviewed-pill--active" : ""}`}
                  onClick={() =>
                    setStatusFilter((prev) => (prev === "unviewed" ? "all" : "unviewed"))
                  }
                >
                  已查看 {viewedCount}/{allFiles.length}
                </button>
              </Tooltip>
            </>
          ) : null}

          {browseMode === "single" && orderedFiles.length > 1 ? (
            <span className="bc-step-nav">
              <Button
                type="text"
                size="small"
                className="bc-icon-btn"
                aria-label="上一个文件"
                icon={<LeftOutlined />}
                disabled={activeIndex <= 0}
                onClick={() => handleStepFile(-1)}
              />
              <span className="bc-step-nav__index">
                {activeIndex >= 0 ? activeIndex + 1 : 1}/{orderedFiles.length}
              </span>
              <Button
                type="text"
                size="small"
                className="bc-icon-btn"
                aria-label="下一个文件"
                icon={<RightOutlined />}
                disabled={activeIndex < 0 || activeIndex >= orderedFiles.length - 1}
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
                files={allFiles}
                filteredFiles={filteredFiles}
                viewedPaths={viewedPaths}
                activeFilePath={activeFilePath}
                searchQuery={searchQuery}
                statusFilter={statusFilter}
                onSearchChange={setSearchQuery}
                onStatusFilterChange={setStatusFilter}
                onSelectFile={handleSelectFile}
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
          ) : allFiles.length === 0 ? (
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
                  <span>正在更新对比…</span>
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
