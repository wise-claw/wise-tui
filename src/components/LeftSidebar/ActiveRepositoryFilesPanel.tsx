import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RepositoryFilesExplorer } from "../GitPanel/RepositoryFilesExplorer";
import type { GitPanelOpenFileOptions } from "../GitPanel/types";
import type { GitPanelRepositoryEntry } from "../../utils/workspaceRepositoryTreeSelect";
import type { ExplorerRevealTarget } from "../../utils/explorerRevealTarget";
import {
  requestRepositoryCardAction,
} from "../../constants/repositoryCardEvents";
import {
  preloadFileEditorSurface,
  preloadRepositoryTypeScriptProfile,
} from "../../utils/preloadFileEditorSurface";
import "./ActiveRepositoryFilesPanel.css";

const EXPLORER_REVEAL_TARGET_BY_VARIANT: Record<
  NonNullable<ActiveRepositoryFilesPanelProps["variant"]>,
  ExplorerRevealTarget
> = {
  "left-sidebar": "left-sidebar",
  "right-rail": "right-rail",
  "workspace-rail": "workspace-rail",
};

interface ActiveRepositoryFilesPanelProps {
  activeRepositoryPath: string;
  activeRepositoryName?: string;
  /** 多仓模式成员列表；≥2 个仓库时在文件树上方展示严格限定的成员仓切换条。 */
  repositoryEntries?: GitPanelRepositoryEntry[];
  search: string;
  onSearchChange: (value: string) => void;
  onOpenFile?: (path: string, options?: GitPanelOpenFileOptions) => void;
  headerPrefix?: ReactNode;
  /** 面板折叠态时，触发搜索等交互前展开面板。 */
  onEnsureExpanded?: () => void;
  /** 右栏 Inspector 内嵌时使用独立布局 class。 */
  variant?: "left-sidebar" | "right-rail" | "workspace-rail";
}

