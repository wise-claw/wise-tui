import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { registerVisibleGitPanel } from "../../stores/visibleGitPanelsStore";
import { WISE_GIT_PANEL_FOCUS_REQUESTED } from "../../constants/gitPanelEvents";
import {
  WISE_EXPLORER_COLLAPSE_TOGGLE_REQUESTED,
  WISE_EXPLORER_FOCUS_REQUESTED,
  type ExplorerFocusRequestedDetail,
} from "../../constants/explorerUiEvents";
import { memo, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Spin } from "antd";
import { ExpandIcon } from "./SidebarIcons";
import { HoverHint } from "../shared/HoverHint";

import type { GitPanelOpenFileOptions } from "../GitPanel/types";
import type { GitPanelRepositoryEntry } from "../../utils/workspaceRepositoryTreeSelect";
import { useRepoPanelSplitHeightPx } from "../../hooks/useRepoPanelSplitHeightPx";
import { ActiveRepositoryFilesPanel } from "./ActiveRepositoryFilesPanel";
import { LeftSidebarBottomTabPanes } from "./LeftSidebarBottomTabPanes";
import { LeftSidebarBottomTabSwitcher } from "./LeftSidebarBottomTabSwitcher";
import type { LeftBottomTab } from "./sidebarStorage";
import {
  readLeftFilesExplorerCollapsedFromStorage,
  writeLeftFilesExplorerCollapsedToStorage,
} from "./sidebarStorage";
import { leftSidebarRepoPanelBottomSlotPropsEqual } from "./leftSidebarRepoPanelBottomSlotPropsEqual";

const GitPanelLazy = lazyWithRetry(() => import("../GitPanel").then((module) => ({ default: module.GitPanel })));

export type LeftSidebarRepoPanelBottomSlotProps = {
  showLeftRepoPanel: boolean;
  sidebarVisible?: boolean;
  showLeftSidebarWorkspaceList: boolean;
  repoPanelRenderState: {
    showGitOnLeft: boolean;
    showFilesOnLeft: boolean;
    leftTabMode: boolean;
  };
  workspaceListEffectivelyCollapsed: boolean;
  leftBottomTab: LeftBottomTab;
  onLeftBottomTabChange: (tab: LeftBottomTab) => void;
  bottomTabPanelsReady: boolean;
  effectiveRepoPanelPath: string;
  repoPanelRepositoryName: string;
  gitPanelRepositoryEntries: GitPanelRepositoryEntry[];
  multiRepoWorkspaceId?: string | null;
  multiRepoWorkspaceName?: string | null;
  onManageMultiRepoRepositories?: () => void;
  handleOpenExplorerFile: (relativePath: string, options?: GitPanelOpenFileOptions) => void;
  repositoryFileTreeSearch: string;
  onRepositoryFileTreeSearchChange: (value: string) => void;
  onFilesPanelExpandedChange?: (expanded: boolean) => void;
};

function toEqualProps(
  props: LeftSidebarRepoPanelBottomSlotProps,
): Parameters<typeof leftSidebarRepoPanelBottomSlotPropsEqual>[0] {
  return {
    effectiveRepoPanelPath: props.effectiveRepoPanelPath,
    repoPanelRepositoryName: props.repoPanelRepositoryName,
    repositoryFileTreeSearch: props.repositoryFileTreeSearch,
    workspaceListEffectivelyCollapsed: props.workspaceListEffectivelyCollapsed,
    leftBottomTab: props.leftBottomTab,
    bottomTabPanelsReady: props.bottomTabPanelsReady,
    showGitOnLeft: props.repoPanelRenderState.showGitOnLeft,
    showFilesOnLeft: props.repoPanelRenderState.showFilesOnLeft,
    gitPanelRepositoryEntries: props.gitPanelRepositoryEntries,
    multiRepoWorkspaceId: props.multiRepoWorkspaceId,
    multiRepoWorkspaceName: props.multiRepoWorkspaceName,
  };
}

