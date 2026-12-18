import { lazyWithRetry } from "../utils/lazyWithRetry";
import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { IDisposable } from "monaco-editor";
import { Button, message, Spin } from "antd";
import { ReloadOutlined, WarningOutlined, EyeOutlined, EditOutlined } from "@ant-design/icons";
import type * as Monaco from "monaco-editor";
import type { editor as MonacoEditorNamespace } from "monaco-editor";
import { GitDiffMonacoPane } from "./GitDiffMonacoPane";
import type { FileEditorTab } from "../hooks/useRepositoryFileEditor";
import { registerImportNavigation } from "../utils/monacoImportNavigation";
import { monacoLanguageFromRepositoryPath } from "../utils/repositoryFilePreview";
import {
  configureWiseMonacoTypeScript,
  ensureRepositoryTypeScriptEnvironment,
  isTypeScriptLikeRepositoryPath,
  monacoUriForRepositoryPath,
  syncMonacoRepositoryTypeScriptModels,
} from "../services/monacoTypeScriptEnvironment";
import { installMonacoTrackpadSelectionGuard } from "../utils/monacoTrackpadSelectionGuard";
import { ensureWiseMonacoThemes, wiseMonacoThemeName } from "../utils/monacoTheme";
import { useAppTheme } from "../stores/appThemeStore";
import { ensureWiseMonacoVueLanguage } from "../utils/monacoVueLanguage";
import { isFrontendSupportedPath } from "../utils/frontendCodeAnalysis";
import {
  monacoEditorOptionsBucket,
  MONACO_LARGE_FILE_CHAR_THRESHOLD,
  resolveMonacoEditorLanguage,
  resolveWiseMonacoEditorOptionsFromLength,
  shouldDeferMonacoEditorMount,
  shouldEnableMonacoGitLineDecorations,
  shouldInjectMonacoContentAfterMount,
  shouldSyncMonacoTypeScriptDependencies,
  shouldUseMonacoDefaultValuePath,
} from "../utils/monacoLargeFile";
import { scheduleMonacoLargeFileContentInjection } from "../utils/monacoLargeFileContentInjection";
import { runWhenIdle } from "../utils/deferIdle";
import { resolveMonacoIdleDeferTimeoutMs } from "../utils/uiWorkDefer";
import { MonacoSelectionChatToolbar } from "./MonacoSelectionChatToolbar";
import { MonacoJavaNavPicker } from "./MonacoJavaNavPicker";
import { MonacoJavaQuickPopup } from "./MonacoJavaQuickPopup";
import { JavaEditorBreadcrumbBar } from "./JavaEditorBreadcrumbBar";
import { FrontendEditorBreadcrumbBar } from "./FrontendEditorBreadcrumbBar";
import { MonacoFrontendQuickPopup } from "./MonacoFrontendQuickPopup";
import { useGitRepositoryExplorerStatus } from "../hooks/useGitRepositoryExplorerStatus";
import { useMonacoCodeReviewFindingDecorations } from "../hooks/useMonacoCodeReviewFindingDecorations";
import { useMonacoGitModifiedLineDecorations } from "../hooks/useMonacoGitModifiedLineDecorations";
import { useMonacoGitBlameAnnotations } from "../hooks/useMonacoGitBlameAnnotations";
import { useMonacoGitBlameGutter, MONACO_GIT_BLAME_GUTTER_WIDTH_PX } from "../hooks/useMonacoGitBlameGutter";
import { useMonacoJavaSupport } from "../hooks/useMonacoJavaSupport";
import { useMonacoFrontendSupport } from "../hooks/useMonacoFrontendSupport";
import {
  isGitBlameGutterEnabled,
  isGitBlameInlineEnabled,
  subscribeGitBlameGutter,
  subscribeGitBlameInline,
} from "../stores/gitBlameInlineStore";
import type { GitPanelOpenFileOptions } from "./GitPanel/types";
import type {
  GitDiffNavigationHandle,
  GitDiffNavigationState,
} from "../utils/gitDiffNavigation";
import { isCanvasDocumentPath } from "../utils/canvasArtifacts";
import { DocumentCanvasPreview } from "./DocumentCanvasPreview";
import {
  MarkdownFindBar,
  MarkdownFindFallbackOverlay,
  useMarkdownDocumentFind,
  type MarkdownFindTrigger,
} from "./MarkdownFindBar";
import { RepositoryMarkdownDocument } from "./RepositoryMarkdownDocument";
import { HTML_CANVAS_PREVIEW_MAX_CHARS, isHtmlCanvasPath, isRepositoryCanvasPath } from "../utils/repositoryCanvas";
import { RepositoryCanvasPreview } from "./RepositoryCanvasPreview";
import { RepositoryDocumentPreview } from "./RepositoryDocumentPreview";
import { RepositoryImagePreview } from "./RepositoryImagePreview";
import { WebPageTabSurface } from "./WebPageTabSurface";
import { openInFinder } from "../services/repository";
import { joinRepositoryAbsolutePath } from "../utils/repositoryPreviewBinary";
import { toUiErrorMessage } from "../utils/appErrorMessage";
import type { WebPreviewTabState } from "../utils/webPreviewUrl";
import type { BranchCompareTabState } from "../utils/branchCompareTab";
import { usePersistentDomScroll } from "../hooks/usePersistentDomScroll";
import {
  fileEditorViewStateKey,
  getFileEditorTabViewState,
  updateFileEditorMonacoViewState,
  updateFileEditorTabViewState,
  type MonacoViewSnapshot,
} from "../stores/fileEditorViewStateStore";

const MonacoEditor = lazyWithRetry(() =>
  import("../utils/preloadMonacoEditor").then((m) => m.loadMonacoEditorReact()),
);

const LazyGitBlameCommitModal = lazyWithRetry(() =>
  import("./GitBlameCommitModal").then((m) => ({ default: m.GitBlameCommitModal })),
);
const LazyBranchCompareTabSurface = lazyWithRetry(() =>
  import("./BranchCompare").then((m) => ({ default: m.BranchCompareTabSurface })),
);

export interface RepositoryFileEditorTabSurfaceProps {
  paneIndex?: number;
  tab: FileEditorTab;
  isActive: boolean;
  dark: boolean;
  repositoryPath: string | null | undefined;
  activeSessionId: string | null;
  onTabContentChange: (relativePath: string, content: string) => void;
  onCloseTab: (relativePath: string) => void;
  onReloadTab: (relativePath: string) => void;
  /**
   * 是否保留 Monaco 实例（keep-alive）。Panel 用 LRU 维护最近若干活跃 tab，
   * 被逐出时 keepAlive 翻 false，surface 执行与卸载等价的清理并允许重新挂载。
   */
  keepAlive: boolean;
  mdPreviewRequested: boolean;
  onMdPreviewRequestedChange: (value: boolean) => void;
  /**
   * 由父面板（文件标签栏）托管的画布/源码切换态。传入时：
   * - 模式切换收敛到文件标签栏右侧，不再占正文顶部独立一行；
   * - 画布缩放与刷新使用右下角悬浮微胶囊（`chromeMode="floating"`），全屏复用标签栏按钮。
   */
  canvasRequested?: boolean;
  /** Ctrl/Cmd+Click import/export 路径时导航打开目标文件。 */
  onNavigateToFile?: (relativePath: string) => void;
  /** 网页预览：页面内 target=_blank 交回前端开新 web tab。 */
  onOpenWebPage?: (url: string) => void;
  /** 网页预览 tab 状态回写（hook 内 useCallback，引用稳定）。 */
  onWebPreviewChange?: (relativePath: string, patch: Partial<WebPreviewTabState>) => void;
  /** 分支对比 tab 状态回写（hook 内 useCallback，引用稳定）。 */
  onBranchCompareChange?: (relativePath: string, patch: Partial<BranchCompareTabState>) => void;
  /** 图片预览 tab：同目录上一张 / 下一张切换。 */
  onNavigateImageTab?: (relativePath: string, delta: -1 | 1) => void;
  /** 行内 Git 追溯 → 提交详情弹窗内打开变更文件（commit diff）。 */
  onOpenRepositoryFile?: (relativePath: string, options?: GitPanelOpenFileOptions) => void;
  /** Git diff 变更块状态上报（供顶栏上一处/下一处切换按钮使用）。 */
  onDiffNavigationStateChange?: (relativePath: string, state: GitDiffNavigationState) => void;
  /** 注册/注销 Git diff 变更块跳转控制器。 */
  onDiffNavigationHandleChange?: (relativePath: string, handle: GitDiffNavigationHandle | null) => void;
  /** 外部（标签栏搜索按钮 / ⌘F）触发 Markdown 预览内容搜索的信号。 */
  mdFindTrigger?: MarkdownFindTrigger | null;
}

