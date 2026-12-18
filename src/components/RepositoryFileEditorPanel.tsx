import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  AimOutlined,
  ArrowDownOutlined,
  ArrowUpOutlined,
  BranchesOutlined,
  CloseCircleOutlined,
  CloseOutlined,
  CompressOutlined,
  EditOutlined,
  ExpandOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  FileExcelOutlined,
  FileImageOutlined,
  FilePdfOutlined,
  FilePptOutlined,
  FileTextOutlined,
  FileWordOutlined,
  FolderOpenOutlined,
  GlobalOutlined,
  HistoryOutlined,
  LoadingOutlined,
  MoreOutlined,
  PlayCircleOutlined,
  SaveOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import { Button, Dropdown, message, Spin, type MenuProps } from "antd";
import { applyStarterPromptToComposer } from "../constants/workflowUiEvents";
import { MemoRepositoryFileEditorTabSurface } from "./RepositoryFileEditorTabSurface";
import { HoverHint } from "./shared/HoverHint";
import {
  isFileEditorTabDirty,
  type FileEditorTab,
} from "../hooks/useRepositoryFileEditor";
import {
  estimateFileEditorTabContentLength,
  MONACO_LARGE_FILE_CHAR_THRESHOLD,
  resolveFileEditorKeepAliveLimit,
} from "../utils/monacoLargeFile";
import { isCanvasDocumentPath } from "../utils/canvasArtifacts";
import type { MarkdownFindTrigger } from "./MarkdownFindBar";
import {
  HTML_CANVAS_PREVIEW_MAX_CHARS,
  isHtmlCanvasPath,
  isRepositoryCanvasPath,
} from "../utils/repositoryCanvas";
import {
  fileEditorViewStateKey,
  getFileEditorTabViewState,
  updateFileEditorTabViewState,
} from "../stores/fileEditorViewStateStore";
import type { RepositoryDocumentKind } from "../utils/repositoryDocumentPreview";
import {
  isWebPreviewBlankUrl,
  localHtmlPathToFileUrl,
  webPreviewTabLabel,
  WEB_PREVIEW_NEW_TAB_URL,
  type WebPreviewTabState,
} from "../utils/webPreviewUrl";
import {
  branchCompareTabLabel,
  branchCompareTabTitle,
  type BranchCompareTabState,
} from "../utils/branchCompareTab";
import { openExternalUrl } from "../services/openExternal";
import { openInFinder } from "../services/repository";
import { toUiErrorMessage } from "../utils/appErrorMessage";
import { getParentDirectoryFromRelativePath } from "../utils/repositoryFilePreview";
import { joinRepositoryAbsolutePath } from "../utils/repositoryPreviewBinary";
import {
  isGitBlameGutterEnabled,
  isGitBlameInlineEnabled,
  setGitBlameGutterEnabled,
  setGitBlameInlineEnabled,
  subscribeGitBlameGutter,
  subscribeGitBlameInline,
} from "../stores/gitBlameInlineStore";
import type { GitPanelOpenFileOptions } from "./GitPanel/types";
import { lazyWithRetry } from "../utils/lazyWithRetry";
import { getActivePaneIndex } from "../stores/activePaneIndexStore";
import { isKeyShortcutCaptureListening } from "../utils/keyShortcutCaptureLock";
import {
  EMPTY_GIT_DIFF_NAVIGATION_STATE,
  type GitDiffNavigationHandle,
  type GitDiffNavigationState,
} from "../utils/gitDiffNavigation";

// 追溯详情 / 文件级 Blame 复用 Git Graph 的重型面板，按需加载。
const LazyGitBlameCommitModal = lazyWithRetry(() =>
  import("./GitBlameCommitModal").then((m) => ({ default: m.GitBlameCommitModal })),
);
const LazyGitBlameFileModal = lazyWithRetry(() =>
  import("./GitBlameFileModal").then((m) => ({ default: m.GitBlameFileModal })),
);

/** keydown 目标或当前焦点任一在面板内（md 预览切换瞬间焦点可能短暂落在 body）。 */
function isKeyboardEventInsidePanel(panel: HTMLElement, event: KeyboardEvent): boolean {
  const target = event.target;
  const active = document.activeElement;
  const targetInPanel = target instanceof Node && panel.contains(target);
  const activeInPanel = active instanceof Node && panel.contains(active);
  return targetInPanel || activeInPanel;
}

function fileEditorRevealShortcutLabel(): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform)
    ? "⌥L"
    : "Alt+L";
}

function fileEditorFullscreenShortcutLabel(): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform)
    ? "⌘B"
    : "Ctrl+B";
}

function fileEditorOpenWebShortcutLabel(): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform)
    ? "⌥W"
    : "Alt+W";
}

function fileEditorFindShortcutLabel(): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform)
    ? "⌘F"
    : "Ctrl+F";
}

const MODAL_OR_DRAWER_OPEN_SELECTOR =
  '.ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open, [role="dialog"][aria-modal="true"]';
const WORKSPACE_OVERLAY_SELECTOR =
  ":scope > .app-mcp-hub-overlay, :scope > .app-skills-hub-overlay, :scope > .app-scheduled-tasks-overlay";

/** 文档预览标签页的类型图标（只读预览，与可编辑文本 tab 视觉区分）。 */
function documentTabIcon(kind: RepositoryDocumentKind) {
  switch (kind) {
    case "pdf":
      return <FilePdfOutlined />;
    case "docx":
      return <FileWordOutlined />;
    case "sheet":
      return <FileExcelOutlined />;
    case "slides":
      return <FilePptOutlined />;
    case "unsupported":
      return <FileTextOutlined />;
    default:
      return null;
  }
}

/**
 * 全屏叠层下 Esc 的归属判定：Monaco 的补全/查找面板、antd 弹窗/下拉打开时，
 * 它们自己的 Esc 语义优先，不抢去退全屏（否则关个补全就把全屏弹掉）。
 */
function isEscapeOwnedByNestedLayer(target: EventTarget | null): boolean {
  if (typeof document === "undefined") return false;
  if (document.querySelector(".monaco-editor .suggest-widget.visible, .monaco-editor .find-widget.visible")) {
    return true;
  }
  if (document.querySelector(".wise-java-nav-picker, .wise-java-quick-popup")) {
    return true;
  }
  if (document.querySelector(".ant-modal-wrap")) return true;
  return (
    target instanceof Element &&
    Boolean(target.closest(".ant-dropdown, .ant-popover, .ant-select-dropdown"))
  );
}