function LeftSidebarRepoPanelBottomSlotInner({
  sidebarVisible = true,
  showLeftRepoPanel,
  repoPanelRenderState,
  leftBottomTab,
  onLeftBottomTabChange,
  bottomTabPanelsReady,
  effectiveRepoPanelPath,
  repoPanelRepositoryName,
  gitPanelRepositoryEntries,
  multiRepoWorkspaceId,
  multiRepoWorkspaceName,
  onManageMultiRepoRepositories,
  handleOpenExplorerFile,
  repositoryFileTreeSearch,
  onRepositoryFileTreeSearchChange,
  onFilesPanelExpandedChange,
}: LeftSidebarRepoPanelBottomSlotProps) {
  const [collapsedPanels, setCollapsedPanels] = useState(() => ({
    git: true,
    files: readLeftFilesExplorerCollapsedFromStorage(),
  }));
  // 文件树收起状态持久化：默认不显示，下次启动保持上次的收起 / 展开。
  useEffect(() => {
    writeLeftFilesExplorerCollapsedToStorage(collapsedPanels.files);
  }, [collapsedPanels.files]);
  useEffect(() => {
    const expand = () => setCollapsedPanels(previous => ({ ...previous, git: false }));
    window.addEventListener(WISE_GIT_PANEL_FOCUS_REQUESTED, expand);
    return () => window.removeEventListener(WISE_GIT_PANEL_FOCUS_REQUESTED, expand);
  }, []);
  useEffect(() => {
    const expandFiles = (event: Event) => {
      const target = (event as CustomEvent<ExplorerFocusRequestedDetail>).detail?.target;
      if (target !== "left-sidebar" && target !== "right-rail") return;
      setCollapsedPanels((previous) => (previous.files ? { ...previous, files: false } : previous));
    };
    window.addEventListener(WISE_EXPLORER_FOCUS_REQUESTED, expandFiles);
    return () => window.removeEventListener(WISE_EXPLORER_FOCUS_REQUESTED, expandFiles);
  }, []);

  const allVisiblePanelsCollapsed =
    (!repoPanelRenderState.showGitOnLeft || collapsedPanels.git) &&
    (!repoPanelRenderState.showFilesOnLeft || collapsedPanels.files);

  const filesPanelExpanded =
    showLeftRepoPanel &&
    (repoPanelRenderState.leftTabMode
      ? !allVisiblePanelsCollapsed
      : repoPanelRenderState.showFilesOnLeft && !collapsedPanels.files);

  useEffect(() => {
    onFilesPanelExpandedChange?.(filesPanelExpanded);
  }, [filesPanelExpanded, onFilesPanelExpandedChange]);

  // ⌘E / Ctrl+E：默认不显示；收起态按下直接展开内容（Tab 模式切到「文件」Tab），
  // 展开态按下彻底收起不显示。
  useEffect(() => {
    const toggle = () => {
      if (repoPanelRenderState.leftTabMode) {
        if (allVisiblePanelsCollapsed) {
          setCollapsedPanels((previous) => ({ ...previous, files: false }));
          if (leftBottomTab !== "files") {
            onLeftBottomTabChange("files");
          }
        } else {
          setCollapsedPanels({ git: true, files: true });
        }
        return;
      }
      setCollapsedPanels((previous) => ({ ...previous, files: !previous.files }));
    };
    window.addEventListener(WISE_EXPLORER_COLLAPSE_TOGGLE_REQUESTED, toggle);
    return () => window.removeEventListener(WISE_EXPLORER_COLLAPSE_TOGGLE_REQUESTED, toggle);
  }, [allVisiblePanelsCollapsed, repoPanelRenderState.leftTabMode, leftBottomTab, onLeftBottomTabChange]);

  const handleSwitcherTabChange = useCallback(
    (nextTab: LeftBottomTab) => {
      setCollapsedPanels((previous) =>
        previous[nextTab] ? { ...previous, [nextTab]: false } : previous,
      );
      onLeftBottomTabChange(nextTab);
    },
    [onLeftBottomTabChange],
  );

  useEffect(() => {
    if (!sidebarVisible || !showLeftRepoPanel || !bottomTabPanelsReady ||
        !repoPanelRenderState.showGitOnLeft || collapsedPanels.git) return;
    return registerVisibleGitPanel([
      effectiveRepoPanelPath,
      ...gitPanelRepositoryEntries.map(entry => entry.path),
    ]);
  }, [sidebarVisible, showLeftRepoPanel, bottomTabPanelsReady, repoPanelRenderState.showGitOnLeft,
    collapsedPanels.git, effectiveRepoPanelPath, gitPanelRepositoryEntries]);

  const collapseToggle = (panel: LeftBottomTab) => {
    const collapsed = collapsedPanels[panel];
    const label = panel === "git" ? "Git" : "文件树";
    const hint = `${collapsed ? "展开" : "收起"}${label}${panel === "files" ? "（⌘E / Ctrl+E）" : ""}`;
    return (
      <HoverHint title={hint}>
      <button
        type="button"
        className="app-repository-header-btn app-repo-panel-collapse-btn"
        aria-label={`${collapsed ? "展开" : "收起"}${label}`}
        aria-expanded={!collapsed}
        title={hint}
        onClick={(event) => {
          event.stopPropagation();
          setCollapsedPanels((previous) => ({ ...previous, [panel]: !previous[panel] }));
        }}
      >
        <ExpandIcon expanded={!collapsed} />
      </button>
      </HoverHint>
    );
  };

  // 同栏上下分栏时 Git 面板的高度（持久化到 default config store）。
  const { heightPx, setHeightPx, save: saveSplitHeight, loading: splitHeightLoading } =
    useRepoPanelSplitHeightPx();

  const onSplitHeightChange = useCallback(
    (next: number) => {
      setHeightPx(next);
    },
    [setHeightPx],
  );

  const onSplitHeightCommit = useCallback(
    (committed: number) => {
      void saveSplitHeight(committed);
    },
    [saveSplitHeight],
  );

  // split 模式下文件树自动撑满，Git 面板走 inline height。
  // 拖动期间频繁 setHeightPx → heightPx 高频变化 → 这里只构造新对象给 memo 子组件。
  // 但 LeftSidebarBottomTabPanes 对 style 不做深度 equal — 因此只在 isSplit 时构造对象，频繁更新只会让 memo 失效 → 高频本身不可避免。
  const gitPaneStyle = useMemo(
    () =>
      repoPanelRenderState.showGitOnLeft &&
      repoPanelRenderState.showFilesOnLeft &&
      bottomTabPanelsReady
        ? {
            height: heightPx,
            minHeight: 0,
            flex: "0 0 auto",
          }
        : undefined,
    [
      bottomTabPanelsReady,
      heightPx,
      repoPanelRenderState.showFilesOnLeft,
      repoPanelRenderState.showGitOnLeft,
    ],
  );

  const filesPaneStyle = useMemo(
    () =>
      repoPanelRenderState.showGitOnLeft &&
      repoPanelRenderState.showFilesOnLeft &&
      bottomTabPanelsReady
        ? { minHeight: 0, flex: "1 1 0" }
        : undefined,
    [
      bottomTabPanelsReady,
      repoPanelRenderState.showFilesOnLeft,
      repoPanelRenderState.showGitOnLeft,
    ],
  );

  const leftTabSwitcherPrefix: ReactNode = repoPanelRenderState.leftTabMode ? (
    <LeftSidebarBottomTabSwitcher
      activeTab={leftBottomTab}
      onChange={handleSwitcherTabChange}
      repositoryPath={effectiveRepoPanelPath}
    />
  ) : null;

  const leftSidebarGitBottomPane = (
    <div
      className={`app-repo-panel-collapsible${collapsedPanels.git ? " app-repo-panel-collapsible--collapsed" : ""}`}
      onClick={(event) => {
        const target = event.target;
        if (!(target instanceof Element) || target.closest("button, a, input, [role='tab'], [role='menuitem']")) return;
        if (target.closest(".git-panel-header, .git-files-explorer-bar")) {
          setCollapsedPanels((previous) => ({ ...previous, git: !previous.git }));
        }
      }}
    >
      {collapseToggle("git")}
      <Suspense
        fallback={
          <div className="app-file-editor-loading">
            <Spin size="small" />
          </div>
        }
      >
        <GitPanelLazy
          headerPrefix={leftTabSwitcherPrefix ?? <span className="app-repo-panel-view-title">源代码管理</span>}
          repositoryPath={effectiveRepoPanelPath}
          repositoryName={repoPanelRepositoryName}
          repositoryEntries={gitPanelRepositoryEntries}
          forceMultiMode={Boolean(multiRepoWorkspaceId)}
          multiRepoTitle={multiRepoWorkspaceName ?? undefined}
          onManageMultiRepoRepositories={onManageMultiRepoRepositories}
          onOpenFile={handleOpenExplorerFile}
          lazyMount
        />
      </Suspense>
    </div>
  );

  const leftSidebarFilesBottomPane = (
    <div
      className={`app-repo-panel-collapsible${collapsedPanels.files ? " app-repo-panel-collapsible--collapsed" : ""}`}
      onClick={(event) => {
        const target = event.target;
        if (!(target instanceof Element) || target.closest("button, a, input, [role='tab'], [role='menuitem']")) return;
        if (target.closest(".git-panel-header, .git-files-explorer-bar")) {
          setCollapsedPanels((previous) => ({ ...previous, files: !previous.files }));
        }
      }}
    >
      {collapseToggle("files")}
      <ActiveRepositoryFilesPanel
        headerPrefix={leftTabSwitcherPrefix ?? <span className="app-repo-panel-view-title">文件</span>}
        activeRepositoryPath={effectiveRepoPanelPath}
        activeRepositoryName={repoPanelRepositoryName}
        repositoryEntries={gitPanelRepositoryEntries}
        search={repositoryFileTreeSearch}
        onSearchChange={onRepositoryFileTreeSearchChange}
        onEnsureExpanded={() => {
          setCollapsedPanels((previous) => (previous.files ? { ...previous, files: false } : previous));
        }}
        onOpenFile={handleOpenExplorerFile}
      />
    </div>
  );

  if (!showLeftRepoPanel) {
    return null;
  }

  return (
    <div className={`app-left-sidebar-bottom-tabs${allVisiblePanelsCollapsed ? " app-left-sidebar-bottom-tabs--collapsed" : ""}`}>
      <LeftSidebarBottomTabPanes
        showGit={repoPanelRenderState.showGitOnLeft}
        showFiles={repoPanelRenderState.showFilesOnLeft}
        panelsReady={bottomTabPanelsReady && !splitHeightLoading}
        gitPane={leftSidebarGitBottomPane}
        filesPane={leftSidebarFilesBottomPane}
        splitGitHeightPx={heightPx}
        gitPaneStyle={gitPaneStyle}
        filesPaneStyle={filesPaneStyle}
        onSplitHeightChange={onSplitHeightChange}
        onSplitHeightCommit={onSplitHeightCommit}
      />
    </div>
  );
}

export const LeftSidebarRepoPanelBottomSlot = memo(
  LeftSidebarRepoPanelBottomSlotInner,
  (prev, next) =>
    leftSidebarRepoPanelBottomSlotPropsEqual(toEqualProps(prev), toEqualProps(next)) &&
    prev.sidebarVisible === next.sidebarVisible &&
    prev.showLeftRepoPanel === next.showLeftRepoPanel &&
    prev.showLeftSidebarWorkspaceList === next.showLeftSidebarWorkspaceList &&
    prev.repoPanelRenderState.leftTabMode === next.repoPanelRenderState.leftTabMode &&
    prev.onFilesPanelExpandedChange === next.onFilesPanelExpandedChange,
);