/**
 * 非活跃 medium+ tab：忽略 content 引用抖动（由 contentVersion 驱动注入）；
 * 活跃小文件仍跟 content，保证受控编辑路径及时同步。
 */
export function repositoryFileEditorTabSurfacePropsEqual(
  prev: RepositoryFileEditorTabSurfaceProps,
  next: RepositoryFileEditorTabSurfaceProps,
): boolean {
  if (
    (prev.paneIndex ?? 0) !== (next.paneIndex ?? 0) ||
    prev.isActive !== next.isActive ||
    prev.dark !== next.dark ||
    prev.repositoryPath !== next.repositoryPath ||
    prev.activeSessionId !== next.activeSessionId ||
    prev.keepAlive !== next.keepAlive ||
    prev.mdPreviewRequested !== next.mdPreviewRequested ||
    prev.canvasRequested !== next.canvasRequested ||
    prev.onTabContentChange !== next.onTabContentChange ||
    prev.onCloseTab !== next.onCloseTab ||
    prev.onReloadTab !== next.onReloadTab ||
    prev.onMdPreviewRequestedChange !== next.onMdPreviewRequestedChange ||
    prev.onNavigateToFile !== next.onNavigateToFile ||
    prev.onOpenWebPage !== next.onOpenWebPage ||
    prev.onWebPreviewChange !== next.onWebPreviewChange ||
    prev.onBranchCompareChange !== next.onBranchCompareChange ||
    prev.onNavigateImageTab !== next.onNavigateImageTab ||
    prev.onOpenRepositoryFile !== next.onOpenRepositoryFile ||
    prev.onDiffNavigationStateChange !== next.onDiffNavigationStateChange ||
    prev.onDiffNavigationHandleChange !== next.onDiffNavigationHandleChange ||
    prev.mdFindTrigger !== next.mdFindTrigger
  ) {
    return false;
  }
  const a = prev.tab;
  const b = next.tab;
  if (
    a.relativePath !== b.relativePath ||
    a.rootPath !== b.rootPath ||
    a.loading !== b.loading ||
    Boolean(a.readOnly) !== Boolean(b.readOnly) ||
    a.focusLine !== b.focusLine ||
    a.focusEndLine !== b.focusEndLine ||
    a.focusColumn !== b.focusColumn ||
    a.focusNonce !== b.focusNonce ||
    a.gitDiffSection !== b.gitDiffSection ||
    a.gitCommitSha !== b.gitCommitSha ||
    a.externalChanged !== b.externalChanged ||
    a.externalDeleted !== b.externalDeleted ||
    (a.contentVersion ?? 0) !== (b.contentVersion ?? 0) ||
    a.diffOriginal !== b.diffOriginal ||
    a.gitCommitCompare?.baseSha !== b.gitCommitCompare?.baseSha ||
    a.gitCommitCompare?.headSha !== b.gitCommitCompare?.headSha ||
    a.originalContent !== b.originalContent ||
    // 文档预览数据是解析产物：引用变化即需要重渲染（重新加载后是新对象）。
    a.documentPreview !== b.documentPreview ||
    // 图片预览状态：引用变化即需要重渲染（加载完成 / 切图 / 错误）。
    a.imagePreview !== b.imagePreview ||
    // 网页预览状态：url/title/loading/历史可用性/缩放/错误任一变化都需要重渲染。
    a.webPreview?.id !== b.webPreview?.id ||
    a.webPreview?.url !== b.webPreview?.url ||
    a.webPreview?.title !== b.webPreview?.title ||
    a.webPreview?.loading !== b.webPreview?.loading ||
    a.webPreview?.canGoBack !== b.webPreview?.canGoBack ||
    a.webPreview?.canGoForward !== b.webPreview?.canGoForward ||
    a.webPreview?.zoom !== b.webPreview?.zoom ||
    a.webPreview?.error !== b.webPreview?.error ||
    // 分支对比状态：仓库 / 分支 / 模式 / 刷新令牌变化都需要重渲染。
    a.branchCompare?.repositoryPath !== b.branchCompare?.repositoryPath ||
    a.branchCompare?.repositoryName !== b.branchCompare?.repositoryName ||
    a.branchCompare?.baseRef !== b.branchCompare?.baseRef ||
    a.branchCompare?.headRef !== b.branchCompare?.headRef ||
    a.branchCompare?.mode !== b.branchCompare?.mode ||
    (a.branchCompare?.refreshNonce ?? 0) !== (b.branchCompare?.refreshNonce ?? 0)
  ) {
    return false;
  }
  const defaultValueInactive =
    !next.isActive &&
    (shouldUseMonacoDefaultValuePath(a.content.length) ||
      shouldUseMonacoDefaultValuePath(b.content.length));
  if (defaultValueInactive) {
    return a.content.length === b.content.length;
  }
  return a.content === b.content;
}

function normalizeEditorLine(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const line = Math.floor(value);
  return line > 0 ? line : null;
}

function editorLineFocusKey(tab: FileEditorTab): string | null {
  const line = normalizeEditorLine(tab.focusLine);
  if (line == null) return null;
  const endLine = normalizeEditorLine(tab.focusEndLine);
  const rangePart = endLine != null && endLine >= line ? `${line}-${endLine}` : `${line}`;
  const nonce = tab.focusNonce != null ? `#${tab.focusNonce}` : "";
  return `${tab.relativePath}:${rangePart}${nonce}`;
}

function hasPendingEditorLineFocus(
  tab: FileEditorTab,
  lastAppliedFocusKey: string | null,
): boolean {
  const focusKey = editorLineFocusKey(tab);
  return focusKey !== null && focusKey !== lastAppliedFocusKey;
}

function restoreMonacoSnapshot(
  editor: MonacoEditorNamespace.IStandaloneCodeEditor,
  saved: MonacoViewSnapshot,
  isHuge: boolean,
): void {
  if (isHuge) {
    if (saved.position) editor.setPosition(saved.position);
    if (saved.selection) editor.setSelection(saved.selection);
  } else if (saved.viewState) {
    editor.restoreViewState(saved.viewState);
  }
  editor.setScrollTop(saved.scrollTop);
  editor.setScrollLeft(saved.scrollLeft);
}

function revealEditorLineFocus(
  editor: MonacoEditorNamespace.IStandaloneCodeEditor,
  tab: FileEditorTab,
  lastAppliedFocusRef: { current: string | null },
  shouldFocus: boolean,
): boolean {
  const line = normalizeEditorLine(tab.focusLine);
  if (line == null) return false;
  const focusKey = editorLineFocusKey(tab);
  if (!focusKey || lastAppliedFocusRef.current === focusKey) return false;
  const model = editor.getModel();
  const lineCount = Math.max(1, model?.getLineCount() ?? 1);
  const targetLine = Math.min(Math.max(1, line), lineCount);
  const rawEndLine = normalizeEditorLine(tab.focusEndLine);
  const targetEndLine =
    rawEndLine != null && rawEndLine >= targetLine
      ? Math.min(rawEndLine, lineCount)
      : targetLine;

  if (tab.focusNonce != null || tab.focusColumn != null || targetEndLine > targetLine) {
    // 代码/行号区间跳转：光标落到目标起始行，并用平滑淡出的整行/区间高亮提示落点
    const col =
      tab.focusColumn && tab.focusColumn > 0
        ? tab.focusColumn
        : Math.max(1, model?.getLineFirstNonWhitespaceColumn(targetLine) ?? 1);
    editor.setPosition({ lineNumber: targetLine, column: col });
    const isRange = targetEndLine > targetLine;
    try {
      const flash = editor.createDecorationsCollection([
        {
          range: {
            startLineNumber: targetLine,
            startColumn: 1,
            endLineNumber: targetEndLine,
            endColumn: 1,
          },
          options: {
            isWholeLine: true,
            className: isRange ? "wise-jump-flash-range" : "wise-java-jump-flash-line",
          },
        },
      ]);
      window.setTimeout(() => {
        flash.clear();
      }, isRange ? 1800 : 1200);
    } catch {
      // 安全降级
    }
  } else {
    editor.setPosition({ lineNumber: targetLine, column: 1 });
    const lineMaxColumn = Math.max(1, model?.getLineMaxColumn(targetLine) ?? 1);
    editor.setSelection({
      startLineNumber: targetLine,
      startColumn: 1,
      endLineNumber: targetLine,
      endColumn: lineMaxColumn,
    });
  }
  if (targetEndLine > targetLine) {
    editor.revealRangeInCenter({
      startLineNumber: targetLine,
      startColumn: 1,
      endLineNumber: targetEndLine,
      endColumn: 1,
    });
  } else {
    editor.revealLineInCenter(targetLine);
  }
  if (shouldFocus) {
    editor.focus();
  }
  lastAppliedFocusRef.current = focusKey;
  return true;
}