interface Props {
  paneIndex?: number;
  activePath: string | null;
  activeSessionId: string | null;
  dark: boolean;
  dirty: boolean;
  repositoryPath: string | null | undefined;
  saving: boolean;
  tabs: FileEditorTab[];
  onActivePathChange: (path: string) => void;
  onClosePanel: () => void;
  onCloseTab: (relativePath: string, event?: MouseEvent) => void;
  onReloadTab: (relativePath: string) => void;
  onSave: () => void;
  onTabContentChange: (relativePath: string, content: string) => void;
  /**
   * md 预览状态按 `${rootPath}::${relativePath}` 持久化（与 `useRepositoryFileEditor` 内
   * `previewKey` 键空间一致）。多 pane 跨 rootPath 同名相对路径互不覆盖。
   */
  mdPreviewByPath: Record<string, boolean>;
  onMdPreviewTabChange: (rootPath: string, relativePath: string, value: boolean) => void;
  /** Ctrl/Cmd+Click import/export 路径时导航打开目标文件。 */
  onNavigateToFile?: (relativePath: string) => void;
  /** 在文件树中定位到指定文件（顶栏按钮 / tab 右键触发）。 */
  onRevealInExplorer?: (repositoryPath: string, relativePath: string) => void;
  /** 打开网页预览 tab（标签条地球按钮 / 页面内 target=_blank）。 */
  onOpenWebPage?: (url: string) => void;
  /** 网页预览 tab 状态回写（导航事件 / 轮询 / 工具栏操作）。 */
  onWebPreviewChange?: (relativePath: string, patch: Partial<WebPreviewTabState>) => void;
  /** 打开分支代码对比 tab（标签条按钮）。 */
  onOpenBranchCompare?: () => void;
  /** 分支对比 tab 状态回写。 */
  onBranchCompareChange?: (relativePath: string, patch: Partial<BranchCompareTabState>) => void;
  /** 图片预览 tab：同目录上一张 / 下一张切换。 */
  onNavigateImageTab?: (relativePath: string, delta: -1 | 1) => void;
  /** 行内 Git 追溯 → 提交详情弹窗内打开变更文件（commit diff）。 */
  onOpenRepositoryFile?: (relativePath: string, options?: GitPanelOpenFileOptions) => void;
}