export const ActiveRepositoryFilesPanel = memo(function ActiveRepositoryFilesPanel({
  activeRepositoryPath,
  activeRepositoryName,
  repositoryEntries = [],
  search,
  onSearchChange,
  onOpenFile,
  headerPrefix,
  onEnsureExpanded,
  variant = "left-sidebar",
}: ActiveRepositoryFilesPanelProps) {
  const isMultiRepo = repositoryEntries.length >= 2;
  const [selectedMultiRepoPath, setSelectedMultiRepoPath] = useState<string>("");

  const activeEntry = useMemo(() => {
    if (!isMultiRepo) return null;
    const trimmedSelected = selectedMultiRepoPath.trim();
    if (trimmedSelected) {
      const matched = repositoryEntries.find((entry) => entry.path.trim() === trimmedSelected);
      if (matched) return matched;
    }
    const trimmedProp = activeRepositoryPath.trim();
    if (trimmedProp) {
      const matchedProp = repositoryEntries.find((entry) => entry.path.trim() === trimmedProp);
      if (matchedProp) return matchedProp;
    }
    return repositoryEntries[0] ?? null;
  }, [activeRepositoryPath, isMultiRepo, repositoryEntries, selectedMultiRepoPath]);

  useEffect(() => {
    if (!isMultiRepo) {
      if (selectedMultiRepoPath) setSelectedMultiRepoPath("");
      return;
    }
    if (activeEntry && activeEntry.path !== selectedMultiRepoPath) {
      setSelectedMultiRepoPath(activeEntry.path);
    }
  }, [activeEntry, isMultiRepo, selectedMultiRepoPath]);

  useEffect(() => {
    if (!isMultiRepo) return;
    const onFocusRepo = (event: Event) => {
      const path = (event as CustomEvent<{ repositoryPath?: string }>).detail?.repositoryPath?.trim();
      if (!path) return;
      const matched = repositoryEntries.find((entry) => entry.path.trim() === path);
      if (matched) setSelectedMultiRepoPath(matched.path);
    };
    window.addEventListener("wise:multi-repo-focus-repository", onFocusRepo);
    return () => window.removeEventListener("wise:multi-repo-focus-repository", onFocusRepo);
  }, [isMultiRepo, repositoryEntries]);

  const effectivePath = activeEntry?.path.trim() || activeRepositoryPath;
  const effectiveName = activeEntry?.name.trim() || activeRepositoryName;
  const effectiveEntry = useMemo(() => {
    if (activeEntry) return activeEntry;
    const trimmedPath = effectivePath.trim();
    if (!trimmedPath) return null;
    return repositoryEntries.find((entry) => entry.path.trim() === trimmedPath) ?? null;
  }, [activeEntry, effectivePath, repositoryEntries]);

  const handleConfigureRepositoryOpenApp = useCallback(
    (openAppId: string | null) => {
      if (!effectiveEntry) return;
      requestRepositoryCardAction({
        entry: effectiveEntry,
        action: "configure-editor",
        openAppId,
      });
    },
    [effectiveEntry],
  );

  const handleOpenScopedFile = useCallback(
    (path: string, options?: GitPanelOpenFileOptions) => {
      onOpenFile?.(path, {
        ...options,
        fileRootPath: options?.fileRootPath?.trim() || effectivePath,
      });
    },
    [effectivePath, onOpenFile],
  );

  // 多 panel 并存时（split 模式可达 3 个 explorer 实例），用 IntersectionObserver
  // 检测本面板是否可见；隐藏态（父容器 hidden 属性 → display:none）时通知子树降级，
  // 跳过 git status 的 reactive 订阅与 hover，避免 N 倍渲染放大。默认可见（乐观），
  // 观察到不可见才降级，避免首次挂载延迟。
  const rootRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          setVisible(entry.isIntersecting);
        }
      },
      { threshold: 0 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 文件树可见时预热 Monaco + Panel chunk + 仓库 TS 配置，缩短首开冷启动。
  useEffect(() => {
    if (!visible) return;
    preloadFileEditorSurface();
    preloadRepositoryTypeScriptProfile(effectivePath);
  }, [visible, effectivePath]);

  const rootClassName =
    variant === "right-rail"
      ? "app-right-panel-files-explorer"
      : "app-left-sidebar-files-explorer";

  return (
    <div
      ref={rootRef}
      className={rootClassName}
      onMouseEnter={() => {
        preloadFileEditorSurface();
        preloadRepositoryTypeScriptProfile(effectivePath);
      }}
    >
      {isMultiRepo ? (
        <div
          className="app-multi-repo-files-switcher"
          role="tablist"
          aria-label="切换多仓成员文件树"
        >
          {repositoryEntries.map((entry) => {
            const active = entry.path === effectivePath;
            return (
              <button
                key={entry.path}
                type="button"
                role="tab"
                aria-selected={active}
                title={entry.path}
                className={`app-multi-repo-files-switcher__pill${active ? " app-multi-repo-files-switcher__pill--active" : ""}`}
                onClick={(event) => {
                  event.stopPropagation();
                  setSelectedMultiRepoPath(entry.path);
                }}
              >
                {entry.name}
              </button>
            );
          })}
        </div>
      ) : null}
      <div
        className={
          variant === "right-rail"
            ? "app-right-panel-files-explorer-body"
            : "app-left-sidebar-files-explorer-body"
        }
      >
        <RepositoryFilesExplorer
          active={visible}
          headerPrefix={headerPrefix}
          repositoryPath={effectivePath}
          repositoryLabel={
            effectiveName?.trim() ||
            effectivePath.split(/[/\\]/).filter(Boolean).pop() ||
            "资源管理器"
          }
          search={search}
          showSearchField
          onSearchChange={onSearchChange}
          onEnsureExpanded={onEnsureExpanded}
          onOpenFile={handleOpenScopedFile}
          onClearExplorerSearch={() => onSearchChange("")}
          hideContextHeader={false}
          explorerRevealTarget={EXPLORER_REVEAL_TARGET_BY_VARIANT[variant]}
          repositoryOpenAppId={effectiveEntry?.openAppId ?? null}
          onConfigureRepositoryOpenApp={
            effectiveEntry ? handleConfigureRepositoryOpenApp : undefined
          }
        />
      </div>
    </div>
  );
});