function RepositoryFileEditorTabSurface({
  paneIndex = 0,
  tab,
  isActive,
  dark,
  repositoryPath,
  activeSessionId,
  onTabContentChange,
  onCloseTab,
  onReloadTab,
  keepAlive,
  mdPreviewRequested,
  onMdPreviewRequestedChange,
  canvasRequested: controlledCanvasRequested,
  onNavigateToFile,
  onOpenWebPage,
  onWebPreviewChange,
  onBranchCompareChange,
  onNavigateImageTab,
  onOpenRepositoryFile,
  onDiffNavigationStateChange,
  onDiffNavigationHandleChange,
  mdFindTrigger,
}: RepositoryFileEditorTabSurfaceProps) {
  const { skin } = useAppTheme();
  const viewStateKey = fileEditorViewStateKey({
    paneIndex,
    rootPath: tab.rootPath,
    relativePath: tab.relativePath,
  });
  const viewStateKeyRef = useRef(viewStateKey);
  viewStateKeyRef.current = viewStateKey;

  const monacoRef = useRef<typeof Monaco | null>(null);
  const editorRef = useRef<MonacoEditorNamespace.IStandaloneCodeEditor | null>(null);
  const mdPreviewHostRef = useRef<HTMLDivElement | null>(null);
  const mdPreviewRef = useRef<HTMLDivElement | null>(null);
  const lastAppliedFocusRef = useRef<string | null>(
    getFileEditorTabViewState(viewStateKey)?.monaco?.lastAppliedFocusKey ?? null,
  );
  const canRecordMonacoScrollRef = useRef(false);
  const monacoRestoreCancelRef = useRef<(() => void) | null>(null);
  const monacoMountGuardRef = useRef<IDisposable | null>(null);
  const contentInjectionCancelRef = useRef<(() => void) | null>(null);
  const lastInjectedContentVersionRef = useRef<number | null>(null);

  const contentLength = tab.content.length;
  const optionsBucket = monacoEditorOptionsBucket(contentLength);
  // medium+：defaultValue + contentVersion 注入；small 仍受控 value。
  const defaultValuePath = shouldUseMonacoDefaultValuePath(contentLength);
  const largeFile = optionsBucket === "large" || optionsBucket === "huge";
  const hugeFile = optionsBucket === "huge";
  const hugeFileRef = useRef(hugeFile);
  hugeFileRef.current = hugeFile;
  const baseLanguage = monacoLanguageFromRepositoryPath(tab.relativePath);
  // huge：plaintext 避免拉起 TS/JSON worker；large 保留语法着色。
  const language = resolveMonacoEditorLanguage(baseLanguage, contentLength);
  // 多 pane 下同 relativePath 但不同仓库的文件（典型：两屏各自打开 README.md）必须落到不同
  // Monaco model。@monaco-editor/react 按 `path` 取/建 model：若两屏 path 相同，会复用同一
  // model，导致两屏互相 setValue 覆盖内容（最后写者赢），且关闭一屏时 dispose 共享 model
  // 会让另一屏内容消失（tab 头还在）。非 TS 文件原先只用 relativePath 当 path，这里改成按
  // tab 自身 rootPath 哈希进 URI，保证 (rootPath, relativePath) 唯一。TS 分支保持原样
  // （已用 repositoryPath 走 monacoUriForRepositoryPath，且与 TS env 对齐）。
  const editorPath = isTypeScriptLikeRepositoryPath(tab.relativePath)
    ? monacoUriForRepositoryPath(tab.relativePath, repositoryPath)
    : monacoUriForRepositoryPath(tab.relativePath, tab.rootPath || repositoryPath);

  const isMdFile = useMemo(
    () => tab.relativePath.endsWith(".md") || tab.relativePath.endsWith(".mdx"),
    [tab.relativePath],
  );
  const isCanvasFile = isRepositoryCanvasPath(tab.relativePath);
  // HTML 是渲染整页，按钮文案用「预览」；Markdown / SVG 仍叫「画布」。
  const isHtmlCanvasFile = isHtmlCanvasPath(tab.relativePath);
  const modeToggleInTabBar = controlledCanvasRequested !== undefined;
  const [localCanvasRequested, setLocalCanvasRequestedState] = useState<boolean>(
    () => getFileEditorTabViewState(viewStateKey)?.canvasRequested ?? true,
  );
  useEffect(() => {
    if (modeToggleInTabBar) return;
    setLocalCanvasRequestedState(getFileEditorTabViewState(viewStateKey)?.canvasRequested ?? true);
  }, [viewStateKey, modeToggleInTabBar]);
  const setCanvasRequested = useCallback((value: boolean) => {
    setLocalCanvasRequestedState(value);
    updateFileEditorTabViewState(viewStateKeyRef.current, { canvasRequested: value });
  }, []);
  const canvasRequested = controlledCanvasRequested ?? localCanvasRequested;
  const canvasBlocked =
    contentLength >= (isHtmlCanvasFile ? HTML_CANVAS_PREVIEW_MAX_CHARS : MONACO_LARGE_FILE_CHAR_THRESHOLD);
  const canvasPreview = isCanvasFile && canvasRequested && !canvasBlocked;
  // 大文件全量 Markdown + rehypeRaw 会卡死主线程，禁止预览。
  const mdPreviewBlocked = isMdFile && contentLength >= MONACO_LARGE_FILE_CHAR_THRESHOLD;
  const mdPreview = !isCanvasFile && isMdFile && mdPreviewRequested && !mdPreviewBlocked;
  usePersistentDomScroll({
    elementRef: mdPreviewRef,
    enabled: mdPreview && isActive,
    read: () => getFileEditorTabViewState(viewStateKeyRef.current)?.mdPreview,
    write: (snapshot) => {
      updateFileEditorTabViewState(viewStateKeyRef.current, { mdPreview: snapshot });
    },
    deps: [viewStateKey, mdPreview, isActive],
  });
  // 预览态无 Monaco textarea：把焦点留在预览容器内，否则 ⌘W 的 panel.contains(target) 会失败。
  useEffect(() => {
    if (!mdPreview || !isActive) return;
    mdPreviewRef.current?.focus({ preventScroll: true });
  }, [mdPreview, isActive, tab.relativePath]);

  const handleMdPreviewMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest("a, button, input, textarea, select, .app-md-find-bar, [contenteditable='true'], [contenteditable='']")
    ) {
      return;
    }
    mdPreviewRef.current?.focus({ preventScroll: true });
  }, []);

  const mdPreviewFind = useMarkdownDocumentFind({
    contentRootRef: mdPreviewRef,
    scrollContainerRef: mdPreviewRef,
    scopeRef: mdPreviewHostRef,
    returnFocusRef: mdPreviewRef,
    enabled: mdPreview && isActive,
    contentKey: `${tab.relativePath}\0${tab.content}`,
    trigger: mdPreview && isActive ? mdFindTrigger : null,
  });

  const [monacoSurfaceReady, setMonacoSurfaceReady] = useState(true);
  const [monacoEditorSurface, setMonacoEditorSurface] = useState<{
    editor: MonacoEditorNamespace.IStandaloneCodeEditor;
    monaco: typeof Monaco;
  } | null>(null);

  // keep-alive：一旦被激活过即保留 Monaco 实例挂载，切换 tab 仅靠 CSS 显隐，
  // 不再随 isActive 销毁/重建编辑器。被 LRU 逐出（keepAlive 翻 false）时重置。
  const [everActivated, setEverActivated] = useState(false);
  useEffect(() => {
    if (isActive && !everActivated) {
      setEverActivated(true);
    }
  }, [isActive, everActivated]);

  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const tabRef = useRef(tab);
  tabRef.current = tab;

  const explorerGitStatus = useGitRepositoryExplorerStatus(repositoryPath ?? "");

  useMonacoGitModifiedLineDecorations({
    editor: isActive ? (monacoEditorSurface?.editor ?? null) : null,
    monaco: isActive ? (monacoEditorSurface?.monaco ?? null) : null,
    repositoryPath,
    relativePath: tab.relativePath,
    baselineContent: tab.originalContent,
    gitStatusRevision: explorerGitStatus.generation,
    enabled: Boolean(
      isActive &&
        tab.diffOriginal === undefined &&
        !tab.gitCommitSha &&
        !tab.gitCommitCompare &&
        // large/huge：全量 diffLines + getValue 会卡主线程，关闭 gutter。
        shouldEnableMonacoGitLineDecorations(
          Math.max(tab.content.length, tab.originalContent.length),
        ),
    ),
  });

  const hasCodeReviewFindings = useMonacoCodeReviewFindingDecorations({
    editor: isActive ? (monacoEditorSurface?.editor ?? null) : null,
    monaco: isActive ? (monacoEditorSurface?.monaco ?? null) : null,
    repositoryPath: tab.rootPath || repositoryPath,
    relativePath: tab.relativePath,
    enabled: Boolean(isActive && tab.diffOriginal === undefined),
  });

  // ── 行内 Git 追溯（改动人 / 时间 / 提交），GitLens 风格 ──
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
  const [blameCommitSha, setBlameCommitSha] = useState<string | null>(null);
  const blameRepoPath = tab.rootPath || repositoryPath || "";
  const blameEligible = Boolean(
    isActive &&
      tab.diffOriginal === undefined &&
      !tab.documentPreview &&
      !tab.imagePreview &&
      !tab.webPreview &&
      !tab.branchCompare &&
      !canvasPreview &&
      !mdPreview &&
      blameRepoPath &&
      // 与 gutter 装饰同阈值：medium+ 文件不做 blame，避免大文件 IPC 与逐行比对开销。
      shouldEnableMonacoGitLineDecorations(Math.max(tab.content.length, tab.originalContent.length)),
  );
  useMonacoGitBlameAnnotations({
    editor: blameEligible ? (monacoEditorSurface?.editor ?? null) : null,
    monaco: blameEligible ? (monacoEditorSurface?.monaco ?? null) : null,
    repositoryPath: blameRepoPath,
    relativePath: tab.relativePath,
    fileDirty: tab.content !== tab.originalContent,
    enabled: blameEligible && blameInlineEnabled,
    gitStatusRevision: explorerGitStatus.generation,
    onOpenCommit: setBlameCommitSha,
  });
  const blameGutterActive = blameEligible && blameGutterEnabled;
  useMonacoGitBlameGutter({
    editor: blameGutterActive ? (monacoEditorSurface?.editor ?? null) : null,
    monaco: blameGutterActive ? (monacoEditorSurface?.monaco ?? null) : null,
    repositoryPath: blameRepoPath,
    relativePath: tab.relativePath,
    enabled: blameGutterActive,
    gitStatusRevision: explorerGitStatus.generation,
    onOpenCommit: setBlameCommitSha,
  });

  /**
   * 编辑器选项：整列追溯开启时给装饰带预留宽度（浮层在那条带里画字）。
   * 宽度必须走 `options` 而不是 `editor.updateOptions`：@monaco-editor/react 每次
   * options 变化都会整体重放，命令式改宽度会被下一次重放覆盖。
   */
  const needsGlyphMargin = Boolean(
    hasCodeReviewFindings ||
      (tab.diffOriginal === undefined &&
        !largeFile &&
        (language === "java" || isFrontendSupportedPath(tab.relativePath))),
  );
  const editorOptions = useMemo(() => {
    const base = resolveWiseMonacoEditorOptionsFromLength(contentLength, tab.relativePath);
    return {
      ...base,
      ...(needsGlyphMargin ? { glyphMargin: true } : {}),
      ...(tab.readOnly ? { readOnly: true } : {}),
      ...(blameGutterActive ? { lineDecorationsWidth: MONACO_GIT_BLAME_GUTTER_WIDTH_PX } : {}),
    };
  }, [blameGutterActive, needsGlyphMargin, optionsBucket, tab.readOnly, tab.relativePath]);
  const handleBlameOpenCommitFile = useCallback(
    (path: string, options?: GitPanelOpenFileOptions) => {
      setBlameCommitSha(null);
      onOpenRepositoryFile?.(path, options);
    },
    [onOpenRepositoryFile],
  );
  useEffect(() => {
    if (!isActive) setBlameCommitSha(null);
  }, [isActive]);

  useEffect(() => {
    if (tab.diffOriginal !== undefined) {
      lastInjectedContentVersionRef.current = null;
      return;
    }
    if (!defaultValuePath) {
      // 小文件走受控 value，无需注入；同步标记避免越过阈值时漏注入。
      lastInjectedContentVersionRef.current = tab.contentVersion ?? 0;
      return;
    }
    const editor = editorRef.current;
    // 编辑器尚未挂载/被 keep-alive 驱逐：不推进 version，等实例可用后由本 effect
    // （依赖 monacoEditorSurface）补注入，避免外部刷新内容丢失。
    if (!editor) return;
    const version = tab.contentVersion ?? 0;
    if (version === lastInjectedContentVersionRef.current) return;
    lastInjectedContentVersionRef.current = version;
    // 读 tabRef：避免把 tab.content 列入依赖，防抖 flush 时反复 setValue。
    const content = tabRef.current.content;
    // huge 文件无 folding（folding:false、renderLineHighlight:none），saveViewState/restoreViewState
    // 会走全行索引重建（O(n)）。改用 cursor+scrollTop+selection 轻量快照注入完成后恢复，
    // 省 2 次 O(n) 扫描且不丢位置与选中范围（getSelection/setSelection 为 O(1)）。
    const view = hugeFile ? null : editor.saveViewState();
    const savedPosition = hugeFile ? editor.getPosition() : null;
    const savedScrollTop = hugeFile ? editor.getScrollTop() : null;
    const savedSelection = hugeFile ? editor.getSelection() : null;
    contentInjectionCancelRef.current?.();
    const injectTimeoutMs = resolveMonacoIdleDeferTimeoutMs(hugeFile ? 96 : 0);
    contentInjectionCancelRef.current = scheduleMonacoLargeFileContentInjection(
      editor,
      content,
      () => {
        if (hugeFile) {
          if (savedPosition) editor.setPosition(savedPosition);
          if (savedScrollTop) editor.setScrollTop(savedScrollTop);
          if (savedSelection) editor.setSelection(savedSelection);
        } else if (view) {
          editor.restoreViewState(view);
        }
      },
      injectTimeoutMs,
    );
  }, [defaultValuePath, hugeFile, tab.contentVersion, tab.diffOriginal, monacoEditorSurface]);

  useEffect(() => {
    // keep-alive：已挂载过的编辑器不再因内容长度变化重新 defer/卸载，
    // 避免隐藏 tab 内容增长越过 128KB 阈值时把已挂载编辑器卸载。
    if (everActivated) {
      setMonacoSurfaceReady(true);
      return;
    }
    if (tab.diffOriginal !== undefined) {
      setMonacoSurfaceReady(true);
      return;
    }
    if (!shouldDeferMonacoEditorMount(contentLength)) {
      setMonacoSurfaceReady(true);
      return;
    }
    setMonacoSurfaceReady(false);
    return runWhenIdle(() => setMonacoSurfaceReady(true), {
      timeoutMs: resolveMonacoIdleDeferTimeoutMs(hugeFile ? 96 : 24),
    });
  }, [everActivated, contentLength, hugeFile, tab.diffOriginal, tab.relativePath]);

  // TS 依赖图：仅在激活/换文件/外部 contentVersion 时同步，不跟每键 content。
  // 当前文件正文已由 Monaco model 持有；这里主要拉 import 依赖。
  useEffect(() => {
    if (!isActive || largeFile || tab.diffOriginal !== undefined) return;
    const monaco = monacoRef.current;
    if (!monaco || !repositoryPath || !isTypeScriptLikeRepositoryPath(tab.relativePath)) {
      return;
    }
    const cancel = runWhenIdle(
      () => {
        const current = tabRef.current;
        if (!shouldSyncMonacoTypeScriptDependencies(current.content)) return;
        void syncMonacoRepositoryTypeScriptModels({
          monaco,
          repositoryPath,
          sourceFiles: [{ relativePath: current.relativePath, content: current.content }],
        });
      },
      { timeoutMs: resolveMonacoIdleDeferTimeoutMs(1200) },
    );
    return cancel;
  }, [
    isActive,
    largeFile,
    repositoryPath,
    tab.relativePath,
    tab.contentVersion,
    tab.diffOriginal,
    monacoEditorSurface,
  ]);

  const persistMonacoSnapshot = useCallback((captureViewState: boolean) => {
    const editor = editorRef.current;
    if (!editor || !canRecordMonacoScrollRef.current) return;
    const dom = editor.getDomNode();
    let scrollTop = 0;
    let scrollLeft = 0;
    try {
      scrollTop = editor.getScrollTop();
      scrollLeft = editor.getScrollLeft();
    } catch {
      return;
    }
    // 隐藏态（display:none）且滚动为 0 时，不覆盖此前记录的有效位置。
    if ((!dom || dom.clientHeight === 0) && scrollTop === 0 && scrollLeft === 0) {
      return;
    }
    const isHuge = hugeFileRef.current;
    let viewState: MonacoEditorNamespace.ICodeEditorViewState | null | undefined;
    let position: Monaco.IPosition | null | undefined;
    let selection: Monaco.ISelection | null | undefined;
    if (captureViewState) {
      try {
        if (isHuge) {
          position = editor.getPosition();
          selection = editor.getSelection();
        } else {
          viewState = editor.saveViewState();
        }
      } catch {
        /* editor 可能已 dispose，仍保留 scrollTop/scrollLeft */
      }
    }
    updateFileEditorMonacoViewState(viewStateKeyRef.current, {
      scrollTop,
      scrollLeft,
      ...(captureViewState
        ? isHuge
          ? { position, selection }
          : { viewState }
        : {}),
      lastAppliedFocusKey: lastAppliedFocusRef.current,
    });
  }, []);

  // 在组件卸载、切走 tab、或切入画布/md 预览之前（Monaco dispose 前）采样完整视图快照。
  useLayoutEffect(
    () => () => {
      persistMonacoSnapshot(true);
    },
    [persistMonacoSnapshot, isActive, canvasPreview, mdPreview, viewStateKey],
  );

  // 切到画布或 md 预览时 Monaco 会被条件渲染卸载，重置 refs 防止持有已 dispose 的实例。
  useEffect(() => {
    if (!canvasPreview && !mdPreview) return;
    monacoRestoreCancelRef.current?.();
    monacoRestoreCancelRef.current = null;
    contentInjectionCancelRef.current?.();
    contentInjectionCancelRef.current = null;
    monacoMountGuardRef.current?.dispose();
    monacoMountGuardRef.current = null;
    canRecordMonacoScrollRef.current = false;
    editorRef.current = null;
    monacoRef.current = null;
    setMonacoEditorSurface(null);
  }, [canvasPreview, mdPreview]);

  useEffect(
    () => () => {
      monacoRestoreCancelRef.current?.();
      monacoRestoreCancelRef.current = null;
      canRecordMonacoScrollRef.current = false;
      contentInjectionCancelRef.current?.();
      contentInjectionCancelRef.current = null;
      monacoMountGuardRef.current?.dispose();
      monacoMountGuardRef.current = null;
    },
    [],
  );

  // keep-alive 驱逐：被 LRU 逐出（keepAlive 翻 false）时执行与卸载等价的清理，
  // 释放 trackpad/find guard、注入任务与编辑器引用，并重置 everActivated 以便
  // 重新激活时由 onMount 重建实例。注意清理职责从「isActive 翻 false」转移到
  // 「keepAlive 翻 false」——切 tab 不再卸载编辑器，故切走时不清理 refs。
  useEffect(() => {
    if (keepAlive || !everActivated) return;
    persistMonacoSnapshot(true);
    monacoRestoreCancelRef.current?.();
    monacoRestoreCancelRef.current = null;
    canRecordMonacoScrollRef.current = false;
    contentInjectionCancelRef.current?.();
    contentInjectionCancelRef.current = null;
    monacoMountGuardRef.current?.dispose();
    monacoMountGuardRef.current = null;
    // 显式 dispose Monaco editor 与其持有的 model，避免 keep-alive 驱逐后
    // TS worker / 模型 URI 注册表持续占用——切到消息视图（files pane 卸载）
    // 触发的 unmount 路径上同等清理由 React 卸载 cleanup 负责，此处专管
    // LRU 驱逐路径。
    const editor = editorRef.current;
    if (editor) {
      try {
        editor.getModel()?.dispose();
      } catch {
        /* model 可能与其它 pane 共享，不在此处强释放 */
      }
      try {
        editor.dispose();
      } catch {
        /* editor 已 dispose 忽略 */
      }
    }
    editorRef.current = null;
    monacoRef.current = null;
    lastInjectedContentVersionRef.current = null;
    setMonacoEditorSurface(null);
    setEverActivated(false);
  }, [keepAlive, everActivated, persistMonacoSnapshot]);

  // 用 ResizeObserver 替代 automaticLayout：仅在活跃 tab 且容器尺寸真正变化时
  // 调用 editor.layout()，避免每个实例持续轮询容器尺寸。
  useEffect(() => {
    if (!isActive) return;
    const editor = editorRef.current;
    if (!editor) return;
    const container = editor.getDomNode()?.parentElement;
    if (!container) return;
    let lastWidth = container.clientWidth;
    let lastHeight = container.clientHeight;
    const observer = new ResizeObserver(() => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (width !== lastWidth || height !== lastHeight) {
        lastWidth = width;
        lastHeight = height;
        editor.layout();
      }
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [isActive, monacoEditorSurface]);

  const handleMonacoMount = useCallback(
    (editor: MonacoEditorNamespace.IStandaloneCodeEditor, monaco: typeof Monaco) => {
      monacoMountGuardRef.current?.dispose();
      monacoRestoreCancelRef.current?.();
      monacoRestoreCancelRef.current = null;
      canRecordMonacoScrollRef.current = false;

      const savedSnapshot = getFileEditorTabViewState(viewStateKeyRef.current)?.monaco;
      lastAppliedFocusRef.current = savedSnapshot?.lastAppliedFocusKey ?? null;

      const trackpadGuard = installMonacoTrackpadSelectionGuard(editor);
      const scrollSub = editor.onDidScrollChange(() => {
        if (!canRecordMonacoScrollRef.current || !isActiveRef.current) return;
        const dom = editor.getDomNode();
        if (!dom || dom.clientHeight === 0) return;
        updateFileEditorMonacoViewState(viewStateKeyRef.current, {
          scrollTop: editor.getScrollTop(),
          scrollLeft: editor.getScrollLeft(),
          lastAppliedFocusKey: lastAppliedFocusRef.current,
        });
      });
      monacoMountGuardRef.current = {
        dispose: () => {
          scrollSub.dispose();
          trackpadGuard.dispose();
        },
      };
      editorRef.current = editor;
      monacoRef.current = monaco;
      setMonacoEditorSurface({ editor, monaco });
      // automaticLayout 已移除：挂载后立即 layout 一次以匹配容器尺寸，后续由 ResizeObserver 接管。
      editor.layout();
      // 用 tabRef.current 而非闭包 tab：本回调为 useCallback([]) 固定闭包，
      // 非活跃→活跃会重新挂载，需读取最新 tab（content 可能已被外部刷新更新）。
      const currentTab = tabRef.current;
      const isHuge = hugeFileRef.current;
      const applySavedOrReveal = () => {
        if (editorRef.current !== editor) return;
        editor.layout();
        const latestTab = tabRef.current;
        if (hasPendingEditorLineFocus(latestTab, lastAppliedFocusRef.current)) {
          if (revealEditorLineFocus(editor, latestTab, lastAppliedFocusRef, isActiveRef.current)) {
            updateFileEditorMonacoViewState(viewStateKeyRef.current, {
              scrollTop: editor.getScrollTop(),
              scrollLeft: editor.getScrollLeft(),
              lastAppliedFocusKey: lastAppliedFocusRef.current,
            });
          }
        } else if (savedSnapshot) {
          restoreMonacoSnapshot(editor, savedSnapshot, isHuge);
        }
        canRecordMonacoScrollRef.current = true;
      };
      if (shouldInjectMonacoContentAfterMount(currentTab.content.length)) {
        contentInjectionCancelRef.current?.();
        contentInjectionCancelRef.current = scheduleMonacoLargeFileContentInjection(
          editor,
          currentTab.content,
          () => {
            applySavedOrReveal();
            if (savedSnapshot && !hasPendingEditorLineFocus(tabRef.current, lastAppliedFocusRef.current)) {
              const frame = window.requestAnimationFrame(() => {
                monacoRestoreCancelRef.current = null;
                if (editorRef.current !== editor) return;
                editor.layout();
                editor.setScrollTop(savedSnapshot.scrollTop);
                editor.setScrollLeft(savedSnapshot.scrollLeft);
              });
              monacoRestoreCancelRef.current = () => window.cancelAnimationFrame(frame);
            }
          },
        );
        // huge 文件挂载已注入当前内容，标记 version 已同步，避免后续 effect 冗余注入。
        lastInjectedContentVersionRef.current = currentTab.contentVersion ?? 0;
        return;
      }
      const pendingFocus = hasPendingEditorLineFocus(currentTab, lastAppliedFocusRef.current);
      if (savedSnapshot && !pendingFocus) {
        // 内容已就绪：挂载首帧立即恢复，消除切回文件时先闪顶再跳回的闪烁。
        restoreMonacoSnapshot(editor, savedSnapshot, isHuge);
      }
      if (shouldUseMonacoDefaultValuePath(currentTab.content.length)) {
        // medium/large 挂载由 defaultValue 提供当前内容，标记 version 已同步，
        // 后续外部刷新（contentVersion 自增）再由注入 effect 接管。
        lastInjectedContentVersionRef.current = currentTab.contentVersion ?? 0;
        if (pendingFocus) {
          monacoRestoreCancelRef.current = runWhenIdle(
            () => {
              monacoRestoreCancelRef.current = null;
              applySavedOrReveal();
            },
            { timeoutMs: 400 },
          );
          return;
        }
      }
      const frame = window.requestAnimationFrame(() => {
        monacoRestoreCancelRef.current = null;
        applySavedOrReveal();
      });
      monacoRestoreCancelRef.current = () => window.cancelAnimationFrame(frame);
    },
    [],
  );

  useEffect(() => {
    if (!isActive || tabRef.current.diffOriginal !== undefined) return;
    const editor = editorRef.current;
    if (!editor) return;
    const syncFocusOrScroll = () => {
      if (editorRef.current !== editor) return;
      if (revealEditorLineFocus(editor, tabRef.current, lastAppliedFocusRef, true)) {
        updateFileEditorMonacoViewState(viewStateKeyRef.current, {
          scrollTop: editor.getScrollTop(),
          scrollLeft: editor.getScrollLeft(),
          lastAppliedFocusKey: lastAppliedFocusRef.current,
        });
        return;
      }
      // keep-alive 场景（切 tab 后切回）：WKWebView 在 display:none→flex 时可能归零滚动，
      // 此处用已记录位置复核兜底。
      if (!canRecordMonacoScrollRef.current) return;
      const saved = getFileEditorTabViewState(viewStateKeyRef.current)?.monaco;
      if (!saved) return;
      if (
        Math.abs(editor.getScrollTop() - saved.scrollTop) > 1 ||
        Math.abs(editor.getScrollLeft() - saved.scrollLeft) > 1
      ) {
        editor.setScrollTop(saved.scrollTop);
        editor.setScrollLeft(saved.scrollLeft);
      }
    };
    if (hugeFile) {
      // huge 文件 layout 与 reveal 拆两帧：首帧仅 layout，reveal 推到 idle 时窗，
      // 让主线程先消化 layout + 渲染首屏再滚到目标行（避免同帧 50-100ms 同步阻塞）。
      let revealCancel: (() => void) | undefined;
      const frame = window.requestAnimationFrame(() => {
        editor.layout();
        revealCancel = runWhenIdle(syncFocusOrScroll, { timeoutMs: 32 });
      });
      return () => {
        window.cancelAnimationFrame(frame);
        revealCancel?.();
      };
    }
    const frame = window.requestAnimationFrame(() => {
      editor.layout();
      syncFocusOrScroll();
    });
    return () => window.cancelAnimationFrame(frame);
    // 依赖不含 tab.content：仅在激活态切换、文件切换、聚焦行、diff 模式变化时
    // layout + reveal；否则每次按键编辑都会触发 editor.layout() 造成输入卡顿。
  }, [isActive, tab.relativePath, tab.focusLine, tab.focusEndLine, tab.focusNonce, tab.diffOriginal, hugeFile]);

  // ── Java IDEA 级语义高亮、按住 Cmd/Ctrl 悬停跳转、快速文档、装订线图标、历史回退、结构大纲与类搜索 ──
  const javaRepoPath = tab.rootPath || repositoryPath || "";
  const javaSupportActive = Boolean(
    isActive &&
      language === "java" &&
      !largeFile &&
      tab.diffOriginal === undefined &&
      !tab.documentPreview &&
      !tab.imagePreview &&
      !tab.webPreview &&
      !tab.branchCompare &&
      !canvasPreview &&
      !mdPreview,
  );
  const handleJavaNavigateToTarget = useCallback(
    (targetRelativePath: string, line?: number | null, column?: number | null) => {
      if (onOpenRepositoryFile) {
        onOpenRepositoryFile(targetRelativePath, {
          fileRootPath: javaRepoPath || undefined,
          line: line ?? null,
          column: column ?? null,
          focusNonce: Date.now() + Math.random(),
        });
        return;
      }
      onNavigateToFile?.(targetRelativePath);
    },
    [javaRepoPath, onNavigateToFile, onOpenRepositoryFile],
  );
  const {
    pickerState: javaNavPickerState,
    handlePickerSelect: handleJavaNavPickerSelect,
    closePicker: closeJavaNavPicker,
    quickPopupMode: javaQuickPopupMode,
    openQuickPopup: openJavaQuickPopup,
    closeQuickPopup: closeJavaQuickPopup,
    analysis: javaAnalysis,
    enclosingType: javaEnclosingType,
    enclosingMethod: javaEnclosingMethod,
    currentLine: javaCurrentLine,
    jumpToLocalLine: jumpToJavaLocalLine,
    jumpToRemoteFile: jumpToJavaRemoteFile,
    navigateBack: navigateJavaBack,
    navigateForward: navigateJavaForward,
  } = useMonacoJavaSupport({
    paneIndex,
    editor: javaSupportActive ? (monacoEditorSurface?.editor ?? null) : null,
    monaco: javaSupportActive ? (monacoEditorSurface?.monaco ?? null) : null,
    repositoryPath: javaRepoPath || null,
    relativePath: tab.relativePath,
    enabled: javaSupportActive,
    onNavigateToTarget: handleJavaNavigateToTarget,
  });

  // ── Vue / TSX / TS / JSX / JS VS Code & WebStorm 级语义高亮、无噪音 Cmd 悬停跳转、补全、大纲与面包屑 ──
  const frontendSupportActive = Boolean(
    isActive &&
      isFrontendSupportedPath(tab.relativePath) &&
      !largeFile &&
      tab.diffOriginal === undefined &&
      !tab.documentPreview &&
      !tab.imagePreview &&
      !tab.webPreview &&
      !tab.branchCompare &&
      !canvasPreview &&
      !mdPreview,
  );
  const {
    pickerState: frontendNavPickerState,
    handlePickerSelect: handleFrontendNavPickerSelect,
    closePicker: closeFrontendNavPicker,
    quickPopupMode: frontendQuickPopupMode,
    openQuickPopup: openFrontendQuickPopup,
    closeQuickPopup: closeFrontendQuickPopup,
    analysis: frontendAnalysis,
    enclosingBlock: frontendEnclosingBlock,
    enclosingDecl: frontendEnclosingDecl,
    currentLine: frontendCurrentLine,
    jumpToLocalLine: jumpToFrontendLocalLine,
    jumpToRemoteFile: jumpToFrontendRemoteFile,
    navigateBack: navigateFrontendBack,
    navigateForward: navigateFrontendForward,
  } = useMonacoFrontendSupport({
    paneIndex,
    editor: frontendSupportActive ? (monacoEditorSurface?.editor ?? null) : null,
    monaco: frontendSupportActive ? (monacoEditorSurface?.monaco ?? null) : null,
    repositoryPath: javaRepoPath || null,
    relativePath: tab.relativePath,
    enabled: frontendSupportActive,
    onNavigateToTarget: handleJavaNavigateToTarget,
  });

  // ── import/export 路径 Ctrl/Cmd+Click 导航（Java 与 Vue/TSX/TS 已分别由专用 hook 接管） ──
  useEffect(() => {
    if (
      !monacoEditorSurface ||
      tab.diffOriginal !== undefined ||
      !isActive ||
      javaSupportActive ||
      frontendSupportActive
    ) {
      return;
    }
    if (!repositoryPath || !onNavigateToFile) return;
    const { editor, monaco } = monacoEditorSurface;
    const disposable = registerImportNavigation(monaco, editor, {
      repositoryPath,
      fromRelativePath: tab.relativePath,
      onNavigate: onNavigateToFile,
    });
    return () => disposable.dispose();
  }, [
    monacoEditorSurface,
    repositoryPath,
    tab.relativePath,
    tab.diffOriginal,
    isActive,
    javaSupportActive,
    frontendSupportActive,
    onNavigateToFile,
  ]);

  if (tab.diffOriginal !== undefined) {
    return (
      <div
        className={`app-file-editor-tab-surface${isActive ? " app-file-editor-tab-surface--active" : ""}`}
        aria-hidden={!isActive}
      >
        {everActivated ? (
          <GitDiffMonacoPane
            isActive={isActive}
            repositoryPath={tab.rootPath || repositoryPath}
            relativePath={tab.relativePath}
            original={tab.diffOriginal}
            modified={tab.content}
            language={language}
            readOnly={
              tab.gitDiffSection === "staged" ||
              Boolean(tab.gitCommitSha) ||
              Boolean(tab.gitCommitCompare)
            }
            dark={dark}
            activeSessionId={activeSessionId}
            onModifiedChange={(next) => onTabContentChange(tab.relativePath, next)}
            viewStateKey={viewStateKey}
            focusLine={tab.focusLine}
            focusEndLine={tab.focusEndLine}
            focusNonce={tab.focusNonce}
            onDiffNavigationStateChange={onDiffNavigationStateChange}
            onDiffNavigationHandleChange={onDiffNavigationHandleChange}
          />
        ) : null}
      </div>
    );
  }

  // 文档预览 tab（PDF / Word / Excel）：只读渲染，与 Monaco/画布/Markdown 预览互斥。
  if (tab.documentPreview) {
    return (
      <div
        className={`app-file-editor-tab-surface${isActive ? " app-file-editor-tab-surface--active" : ""}`}
        aria-hidden={!isActive}
      >
        <div className="app-file-editor-monaco-wrap">
          {isActive ? (
            <RepositoryDocumentPreview
              payload={tab.documentPreview}
              relativePath={tab.relativePath}
              rootPath={tab.rootPath}
              onReload={() => onReloadTab(tab.relativePath)}
              viewStateKey={viewStateKey}
            />
          ) : null}
        </div>
      </div>
    );
  }

  // 图片预览 tab：在右侧面板内以只读标签页展示，支持缩放、旋转、同目录上下张切换与重新加载。
  if (tab.imagePreview) {
    const imageState = tab.imagePreview;
    const fileName = imageState.title?.trim() || tab.relativePath.split(/[\\/]/).pop() || tab.relativePath;
    const canNavigateSiblings = Boolean(
      !imageState.direct &&
        tab.rootPath &&
        imageState.siblingImages &&
        imageState.siblingImages.length > 1 &&
        onNavigateImageTab,
    );
    const canOpenExternal = Boolean(!imageState.direct && tab.rootPath);
    return (
      <div
        className={`app-file-editor-tab-surface${isActive ? " app-file-editor-tab-surface--active" : ""}`}
        aria-hidden={!isActive}
      >
        <div className="app-file-editor-monaco-wrap">
          <RepositoryImagePreview
            src={imageState.src}
            alt={fileName}
            currentIndex={imageState.currentIndex}
            totalCount={imageState.siblingImages?.length}
            loading={Boolean(imageState.loading)}
            error={imageState.error}
            variant="panel"
            isActive={isActive}
            downloadName={fileName}
            onPrev={canNavigateSiblings ? () => onNavigateImageTab?.(tab.relativePath, -1) : undefined}
            onNext={canNavigateSiblings ? () => onNavigateImageTab?.(tab.relativePath, 1) : undefined}
            onReload={!imageState.direct && tab.rootPath ? () => onReloadTab(tab.relativePath) : undefined}
            onOpenExternal={
              canOpenExternal
                ? () => {
                    const absolutePath = joinRepositoryAbsolutePath(tab.rootPath, tab.relativePath);
                    void openInFinder(absolutePath).catch((err) =>
                      message.error(`打开失败：${toUiErrorMessage(err)}`),
                    );
                  }
                : undefined
            }
          />
        </div>
      </div>
    );
  }

  // 网页预览 tab：原生子 webview 渲染远程页面，工具栏 + keep-alive 几何同步。
  if (tab.webPreview) {
    return (
      <div
        className={`app-file-editor-tab-surface${isActive ? " app-file-editor-tab-surface--active" : ""}`}
        aria-hidden={!isActive}
      >
        <WebPageTabSurface
          relativePath={tab.relativePath}
          state={tab.webPreview}
          isActive={isActive}
          onStateChange={onWebPreviewChange}
          onOpenUrl={onOpenWebPage}
          onCloseTab={onCloseTab}
        />
      </div>
    );
  }

  // 分支代码对比 tab：多文件 PR 风格分栏/单栏差异视图，常驻保活保留已选分支与已查看状态。
  if (tab.branchCompare) {
    return (
      <div
        className={`app-file-editor-tab-surface${isActive ? " app-file-editor-tab-surface--active" : ""}`}
        aria-hidden={!isActive}
      >
        <Suspense
          fallback={
            <div className="app-file-editor-loading">
              <Spin size="small" />
            </div>
          }
        >
          <LazyBranchCompareTabSurface
            relativePath={tab.relativePath}
            state={tab.branchCompare}
            isActive={isActive}
            onStateChange={onBranchCompareChange}
            onOpenRepositoryFile={onOpenRepositoryFile}
          />
        </Suspense>
      </div>
    );
  }

  const canvasModeToggle = (
    <div className="app-file-editor-md-toggle">
      <Button size="small" type={canvasPreview ? "primary" : "default"} icon={<EyeOutlined />}
        disabled={canvasBlocked}
        title={canvasBlocked ? "文件过大，请查看源码" : isHtmlCanvasFile ? "预览渲染后的页面（沙箱内运行，隔离于应用）" : undefined}
        onClick={() => setCanvasRequested(true)}>{isHtmlCanvasFile ? "预览" : "画布"}</Button>
      <Button title="源码" size="small" type={canvasPreview ? "default" : "primary"} icon={<EditOutlined />}
        onClick={() => setCanvasRequested(false)}>源码</Button>
    </div>
  );

  return (
    <div
      className={`app-file-editor-tab-surface${isActive ? " app-file-editor-tab-surface--active" : ""}`}
      aria-hidden={!isActive}
    >
      <div className="app-file-editor-monaco-wrap">
        {tab.externalDeleted ? (
          <div className="app-file-editor-external-banner app-file-editor-external-banner--deleted" role="alert">
            <WarningOutlined />
            <span className="app-file-editor-external-banner-text">
              文件已被外部删除，内容保留供复制。
            </span>
            <Button type="link" size="small" onClick={() => onCloseTab(tab.relativePath)}>
              关闭
            </Button>
          </div>
        ) : tab.externalChanged ? (
          <div className="app-file-editor-external-banner" role="alert">
            <WarningOutlined />
            <span className="app-file-editor-external-banner-text">
              文件已被外部修改，重新加载将覆盖当前未保存的修改。
            </span>
            <Button
              title="重新加载"
              type="link"
              size="small"
              icon={<ReloadOutlined />}
              onClick={() => onReloadTab(tab.relativePath)}
            >
              重新加载
            </Button>
          </div>
        ) : null}
        {isActive && !canvasPreview && !mdPreview ? (
          <MonacoSelectionChatToolbar
            editor={monacoEditorSurface?.editor ?? null}
            monaco={monacoEditorSurface?.monaco ?? null}
            relativePath={tab.relativePath}
            language={language}
            sessionId={activeSessionId}
          />
        ) : null}
        {javaSupportActive ? (
          <JavaEditorBreadcrumbBar
            paneIndex={paneIndex}
            relativePath={tab.relativePath}
            packageName={javaAnalysis?.packageName ?? null}
            enclosingType={javaEnclosingType}
            enclosingMethod={javaEnclosingMethod}
            onNavigateBack={navigateJavaBack}
            onNavigateForward={navigateJavaForward}
            onOpenStructure={() => openJavaQuickPopup("structure")}
            onOpenGoToClass={() => openJavaQuickPopup("go-to-class")}
          />
        ) : frontendSupportActive ? (
          <FrontendEditorBreadcrumbBar
            paneIndex={paneIndex}
            relativePath={tab.relativePath}
            enclosingBlock={frontendEnclosingBlock}
            enclosingDecl={frontendEnclosingDecl}
            onNavigateBack={navigateFrontendBack}
            onNavigateForward={navigateFrontendForward}
            onOpenStructure={() => openFrontendQuickPopup("structure")}
            onOpenGoToFile={() => openFrontendQuickPopup("go-to-file")}
          />
        ) : null}
        {javaSupportActive && javaNavPickerState ? (
          <MonacoJavaNavPicker
            state={javaNavPickerState}
            onSelect={handleJavaNavPickerSelect}
            onClose={closeJavaNavPicker}
          />
        ) : frontendSupportActive && frontendNavPickerState ? (
          <MonacoJavaNavPicker
            state={frontendNavPickerState}
            onSelect={handleFrontendNavPickerSelect}
            onClose={closeFrontendNavPicker}
          />
        ) : null}
        {javaSupportActive && javaQuickPopupMode ? (
          <MonacoJavaQuickPopup
            mode={javaQuickPopupMode}
            repositoryPath={javaRepoPath || null}
            relativePath={tab.relativePath}
            analysis={javaAnalysis}
            currentLine={javaCurrentLine}
            onSelectLocalLine={jumpToJavaLocalLine}
            onSelectRemoteFile={jumpToJavaRemoteFile}
            onClose={closeJavaQuickPopup}
          />
        ) : frontendSupportActive && frontendQuickPopupMode ? (
          <MonacoFrontendQuickPopup
            mode={frontendQuickPopupMode}
            repositoryPath={javaRepoPath || null}
            relativePath={tab.relativePath}
            analysis={frontendAnalysis}
            currentLine={frontendCurrentLine}
            onSelectLocalLine={jumpToFrontendLocalLine}
            onSelectRemoteFile={jumpToFrontendRemoteFile}
            onClose={closeFrontendQuickPopup}
          />
        ) : null}
        {!modeToggleInTabBar && isCanvasFile && isActive && !canvasPreview ? canvasModeToggle : null}
        {!modeToggleInTabBar && isMdFile && !isCanvasFile && isActive ? (
          <div className="app-file-editor-md-toggle">
            <Button
              title="编辑"
              type={mdPreview ? "default" : "primary"}
              size="small"
              icon={<EditOutlined />}
              onClick={() => onMdPreviewRequestedChange(false)}
            >
              编辑
            </Button>
            <Button
              type={mdPreview ? "primary" : "default"}
              size="small"
              icon={<EyeOutlined />}
              disabled={mdPreviewBlocked}
              title={mdPreviewBlocked ? "文件较大，预览已禁用" : undefined}
              onClick={() => {
                if (mdPreviewBlocked) return;
                onMdPreviewRequestedChange(true);
              }}
            >
              预览
            </Button>
          </div>
        ) : null}
        {mdPreviewBlocked && isActive && mdPreviewRequested ? (
          <div className="app-file-editor-external-banner" role="status">
            <WarningOutlined />
            <span className="app-file-editor-external-banner-text">
              文件较大，Markdown 预览已禁用，请使用编辑模式。
            </span>
          </div>
        ) : null}
        {canvasPreview ? (
          isActive ? (isCanvasDocumentPath(tab.relativePath)
            ? (
              <DocumentCanvasPreview
                toolbarStart={modeToggleInTabBar ? undefined : canvasModeToggle}
                chromeMode={modeToggleInTabBar ? "floating" : "toolbar"}
                showExpand={!modeToggleInTabBar}
                content={tab.content}
                path={tab.relativePath}
                root={tab.rootPath || repositoryPath || undefined}
                onNavigateToFile={onNavigateToFile}
                viewStateKey={viewStateKey}
                findTrigger={isActive ? mdFindTrigger : null}
              />
            )
            : (
              <RepositoryCanvasPreview
                toolbarStart={modeToggleInTabBar ? undefined : canvasModeToggle}
                chromeMode={modeToggleInTabBar ? "floating" : "toolbar"}
                showExpand={!modeToggleInTabBar}
                content={tab.content}
                path={tab.relativePath}
                root={tab.rootPath || repositoryPath || undefined}
                viewStateKey={viewStateKey}
              />
            )) : null
        ) : mdPreview && isActive ? (
          <div ref={mdPreviewHostRef} className="app-file-editor-md-preview-host">
            <MarkdownFindBar controller={mdPreviewFind} />
            <div
              title={`${tab.relativePath} 预览`}
              ref={mdPreviewRef}
              className="app-file-editor-md-preview"
              tabIndex={-1}
              role="document"
              aria-label={`${tab.relativePath} 预览`}
              onMouseDown={handleMdPreviewMouseDown}
            >
              <MarkdownFindFallbackOverlay rects={mdPreviewFind.fallbackRects} />
              <RepositoryMarkdownDocument
                source={tab.content}
                path={tab.relativePath}
                rootPath={tab.rootPath || repositoryPath || undefined}
                onNavigateToFile={onNavigateToFile}
                activeSessionId={activeSessionId}
              />
            </div>
          </div>
        ) : everActivated ? (
          !monacoSurfaceReady ? (
            <div className="app-file-editor-loading">
              <Spin size="small" tip="准备编辑器…" />
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="app-file-editor-loading">
                  <Spin size="small" />
                </div>
              }
            >
              <MonacoEditor
                key={`${tab.relativePath}:${language}`}
                className="app-file-editor-monaco"
                height="100%"
                path={editorPath}
                defaultLanguage={language}
                language={language}
                {...(hugeFile
                  ? { defaultValue: "" }
                  : defaultValuePath
                    ? { defaultValue: tab.content }
                    : { value: tab.content })}
                beforeMount={(monaco) => {
                  ensureWiseMonacoThemes(monaco);
                  ensureWiseMonacoVueLanguage(monaco);
                  configureWiseMonacoTypeScript(monaco);
                  // large/huge：跳过 tsconfig/types 扫描，显著缩短首开。
                  if (
                    repositoryPath &&
                    isTypeScriptLikeRepositoryPath(tab.relativePath) &&
                    shouldSyncMonacoTypeScriptDependencies(tab.content)
                  ) {
                    void ensureRepositoryTypeScriptEnvironment(monaco, repositoryPath);
                  }
                }}
                onMount={(editor, monaco) => {
                  handleMonacoMount(editor, monaco);
                }}
                onChange={(value) => onTabContentChange(tab.relativePath, value ?? "")}
                theme={wiseMonacoThemeName(dark, skin)}
                options={editorOptions}
                loading={
                  <div className="app-file-editor-loading">
                    <Spin size="small" />
                  </div>
                }
              />
            </Suspense>
          )
        ) : null}
      </div>
      {isActive && blameCommitSha !== null ? (
        <Suspense fallback={null}>
          <LazyGitBlameCommitModal
            repositoryPath={blameRepoPath}
            sha={blameCommitSha}
            onClose={() => setBlameCommitSha(null)}
            onOpenFile={onOpenRepositoryFile ? handleBlameOpenCommitFile : undefined}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

export const MemoRepositoryFileEditorTabSurface = memo(
  RepositoryFileEditorTabSurface,
  repositoryFileEditorTabSurfacePropsEqual,
);

/** 非 memo 导出，便于测试与局部直接引用。 */
export { RepositoryFileEditorTabSurface };