export function RepositoryFileEditorPanel({
  paneIndex = 0,
  activePath,
  activeSessionId,
  dark,
  dirty,
  repositoryPath,
  saving,
  tabs,
  onActivePathChange,
  onClosePanel,
  onCloseTab,
  onReloadTab,
  onSave,
  onTabContentChange,
  mdPreviewByPath,
  onMdPreviewTabChange,
  onNavigateToFile,
  onRevealInExplorer,
  onOpenWebPage,
  onWebPreviewChange,
  onOpenBranchCompare,
  onBranchCompareChange,
  onNavigateImageTab,
  onOpenRepositoryFile,
}: Props) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const blameInlineEnabled = useSyncExternalStore(
    subscribeGitBlameInline,
    isGitBlameInlineEnabled,
    () => true,
  );
  const blameGutterEnabled = useSyncExternalStore(
    subscribeGitBlameGutter,
    isGitBlameGutterEnabled,
    () => false,
  );
  const activeTab = tabs.find((tab) => tab.relativePath === activePath) ?? null;
  const isActiveDiffTab = Boolean(activeTab && !activeTab.loading && activeTab.diffOriginal !== undefined);
  const [diffNavStateByPath, setDiffNavStateByPath] = useState<Record<string, GitDiffNavigationState>>({});
  const diffNavHandlesRef = useRef<Map<string, GitDiffNavigationHandle>>(new Map());
  const handleDiffNavigationStateChange = useCallback(
    (relativePath: string, state: GitDiffNavigationState) => {
      setDiffNavStateByPath((prev) => {
        const current = prev[relativePath];
        if (current && current.currentIndex === state.currentIndex && current.total === state.total) {
          return prev;
        }
        return { ...prev, [relativePath]: state };
      });
    },
    [],
  );
  const handleDiffNavigationHandleChange = useCallback(
    (relativePath: string, handle: GitDiffNavigationHandle | null) => {
      if (handle) {
        diffNavHandlesRef.current.set(relativePath, handle);
      } else {
        diffNavHandlesRef.current.delete(relativePath);
      }
    },
    [],
  );
  const activeDiffNavState =
    activeTab && isActiveDiffTab
      ? (diffNavStateByPath[activeTab.relativePath] ?? EMPTY_GIT_DIFF_NAVIGATION_STATE)
      : EMPTY_GIT_DIFF_NAVIGATION_STATE;
  const navigateActiveDiff = useCallback(
    (direction: "previous" | "next") => {
      if (!activePath) return;
      const handle = diffNavHandlesRef.current.get(activePath);
      if (!handle) return;
      if (direction === "previous") {
        handle.goToPrevious();
      } else {
        handle.goToNext();
      }
    },
    [activePath],
  );
  const [canvasRequestedByKey, setCanvasRequestedByKey] = useState<Record<string, boolean>>({});
  const canvasViewStateKeyFor = useCallback(
    (tab: FileEditorTab) =>
      fileEditorViewStateKey({
        paneIndex,
        rootPath: tab.rootPath,
        relativePath: tab.relativePath,
      }),
    [paneIndex],
  );
  const resolveTabCanvasRequested = useCallback(
    (tab: FileEditorTab) => {
      const key = canvasViewStateKeyFor(tab);
      if (key in canvasRequestedByKey) return canvasRequestedByKey[key];
      return getFileEditorTabViewState(key)?.canvasRequested ?? true;
    },
    [canvasRequestedByKey, canvasViewStateKeyFor],
  );
  const setTabCanvasRequested = useCallback(
    (tab: FileEditorTab, value: boolean) => {
      const key = canvasViewStateKeyFor(tab);
      updateFileEditorTabViewState(key, { canvasRequested: value });
      setCanvasRequestedByKey((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
    },
    [canvasViewStateKeyFor],
  );
  const [mdFindTrigger, setMdFindTrigger] = useState<{
    path: string;
    trigger: MarkdownFindTrigger;
  } | null>(null);
  const triggerActiveMdFind = useCallback(
    (mode: "open" | "toggle") => {
      if (!activeTab) return;
      const targetPath = activeTab.relativePath;
      setMdFindTrigger((prev) => ({
        path: targetPath,
        trigger: { nonce: (prev?.trigger.nonce ?? 0) + 1, mode },
      }));
    },
    [activeTab],
  );
  const isActiveMdPreview = useMemo(() => {
    if (
      !activeTab
      || activeTab.loading
      || activeTab.diffOriginal !== undefined
      || activeTab.documentPreview
      || activeTab.imagePreview
      || activeTab.webPreview
      || activeTab.branchCompare
    ) {
      return false;
    }
    const contentLength = activeTab.content.length;
    if (isCanvasDocumentPath(activeTab.relativePath)) {
      return resolveTabCanvasRequested(activeTab) && contentLength < MONACO_LARGE_FILE_CHAR_THRESHOLD;
    }
    if (activeTab.relativePath.endsWith(".md") || activeTab.relativePath.endsWith(".mdx")) {
      const mdPreviewRequested = mdPreviewByPath[`${activeTab.rootPath}::${activeTab.relativePath}`] ?? false;
      return mdPreviewRequested && contentLength < MONACO_LARGE_FILE_CHAR_THRESHOLD;
    }
    return false;
  }, [activeTab, mdPreviewByPath, resolveTabCanvasRequested]);
  const findShortcutLabel = fileEditorFindShortcutLabel();
  const activeTabViewModeToggle = useMemo(() => {
    if (
      !activeTab
      || activeTab.loading
      || activeTab.diffOriginal !== undefined
      || activeTab.documentPreview
      || activeTab.imagePreview
      || activeTab.webPreview
      || activeTab.branchCompare
    ) {
      return null;
    }
    const contentLength = activeTab.content.length;
    if (isRepositoryCanvasPath(activeTab.relativePath)) {
      const isHtml = isHtmlCanvasPath(activeTab.relativePath);
      const isMdCanvas = isCanvasDocumentPath(activeTab.relativePath);
      const canvasBlocked =
        contentLength >= (isHtml ? HTML_CANVAS_PREVIEW_MAX_CHARS : MONACO_LARGE_FILE_CHAR_THRESHOLD);
      const canvasActive = resolveTabCanvasRequested(activeTab) && !canvasBlocked;
      const targetLabel = canvasActive ? "源码" : isHtml ? "预览" : "画布";
      const hintTitle = canvasActive
        ? "切换到源码编辑模式"
        : canvasBlocked
          ? "文件过大，请查看源码"
          : isHtml
            ? "切换到页面预览（沙箱内运行，隔离于应用）"
            : "切换到画布阅读模式";
      return (
        <>
          {isMdCanvas && canvasActive ? (
            <HoverHint title={`搜索文档内容（${findShortcutLabel}）`}>
              <Button
                type="text"
                size="small"
                icon={<SearchOutlined />}
                aria-label="搜索文档内容"
                onClick={() => triggerActiveMdFind("toggle")}
              />
            </HoverHint>
          ) : null}
          <HoverHint title={hintTitle}>
            <Button
              type="text"
              size="small"
              className="app-file-editor-mode-switch-btn"
              icon={canvasActive ? <EditOutlined /> : <EyeOutlined />}
              disabled={!canvasActive && canvasBlocked}
              aria-label={hintTitle}
              onClick={() => {
                if (!canvasActive && canvasBlocked) return;
                setTabCanvasRequested(activeTab, !canvasActive);
              }}
            >
              {targetLabel}
            </Button>
          </HoverHint>
        </>
      );
    }
    if (activeTab.relativePath.endsWith(".md") || activeTab.relativePath.endsWith(".mdx")) {
      const mdPreviewBlocked = contentLength >= MONACO_LARGE_FILE_CHAR_THRESHOLD;
      const mdPreviewRequested = mdPreviewByPath[`${activeTab.rootPath}::${activeTab.relativePath}`] ?? false;
      const mdActive = mdPreviewRequested && !mdPreviewBlocked;
      const targetLabel = mdActive ? "源码" : "预览";
      const hintTitle = mdActive
        ? "切换到源码编辑"
        : mdPreviewBlocked
          ? "文件较大，预览已禁用"
          : "切换到 Markdown 预览";
      return (
        <>
          {mdActive ? (
            <HoverHint title={`搜索文档内容（${findShortcutLabel}）`}>
              <Button
                type="text"
                size="small"
                icon={<SearchOutlined />}
                aria-label="搜索文档内容"
                onClick={() => triggerActiveMdFind("toggle")}
              />
            </HoverHint>
          ) : null}
          <HoverHint title={hintTitle}>
            <Button
              type="text"
              size="small"
              className="app-file-editor-mode-switch-btn"
              icon={mdActive ? <EditOutlined /> : <EyeOutlined />}
              disabled={!mdActive && mdPreviewBlocked}
              aria-label={hintTitle}
              onClick={() => {
                if (!mdActive && mdPreviewBlocked) return;
                onMdPreviewTabChange(activeTab.rootPath, activeTab.relativePath, !mdActive);
              }}
            >
              {targetLabel}
            </Button>
          </HoverHint>
          {activeSessionId ? (
            <HoverHint title="将此文档作为执行依据回填到当前对话">
              <Button
                type="text"
                size="small"
                className="app-file-editor-mode-switch-btn"
                icon={<PlayCircleOutlined />}
                onClick={() => {
                  applyStarterPromptToComposer({
                    sessionId: activeSessionId,
                    prompt: `请按 \`${activeTab.relativePath}\` 中的方案继续执行。`,
                    insertMode: "replace",
                  });
                }}
              >
                按此执行
              </Button>
            </HoverHint>
          ) : null}
        </>
      );
    }
    return null;
  }, [activeSessionId, activeTab, findShortcutLabel, mdPreviewByPath, onMdPreviewTabChange, resolveTabCanvasRequested, setTabCanvasRequested, triggerActiveMdFind]);
  const activeHtmlBrowserUrl = useMemo(() => {
    if (!activeTab || activeTab.loading || activeTab.imagePreview || activeTab.webPreview || activeTab.branchCompare || !onOpenWebPage) return null;
    if (!isHtmlCanvasPath(activeTab.relativePath)) return null;
    const rootPath = activeTab.rootPath || repositoryPath || "";
    return localHtmlPathToFileUrl(rootPath, activeTab.relativePath);
  }, [activeTab, onOpenWebPage, repositoryPath]);
  /**
   * Git 追溯相关叠层：
   * - `blameFileTarget` 整文件 Blame（改动人 / 时间 / 逐行提交）
   * - `blameCommit` 某个提交的详情（相关迭代：变更文件清单）
   */
  const [blameFileTarget, setBlameFileTarget] = useState<{ repoPath: string; filePath: string } | null>(null);
  const [blameCommit, setBlameCommit] = useState<{ repoPath: string; sha: string } | null>(null);
  const blameRepoPathFor = useCallback(
    (tab: FileEditorTab | null) => tab?.rootPath || repositoryPath || "",
    [repositoryPath],
  );
  /** 只有文本编辑 tab（非预览 / 非 diff / 非分支对比）才有行级追溯可言。 */
  const canOpenFileBlame = Boolean(
    activeTab
      && !activeTab.documentPreview
      && !activeTab.imagePreview
      && !activeTab.webPreview
      && !activeTab.branchCompare
      && activeTab.diffOriginal === undefined
      && blameRepoPathFor(activeTab),
  );
  const openFileBlame = useCallback(
    (tab: FileEditorTab) => {
      const repoPath = blameRepoPathFor(tab);
      if (!repoPath) return;
      setBlameFileTarget({ repoPath, filePath: tab.relativePath });
    },
    [blameRepoPathFor],
  );
  /**
   * 全屏展示：仅覆盖当前会话的左侧对话与输入处理栏（即铺满 `.app-claude-chat-main`），
   * 保留左侧工作区/文件树边栏与顶栏；⌘B / Ctrl+B（焦点不在文件面板内也生效）、Esc 或按钮切换。
   * 面板原本挂在 `.app-claude-chat-aux-rail`（右侧栏）内，展开时 portal 到 `.app-claude-chat-main`
   * 作为直接子节点，以 `position: absolute; inset: 0` 完整覆盖消息区与底部输入栏。
   * 找不到 `.app-claude-chat-main` 时退回原地渲染。
   */
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenHost, setFullscreenHost] = useState<HTMLElement | null>(null);

  const enterFullscreen = useCallback(() => {
    const panel = panelRef.current;
    const host = panel?.closest<HTMLElement>(".app-claude-chat-main") ?? null;
    if (host && panel) {
      const active = document.activeElement;
      // 焦点原本落在即将被遮住的会话区/输入框内时主动失焦，避免全屏后按键误输入到背后输入框。
      if (active instanceof HTMLElement && host.contains(active) && !panel.contains(active)) {
        active.blur();
      }
    }
    setFullscreenHost(host);
    setFullscreen(true);
  }, []);

  const exitFullscreen = useCallback(() => {
    setFullscreen(false);
    setFullscreenHost(null);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (fullscreen) {
      exitFullscreen();
    } else {
      enterFullscreen();
    }
  }, [fullscreen, enterFullscreen, exitFullscreen]);

  useEffect(() => {
    if (!fullscreen) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (isEscapeOwnedByNestedLayer(event.target)) return;
      // 画布自身的「展开」与 Markdown 查找栏是更内层叠层：Esc 优先关闭它们，再按才退全屏。
      // （都挂在 window 捕获阶段，stopPropagation 拦不住同节点监听器，这里显式让位。）
      if (panelRef.current?.querySelector(".app-canvas--expanded, .app-md-find-bar")) return;
      // 阻止冒泡：全局 Esc 还会触发会话取消等语义，退全屏时不能连带。
      event.preventDefault();
      event.stopPropagation();
      exitFullscreen();
    };
    window.addEventListener("keydown", handleEscape, true);
    return () => window.removeEventListener("keydown", handleEscape, true);
  }, [fullscreen, exitFullscreen]);

  // ⌘B / Ctrl+B：切换文件面板全屏覆盖当前会话栏；焦点不在文件编辑器内同样生效。
  useEffect(() => {
    if (tabs.length === 0) return;
    const handleToggleFullscreenShortcut = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.shiftKey || event.altKey) return;
      if (event.repeat || event.isComposing || event.defaultPrevented) return;
      if (event.key !== "b" && event.key !== "B" && event.code !== "KeyB") return;
      if (isKeyShortcutCaptureListening()) return;
      const panel = panelRef.current;
      if (!panel) return;
      if (panel.closest(".app-workspace-layer--parked")) return;
      const chatWithRightPane = panel.closest(".app-main-chat-with-right-pane");
      if (chatWithRightPane?.querySelector(WORKSPACE_OVERLAY_SELECTOR)) return;
      if (document.querySelector(MODAL_OR_DRAWER_OPEN_SELECTOR)) return;

      const targetEl = event.target instanceof Element ? event.target : null;
      const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
      const contextEl = targetEl ?? activeEl;
      // 富文本编辑器保留加粗（⌘B/Ctrl+B）、截图编辑器独占键盘；终端内保留 Ctrl+B（tmux / 光标左移）。
      if (contextEl?.closest(".app-tiptap-editor, .screenshot-editor")) return;
      if (event.ctrlKey && !event.metaKey && contextEl?.closest(".terminal-panel")) return;

      if (!isKeyboardEventInsidePanel(panel, event)) {
        const chatMain = panel.closest<HTMLElement>(".app-claude-chat-main");
        const eventChatMain =
          targetEl?.closest<HTMLElement>(".app-claude-chat-main") ??
          activeEl?.closest<HTMLElement>(".app-claude-chat-main") ??
          null;
        if (eventChatMain) {
          if (chatMain && eventChatMain !== chatMain) return;
        } else if (paneIndex !== (getActivePaneIndex() ?? 0)) {
          return;
        }
      }

      event.preventDefault();
      event.stopPropagation();
      toggleFullscreen();
    };
    window.addEventListener("keydown", handleToggleFullscreenShortcut, { capture: true });
    return () => window.removeEventListener("keydown", handleToggleFullscreenShortcut, { capture: true });
  }, [paneIndex, tabs.length, toggleFullscreen]);

  useEffect(() => {
    if (tabs.length === 0) exitFullscreen();
  }, [tabs.length, exitFullscreen]);

  const keepAliveLimit = useMemo(() => {
    let maxLen = 0;
    for (const tab of tabs) {
      const len = estimateFileEditorTabContentLength(tab);
      if (len > maxLen) maxLen = len;
    }
    return resolveFileEditorKeepAliveLimit(maxLen);
  }, [tabs]);

  // LRU：活跃路径前插并截断至上限，决定哪些 tab 的 Monaco 实例保留（keep-alive）。
  // 切换 tab 时被逐出的 surface 收到 keepAlive=false，执行与卸载等价的清理。
  // 上限随打开文件大小自适应（huge→1、large→2、其余→8）。
  const [keepAlivePaths, setKeepAlivePaths] = useState<string[]>([]);
  useEffect(() => {
    if (!activePath) return;
    setKeepAlivePaths((prev) => {
      const next = [activePath, ...prev.filter((path) => path !== activePath)];
      if (next.length > keepAliveLimit) {
        next.length = keepAliveLimit;
      }
      return next;
    });
  }, [activePath, keepAliveLimit]);

  // tabs 关闭后从 keep-alive 列表与 diff 导航缓存剔除，避免陈旧 path 占位。
  useEffect(() => {
    const open = new Set(tabs.map((t) => t.relativePath));
    setKeepAlivePaths((prev) => {
      const next = prev.filter((path) => open.has(path));
      return next.length === prev.length ? prev : next;
    });
    setDiffNavStateByPath((prev) => {
      let changed = false;
      const next: Record<string, GitDiffNavigationState> = {};
      for (const [path, state] of Object.entries(prev)) {
        if (open.has(path)) {
          next[path] = state;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const path of Array.from(diffNavHandlesRef.current.keys())) {
      if (!open.has(path)) {
        diffNavHandlesRef.current.delete(path);
      }
    }
  }, [tabs]);

  const canSaveActiveTab = Boolean(
    activeTab?.relativePath &&
      !activeTab.loading &&
      activeTab.gitDiffSection !== "staged" &&
      !activeTab.gitCommitSha &&
      !activeTab.gitCommitCompare &&
      !activeTab.documentPreview &&
      !activeTab.imagePreview &&
      !activeTab.webPreview &&
      !activeTab.branchCompare &&
      dirty &&
      !saving,
  );

  useEffect(() => {
    // 只有需要 Monaco 的 tab 才预热编辑器：纯文档预览（PDF/Word/Excel）、图片预览、网页预览与分支对比不拉起 Monaco。
    if (tabs.some((tab) => !tab.loading && !tab.documentPreview && !tab.imagePreview && !tab.webPreview && !tab.branchCompare)) {
      void import("../utils/preloadMonacoEditor").then((m) => m.preloadMonacoEditor());
    }
  }, [tabs]);

  useEffect(() => {
    function handleSaveShortcut(event: KeyboardEvent) {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.shiftKey || event.altKey) {
        return;
      }
      if (event.key !== "s" && event.key !== "S" && event.code !== "KeyS") {
        return;
      }
      const panel = panelRef.current;
      if (!panel || !isKeyboardEventInsidePanel(panel, event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (!canSaveActiveTab) {
        return;
      }
      onSave();
    }
    window.addEventListener("keydown", handleSaveShortcut, { capture: true });
    return () => window.removeEventListener("keydown", handleSaveShortcut, { capture: true });
  }, [canSaveActiveTab, onSave]);

  useEffect(() => {
    function handleCloseTabShortcut(event: KeyboardEvent) {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.shiftKey || event.altKey) {
        return;
      }
      if (event.key !== "w" && event.key !== "W" && event.code !== "KeyW") {
        return;
      }
      if (!activePath || tabs.length === 0) {
        return;
      }
      const panel = panelRef.current;
      if (!panel || !isKeyboardEventInsidePanel(panel, event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onCloseTab(activePath);
    }
    window.addEventListener("keydown", handleCloseTabShortcut, { capture: true });
    return () => window.removeEventListener("keydown", handleCloseTabShortcut, { capture: true });
  }, [activePath, onCloseTab, tabs.length]);

  // ⌘F / Ctrl+F：当前标签为 Markdown 预览且焦点在文件面板内时打开文档内查找栏；源码模式仍交由 Monaco 处理。
  useEffect(() => {
    if (!isActiveMdPreview) return;
    const handleMdFindShortcut = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.shiftKey || event.altKey || event.isComposing || event.defaultPrevented) {
        return;
      }
      if (event.key !== "f" && event.key !== "F" && event.code !== "KeyF") {
        return;
      }
      if (isKeyShortcutCaptureListening()) return;
      const panel = panelRef.current;
      if (!panel || !isKeyboardEventInsidePanel(panel, event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      triggerActiveMdFind("open");
    };
    window.addEventListener("keydown", handleMdFindShortcut, { capture: true });
    return () => window.removeEventListener("keydown", handleMdFindShortcut, { capture: true });
  }, [isActiveMdPreview, triggerActiveMdFind]);

  // ⌘⇧V / Ctrl+Shift+V：焦点在文件编辑器内时，在 Markdown / HTML / 画布的「预览 ↔ 源码编辑」间快速切换。
  useEffect(() => {
    const handlePreviewToggleShortcut = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || !event.shiftKey || event.altKey || event.isComposing) {
        return;
      }
      if (event.key !== "v" && event.key !== "V" && event.code !== "KeyV") {
        return;
      }
      if (!activeTab || activeTab.loading || activeTab.documentPreview || activeTab.imagePreview || activeTab.webPreview || activeTab.branchCompare || activeTab.diffOriginal !== undefined) {
        return;
      }
      const panel = panelRef.current;
      if (!panel || !isKeyboardEventInsidePanel(panel, event)) {
        return;
      }
      const contentLength = estimateFileEditorTabContentLength(activeTab);
      if (isRepositoryCanvasPath(activeTab.relativePath)) {
        const isHtml = isHtmlCanvasPath(activeTab.relativePath);
        const canvasBlocked = isHtml && contentLength >= HTML_CANVAS_PREVIEW_MAX_CHARS;
        if (canvasBlocked) return;
        event.preventDefault();
        event.stopPropagation();
        setTabCanvasRequested(activeTab, !resolveTabCanvasRequested(activeTab));
        return;
      }
      if (activeTab.relativePath.endsWith(".md") || activeTab.relativePath.endsWith(".mdx")) {
        if (contentLength >= MONACO_LARGE_FILE_CHAR_THRESHOLD) return;
        event.preventDefault();
        event.stopPropagation();
        const cur = mdPreviewByPath[`${activeTab.rootPath}::${activeTab.relativePath}`] ?? false;
        onMdPreviewTabChange(activeTab.rootPath, activeTab.relativePath, !cur);
      }
    };
    window.addEventListener("keydown", handlePreviewToggleShortcut, { capture: true });
    return () => window.removeEventListener("keydown", handlePreviewToggleShortcut, { capture: true });
  }, [activeTab, mdPreviewByPath, onMdPreviewTabChange, resolveTabCanvasRequested, setTabCanvasRequested]);

  // ⌥L / Alt+L：焦点在文件编辑器内时，在文件树中定位当前文件（与顶栏瞄准按钮一致）。
  useEffect(() => {
    const reveal = onRevealInExplorer;
    if (!reveal) return;
    const handleRevealShortcut = (event: KeyboardEvent) => {
      if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) {
        return;
      }
      if (event.key !== "l" && event.key !== "L" && event.code !== "KeyL") {
        return;
      }
      const tab = tabs.find((item) => item.relativePath === activePath) ?? null;
      if (!tab?.rootPath) {
        return;
      }
      const panel = panelRef.current;
      if (!panel || !isKeyboardEventInsidePanel(panel, event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      reveal(tab.rootPath, tab.relativePath);
    };
    window.addEventListener("keydown", handleRevealShortcut, { capture: true });
    return () => window.removeEventListener("keydown", handleRevealShortcut, { capture: true });
  }, [activePath, onRevealInExplorer, tabs]);

  // Alt+F5 / F7（下一处变更）与 Shift+Alt+F5 / Shift+F7（上一处变更）：Git Diff 视图内快速上下切换。
  useEffect(() => {
    if (!isActiveDiffTab || !activePath) return;
    const handleDiffNavShortcut = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.isComposing || event.defaultPrevented) {
        return;
      }
      const isF5Nav = event.altKey && (event.key === "F5" || event.code === "F5");
      const isF7Nav = !event.altKey && (event.key === "F7" || event.code === "F7");
      if (!isF5Nav && !isF7Nav) return;
      const panel = panelRef.current;
      if (!panel || !isKeyboardEventInsidePanel(panel, event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      navigateActiveDiff(event.shiftKey ? "previous" : "next");
    };
    window.addEventListener("keydown", handleDiffNavShortcut, { capture: true });
    return () => window.removeEventListener("keydown", handleDiffNavShortcut, { capture: true });
  }, [activePath, isActiveDiffTab, navigateActiveDiff]);

  const handleTabContentChange = useCallback(
    (relativePath: string, content: string) => {
      onTabContentChange(relativePath, content);
    },
    [onTabContentChange],
  );

  const revealTab = useCallback(
    (tab: FileEditorTab) => {
      if (!onRevealInExplorer || !tab.rootPath) return;
      onRevealInExplorer(tab.rootPath, tab.relativePath);
    },
    [onRevealInExplorer],
  );

  const openTabDirectory = useCallback((tab: FileEditorTab) => {
    const rootPath = tab.rootPath.trim();
    if (!rootPath) return;
    const parentDir = getParentDirectoryFromRelativePath(tab.relativePath);
    const targetDir = parentDir ? joinRepositoryAbsolutePath(rootPath, parentDir) : rootPath;
    void openInFinder(targetDir).catch((error) => {
      message.error(`打开目录失败：${toUiErrorMessage(error)}`);
    });
  }, []);

  /** 切 tab 防抖 reveal：快速连点时只跟最后一次，避免与 Monaco 显隐抢主线程。 */
  const revealTabTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (revealTabTimerRef.current != null) {
        window.clearTimeout(revealTabTimerRef.current);
        revealTabTimerRef.current = null;
      }
    },
    [],
  );
  const scheduleRevealTab = useCallback(
    (tab: FileEditorTab) => {
      if (!onRevealInExplorer || !tab.rootPath || tab.branchCompare || tab.webPreview) return;
      if (revealTabTimerRef.current != null) {
        window.clearTimeout(revealTabTimerRef.current);
      }
      const rootPath = tab.rootPath;
      const relativePath = tab.relativePath;
      revealTabTimerRef.current = window.setTimeout(() => {
        revealTabTimerRef.current = null;
        onRevealInExplorer(rootPath, relativePath);
      }, 140);
    },
    [onRevealInExplorer],
  );

  const revealShortcutLabel = fileEditorRevealShortcutLabel();
  const fullscreenShortcutLabel = fileEditorFullscreenShortcutLabel();
  const openWebShortcutLabel = fileEditorOpenWebShortcutLabel();

  const moreMenuItems = useMemo<MenuProps["items"]>(() => {
    const items: NonNullable<MenuProps["items"]> = [];
    if (onOpenBranchCompare && repositoryPath) {
      items.push({
        key: "branch-compare",
        icon: <BranchesOutlined />,
        label: "分支代码对比",
      });
    }
    items.push({
      key: "open-directory",
      icon: <FolderOpenOutlined />,
      label: "打开所在目录",
      disabled: !activeTab?.rootPath || Boolean(activeTab?.branchCompare) || Boolean(activeTab?.webPreview),
    });
    if (onOpenWebPage) {
      items.push({
        key: "open-web-page",
        icon: <GlobalOutlined />,
        label: `打开网页（${openWebShortcutLabel}）`,
      });
    }
    if (activeHtmlBrowserUrl && onOpenWebPage) {
      items.push({
        key: "open-html-in-browser",
        icon: <GlobalOutlined />,
        label: "在内部浏览器打开",
      });
    }
    if (items.length > 0) {
      items.push({ type: "divider" });
    }
    items.push({
      key: "git-blame",
      icon: <HistoryOutlined />,
      label: "Git 追溯",
      children: [
        {
          key: "toggle-inline",
          icon: blameInlineEnabled ? <EyeInvisibleOutlined /> : <EyeOutlined />,
          label: blameInlineEnabled
            ? "隐藏行内追溯（光标行的改动人 / 时间）"
            : "显示行内追溯（光标行的改动人 / 时间）",
        },
        {
          key: "toggle-gutter",
          icon: blameGutterEnabled ? <EyeInvisibleOutlined /> : <EyeOutlined />,
          label: blameGutterEnabled
            ? "隐藏整列追溯（行号右侧逐行显示）"
            : "显示整列追溯（行号右侧逐行显示）",
          disabled: !canOpenFileBlame,
        },
        { type: "divider" },
        {
          key: "file-blame",
          icon: <HistoryOutlined />,
          label: "查看整文件追溯（逐行改动人 / 时间 / 提交）",
          disabled: !canOpenFileBlame,
        },
      ],
    });
    items.push(
      { type: "divider" },
      {
        key: "save-active",
        icon: <SaveOutlined />,
        label: "保存当前文件（⌘S / Ctrl+S）",
        disabled: !canSaveActiveTab,
      },
      {
        key: "close-all",
        icon: <CloseCircleOutlined />,
        label: "关闭全部文件标签",
      },
    );
    return items;
  }, [
    activeHtmlBrowserUrl,
    activeTab,
    blameGutterEnabled,
    blameInlineEnabled,
    canOpenFileBlame,
    canSaveActiveTab,
    onOpenBranchCompare,
    onOpenWebPage,
    openWebShortcutLabel,
    repositoryPath,
  ]);

  const handleMoreMenuClick = useCallback<NonNullable<MenuProps["onClick"]>>(
    ({ key }) => {
      if (key === "branch-compare") {
        onOpenBranchCompare?.();
        return;
      }
      if (key === "open-directory") {
        if (activeTab && !activeTab.branchCompare && !activeTab.webPreview) {
          openTabDirectory(activeTab);
        }
        return;
      }
      if (key === "open-web-page") {
        onOpenWebPage?.(WEB_PREVIEW_NEW_TAB_URL);
        return;
      }
      if (key === "open-html-in-browser" && activeHtmlBrowserUrl) {
        onOpenWebPage?.(activeHtmlBrowserUrl);
        return;
      }
      if (key === "toggle-inline") {
        setGitBlameInlineEnabled(!blameInlineEnabled);
        return;
      }
      if (key === "toggle-gutter") {
        setGitBlameGutterEnabled(!blameGutterEnabled);
        return;
      }
      if (key === "file-blame" && activeTab) {
        openFileBlame(activeTab);
        return;
      }
      if (key === "save-active" && canSaveActiveTab) {
        onSave();
        return;
      }
      if (key === "close-all") {
        onClosePanel();
      }
    },
    [
      activeHtmlBrowserUrl,
      activeTab,
      blameGutterEnabled,
      blameInlineEnabled,
      canSaveActiveTab,
      onClosePanel,
      onOpenBranchCompare,
      onOpenWebPage,
      onSave,
      openFileBlame,
      openTabDirectory,
    ],
  );

  const buildTabContextMenuItems = useCallback(
    (tab: FileEditorTab): MenuProps["items"] => {
      if (tab.branchCompare) {
        return [
          {
            key: "branch-compare-reload",
            label: "刷新分支对比",
            onClick: () => onReloadTab(tab.relativePath),
          },
        ];
      }
      if (tab.webPreview) {
        const web = tab.webPreview;
        return [
          {
            key: "web-reload",
            label: "重新加载",
            onClick: () => onReloadTab(tab.relativePath),
          },
          {
            key: "web-copy-link",
            label: "复制链接",
            onClick: () => {
              void navigator.clipboard.writeText(web.url).then(
                () => message.success("已复制链接"),
                () => message.error("复制失败"),
              );
            },
          },
          {
            key: "web-open-external",
            label: "在系统浏览器打开",
            onClick: () => {
              void openExternalUrl(web.url);
            },
          },
        ];
      }
      const htmlFileUrl =
        onOpenWebPage && isHtmlCanvasPath(tab.relativePath)
          ? localHtmlPathToFileUrl(tab.rootPath || repositoryPath || "", tab.relativePath)
          : null;
      return [
        ...(htmlFileUrl
          ? [
              {
                key: "open-html-in-browser",
                label: "在内部浏览器打开",
                icon: <GlobalOutlined />,
                onClick: () => onOpenWebPage?.(htmlFileUrl),
              },
            ]
          : []),
        {
          key: "reveal-in-explorer",
          label: `在文件树中定位（${revealShortcutLabel}）`,
          disabled: !onRevealInExplorer || !tab.rootPath,
          onClick: () => revealTab(tab),
        },
        {
          key: "open-directory",
          label: "打开所在目录",
          icon: <FolderOpenOutlined />,
          disabled: !tab.rootPath,
          onClick: () => openTabDirectory(tab),
        },
        {
          key: "file-blame",
          label: "查看文件追溯（改动人 / 时间）",
          icon: <HistoryOutlined />,
          disabled: !blameRepoPathFor(tab) || tab.documentPreview !== undefined || tab.imagePreview !== undefined || tab.webPreview !== undefined || tab.diffOriginal !== undefined,
          onClick: () => openFileBlame(tab),
        },
      ];
    },
    [blameRepoPathFor, onOpenWebPage, onRevealInExplorer, onReloadTab, openFileBlame, openTabDirectory, repositoryPath, revealShortcutLabel, revealTab],
  );

  /** 切换 tab：立即切激活路径；文件树定位防抖，避免连切时展开/滚动挤占首帧。 */
  const handleActivateTab = useCallback(
    (tab: FileEditorTab) => {
      onActivePathChange(tab.relativePath);
      scheduleRevealTab(tab);
    },
    [onActivePathChange, scheduleRevealTab],
  );

  const panel = (
    <div
      ref={panelRef}
      tabIndex={-1}
      className={`app-file-editor-panel${fullscreen ? " app-file-editor-panel--fullscreen" : ""}`}
    >
      <div className="app-file-editor-header">
        <div className="app-file-editor-tab-bar">
          <div className="app-file-editor-tabs-scroll" role="tablist" aria-label="已打开文件">
            {tabs.map((tab) => {
              const isActive = tab.relativePath === activePath;
              const tabDirty = isFileEditorTabDirty(tab);
              const webState = tab.webPreview;
              const branchState = tab.branchCompare;
              const imageState = tab.imagePreview;
              const label = webState
                ? webPreviewTabLabel(webState)
                : branchState
                  ? branchCompareTabLabel(branchState)
                  : imageState?.title?.trim()
                    ? imageState.title.trim()
                    : (tab.relativePath.split(/[/\\]/).pop() ?? tab.relativePath);
              const tabTooltip = webState
                ? isWebPreviewBlankUrl(webState.url)
                  ? "新标签页"
                  : webState.url
                : branchState
                  ? branchCompareTabTitle(branchState)
                  : imageState?.title?.trim() && imageState.direct
                    ? imageState.title.trim()
                    : tab.relativePath;
              return (
                <Dropdown
                  key={tab.relativePath}
                  trigger={["contextMenu"]}
                  menu={{ items: buildTabContextMenuItems(tab) }}
                >
                  <div
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={0}
                    className={`app-file-editor-tab${isActive ? " app-file-editor-tab--active" : ""}`}
                    title={tabTooltip}
                    onClick={() => handleActivateTab(tab)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        handleActivateTab(tab);
                      }
                    }}
                  >
                    <span
                      className={
                        "app-file-editor-tab-label" +
                        (tabDirty ? " app-file-editor-tab-label--dirty" : "") +
                        (tab.documentPreview || imageState ? " app-file-editor-tab-label--document" : "") +
                        (webState ? " app-file-editor-tab-label--web" : "") +
                        (branchState ? " app-file-editor-tab-label--web" : "")
                      }
                    >
                      {webState ? (
                        webState.automating ? (
                          <span
                            className="app-file-editor-tab-ai-dot"
                            title="AI 正在自动操作此标签页"
                            aria-label="AI 操作中"
                          />
                        ) : webState.loading ? (
                          <LoadingOutlined spin />
                        ) : (
                          <GlobalOutlined />
                        )
                      ) : branchState ? (
                        <BranchesOutlined />
                      ) : imageState ? (
                        <FileImageOutlined />
                      ) : tab.documentPreview ? (
                        documentTabIcon(tab.documentPreview.kind)
                      ) : null}
                      {label}
                    </span>
                    <button
                      title={`关闭 ${label}（⌘W / Ctrl+W，关闭当前标签）`}
                      type="button"
                      className="app-file-editor-tab-close"
                      aria-label={`关闭 ${label}`}
                      onClick={(event) => onCloseTab(tab.relativePath, event)}
                    >
                      <CloseOutlined />
                    </button>
                  </div>
                </Dropdown>
              );
            })}
          </div>
          <div className="app-file-editor-tab-bar-actions">
            {activeTabViewModeToggle ? (
              <>
                {activeTabViewModeToggle}
                <span className="app-file-editor-tab-bar-sep" aria-hidden />
              </>
            ) : null}
            {isActiveDiffTab ? (
              <>
                <div className="app-file-editor-diff-nav" role="group" aria-label="Git 变更切换">
                  <HoverHint title="上一处变更（Shift+Alt+F5 / Shift+F7）">
                    <Button
                      type="text"
                      size="small"
                      icon={<ArrowUpOutlined />}
                      aria-label="上一处变更"
                      disabled={activeDiffNavState.total === 0}
                      onClick={() => navigateActiveDiff("previous")}
                    />
                  </HoverHint>
                  {activeDiffNavState.total > 0 ? (
                    <span className="app-file-editor-diff-nav-count" aria-live="polite">
                      {activeDiffNavState.currentIndex >= 0
                        ? `${activeDiffNavState.currentIndex + 1}/${activeDiffNavState.total}`
                        : `${activeDiffNavState.total} 处`}
                    </span>
                  ) : null}
                  <HoverHint title="下一处变更（Alt+F5 / F7）">
                    <Button
                      type="text"
                      size="small"
                      icon={<ArrowDownOutlined />}
                      aria-label="下一处变更"
                      disabled={activeDiffNavState.total === 0}
                      onClick={() => navigateActiveDiff("next")}
                    />
                  </HoverHint>
                </div>
                <span className="app-file-editor-tab-bar-sep" aria-hidden />
              </>
            ) : null}
            {dirty || saving ? (
              <>
                {dirty ? <span className="app-file-editor-dirty app-file-editor-dirty--tab-bar">未保存</span> : null}
                <HoverHint title="保存当前文件（⌘S / Ctrl+S）">
                  <Button
                    type="text"
                    size="small"
                    icon={<SaveOutlined />}
                    aria-label="保存当前文件（⌘S / Ctrl+S）"
                    className={canSaveActiveTab ? "app-file-editor-save-btn--dirty" : undefined}
                    onClick={onSave}
                    loading={saving}
                    disabled={!canSaveActiveTab}
                  />
                </HoverHint>
              </>
            ) : null}
            {onRevealInExplorer ? (
              <HoverHint title={`在文件树中定位（${revealShortcutLabel}）`}>
                <Button
                  type="text"
                  size="small"
                  icon={<AimOutlined />}
                  aria-label={`在文件树中定位（${revealShortcutLabel}）`}
                  disabled={!activeTab?.rootPath || Boolean(activeTab?.branchCompare) || Boolean(activeTab?.webPreview)}
                  onClick={() => {
                    if (activeTab && !activeTab.branchCompare && !activeTab.webPreview) {
                      revealTab(activeTab);
                    }
                  }}
                />
              </HoverHint>
            ) : null}
            <HoverHint
              title={
                fullscreen
                  ? `退出全屏（${fullscreenShortcutLabel} / Esc）`
                  : `全屏覆盖会话栏（${fullscreenShortcutLabel}，Esc 退出）`
              }
            >
              <Button
                type="text"
                size="small"
                icon={fullscreen ? <CompressOutlined /> : <ExpandOutlined />}
                aria-label={fullscreen ? "退出全屏" : "全屏"}
                aria-pressed={fullscreen}
                onClick={toggleFullscreen}
              />
            </HoverHint>
            <Dropdown
              trigger={["click"]}
              placement="bottomRight"
              menu={{
                items: moreMenuItems,
                onClick: handleMoreMenuClick,
              }}
            >
              <Button
                type="text"
                size="small"
                icon={<MoreOutlined />}
                aria-label="更多操作"
                title="更多操作（分支对比、打开目录、Git 追溯、关闭全部等）"
              />
            </Dropdown>
          </div>
        </div>
      </div>
      <div className="app-file-editor-body">
        {activeTab?.loading ? (
          <div className="app-file-editor-loading app-file-editor-loading--overlay">
            <Spin size="small" />
          </div>
        ) : null}
        {tabs
          .filter((tab) => !tab.loading)
          .map((tab) => (
            <MemoRepositoryFileEditorTabSurface
              key={tab.relativePath}
              paneIndex={paneIndex}
              tab={tab}
              isActive={tab.relativePath === activePath}
              dark={dark}
              repositoryPath={repositoryPath}
              activeSessionId={activeSessionId}
              mdPreviewRequested={mdPreviewByPath[`${tab.rootPath}::${tab.relativePath}`] ?? false}
              onMdPreviewRequestedChange={(value) =>
                onMdPreviewTabChange(tab.rootPath, tab.relativePath, value)
              }
              canvasRequested={resolveTabCanvasRequested(tab)}
              onTabContentChange={handleTabContentChange}
              onCloseTab={onCloseTab}
              onReloadTab={onReloadTab}
              keepAlive={keepAlivePaths.includes(tab.relativePath)}
              onNavigateToFile={onNavigateToFile}
              onOpenWebPage={onOpenWebPage}
              onWebPreviewChange={onWebPreviewChange}
              onBranchCompareChange={onBranchCompareChange}
              onNavigateImageTab={onNavigateImageTab}
              onOpenRepositoryFile={onOpenRepositoryFile}
              onDiffNavigationStateChange={handleDiffNavigationStateChange}
              onDiffNavigationHandleChange={handleDiffNavigationHandleChange}
              mdFindTrigger={mdFindTrigger && mdFindTrigger.path === tab.relativePath ? mdFindTrigger.trigger : null}
            />
          ))}
      </div>
      {blameFileTarget ? (
        <Suspense fallback={null}>
          <LazyGitBlameFileModal
            open
            repositoryPath={blameFileTarget.repoPath}
            filePath={blameFileTarget.filePath}
            onClose={() => setBlameFileTarget(null)}
            onSelectCommit={(sha) => setBlameCommit({ repoPath: blameFileTarget.repoPath, sha })}
          />
        </Suspense>
      ) : null}
      {blameCommit ? (
        <Suspense fallback={null}>
          <LazyGitBlameCommitModal
            repositoryPath={blameCommit.repoPath}
            sha={blameCommit.sha}
            onClose={() => setBlameCommit(null)}
            onOpenFile={
              onOpenRepositoryFile
                ? (path, options) => {
                    setBlameCommit(null);
                    onOpenRepositoryFile(path, options);
                  }
                : undefined
            }
          />
        </Suspense>
      ) : null}
    </div>
  );

  // 全屏时挂到当前会话主区 `.app-claude-chat-main`：覆盖左侧消息与输入栏，保留左侧边栏与顶栏。
  return fullscreen && fullscreenHost?.isConnected ? createPortal(panel, fullscreenHost) : panel;
}
