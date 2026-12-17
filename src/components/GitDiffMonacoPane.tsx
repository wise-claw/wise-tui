import { lazyWithRetry } from "../utils/lazyWithRetry";
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Spin } from "antd";
import type * as Monaco from "monaco-editor";
import type { editor as MonacoEditorNamespace } from "monaco-editor";
import { configureWiseMonacoTypeScript } from "../services/monacoTypeScriptEnvironment";
import { installMonacoTrackpadSelectionGuard } from "../utils/monacoTrackpadSelectionGuard";
import { ensureWiseMonacoThemes, wiseMonacoThemeName } from "../utils/monacoTheme";
import { useAppTheme } from "../stores/appThemeStore";
import { ensureWiseMonacoVueLanguage } from "../utils/monacoVueLanguage";
import {
  maxMonacoContentLength,
  resolveDiffEditorMountContent,
  resolveMonacoChangeDebounceMs,
  resolveWiseMonacoEditorOptionsFromLength,
  shouldDebounceMonacoEditorContentChange,
  shouldDeferMonacoEditorMount,
  shouldRenderDiffSideBySide,
} from "../utils/monacoLargeFile";
import { scheduleMonacoLargeFileContentInjection } from "../utils/monacoLargeFileContentInjection";
import { runWhenIdle } from "../utils/deferIdle";
import { resolveMonacoIdleDeferTimeoutMs } from "../utils/uiWorkDefer";
import { useMonacoCodeReviewFindingDecorations } from "../hooks/useMonacoCodeReviewFindingDecorations";
import { MonacoSelectionChatToolbar } from "./MonacoSelectionChatToolbar";
import { loadMonacoEditorReact } from "../utils/preloadMonacoEditor";
import {
  getFileEditorTabViewState,
  updateFileEditorDiffViewState,
  type DiffViewSnapshot,
} from "../stores/fileEditorViewStateStore";
import {
  EMPTY_GIT_DIFF_NAVIGATION_STATE,
  extractDiffHunkAnchors,
  findActiveDiffHunkIndex,
  resolveDiffHunkJumpIndex,
  type GitDiffNavigationHandle,
  type GitDiffNavigationState,
} from "../utils/gitDiffNavigation";

const DiffEditor = lazyWithRetry(() =>
  loadMonacoEditorReact().then((m) => ({ default: m.DiffEditor })),
);

function restoreDiffScroll(
  diffEditor: MonacoEditorNamespace.IStandaloneDiffEditor,
  saved: DiffViewSnapshot,
): void {
  const originalEditor = diffEditor.getOriginalEditor();
  const modifiedEditor = diffEditor.getModifiedEditor();
  originalEditor.setScrollTop(saved.originalScrollTop);
  originalEditor.setScrollLeft(saved.originalScrollLeft);
  modifiedEditor.setScrollTop(saved.modifiedScrollTop);
  modifiedEditor.setScrollLeft(saved.modifiedScrollLeft);
}

interface Props {
  relativePath: string;
  /** 用于叠加 Code Review findings（改动侧）。 */
  repositoryPath?: string | null;
  original: string;
  modified: string;
  language: string;
  readOnly: boolean;
  dark: boolean;
  /** keep-alive 下编辑器常驻挂载，仅在活跃时才需要 layout。 */
  isActive: boolean;
  activeSessionId?: string | null;
  onModifiedChange: (value: string) => void;
  /** 文件编辑器标签页的持久化键；传入时在切离/重挂后恢复滚动位置。 */
  viewStateKey?: string;
  /** 可选聚焦行号（1-based），用于从编辑卡/对话直达 Diff 对应行。 */
  focusLine?: number | null;
  /** 可选聚焦结束行号（1-based）。 */
  focusEndLine?: number | null;
  /** 每次显式跳转递增/时间戳，确保重复跳到同一行也能再次定位与高亮。 */
  focusNonce?: number;
  /** Diff 变更块数量与当前命中的变更块索引变化回调（供顶栏上下切换使用）。 */
  onDiffNavigationStateChange?: (relativePath: string, state: GitDiffNavigationState) => void;
  /** 注册/注销当前 diff 编辑器的上下跳转控制器。 */
  onDiffNavigationHandleChange?: (relativePath: string, handle: GitDiffNavigationHandle | null) => void;
}

export function GitDiffMonacoPane({
  relativePath,
  repositoryPath = null,
  original,
  modified,
  language,
  readOnly,
  dark,
  isActive,
  activeSessionId = null,
  onModifiedChange,
  viewStateKey,
  focusLine = null,
  focusEndLine = null,
  focusNonce,
  onDiffNavigationStateChange,
  onDiffNavigationHandleChange,
}: Props) {
  const { skin } = useAppTheme();
  const modifiedListenerRef = useRef<{ dispose: () => void } | null>(null);
  const trackpadGuardRef = useRef<{ dispose: () => void } | null>(null);
  const contentInjectionCancelRef = useRef<(() => void) | null>(null);
  const scrollRestoreCancelRef = useRef<(() => void) | null>(null);
  const diffEditorRef = useRef<MonacoEditorNamespace.IStandaloneDiffEditor | null>(null);
  const modifiedChangeTimerRef = useRef<number | null>(null);
  const canRecordScrollRef = useRef(false);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const viewStateKeyRef = useRef(viewStateKey);
  viewStateKeyRef.current = viewStateKey;
  const onModifiedChangeRef = useRef(onModifiedChange);
  onModifiedChangeRef.current = onModifiedChange;
  const onDiffNavigationStateChangeRef = useRef(onDiffNavigationStateChange);
  onDiffNavigationStateChangeRef.current = onDiffNavigationStateChange;
  const onDiffNavigationHandleChangeRef = useRef(onDiffNavigationHandleChange);
  onDiffNavigationHandleChangeRef.current = onDiffNavigationHandleChange;
  const relativePathRef = useRef(relativePath);
  relativePathRef.current = relativePath;
  const lastHunkIndexRef = useRef(-1);
  const lastReportedNavStateRef = useRef<GitDiffNavigationState>(EMPTY_GIT_DIFF_NAVIGATION_STATE);
  const originalRef = useRef(original);
  const modifiedRef = useRef(modified);
  originalRef.current = original;
  modifiedRef.current = modified;
  const lastAppliedDiffFocusKeyRef = useRef<string | null>(null);
  const focusLineRef = useRef(focusLine);
  focusLineRef.current = focusLine;
  const focusEndLineRef = useRef(focusEndLine);
  focusEndLineRef.current = focusEndLine;
  const focusNonceRef = useRef(focusNonce);
  focusNonceRef.current = focusNonce;

  const revealDiffLineFocus = () => {
    const diffEditor = diffEditorRef.current;
    const rawLine = focusLineRef.current;
    if (!diffEditor || typeof rawLine !== "number" || !Number.isFinite(rawLine) || rawLine <= 0) {
      return;
    }
    const line = Math.floor(rawLine);
    const rawEnd = focusEndLineRef.current;
    const endLine =
      typeof rawEnd === "number" && Number.isFinite(rawEnd) && rawEnd >= line
        ? Math.floor(rawEnd)
        : line;
    const focusKey = `${relativePathRef.current}:${line}-${endLine}#${focusNonceRef.current ?? ""}`;
    if (lastAppliedDiffFocusKeyRef.current === focusKey) return;
    const modifiedEditor = diffEditor.getModifiedEditor();
    const model = modifiedEditor.getModel();
    const lineCount = Math.max(1, model?.getLineCount() ?? 1);
    const targetLine = Math.min(Math.max(1, line), lineCount);
    const targetEndLine = Math.min(Math.max(targetLine, endLine), lineCount);
    modifiedEditor.setPosition({ lineNumber: targetLine, column: 1 });
    if (targetEndLine > targetLine) {
      modifiedEditor.revealRangeInCenter({
        startLineNumber: targetLine,
        startColumn: 1,
        endLineNumber: targetEndLine,
        endColumn: 1,
      });
    } else {
      modifiedEditor.revealLineInCenter(targetLine);
    }
    try {
      const flash = modifiedEditor.createDecorationsCollection([
        {
          range: {
            startLineNumber: targetLine,
            startColumn: 1,
            endLineNumber: targetEndLine,
            endColumn: 1,
          },
          options: {
            isWholeLine: true,
            className: targetEndLine > targetLine ? "wise-jump-flash-range" : "wise-java-jump-flash-line",
          },
        },
      ]);
      window.setTimeout(() => {
        flash.clear();
      }, targetEndLine > targetLine ? 1800 : 1200);
    } catch {
      // 安全降级
    }
    lastAppliedDiffFocusKeyRef.current = focusKey;
  };

  useEffect(() => {
    if (!isActive || focusLine == null) return;
    const frame = window.requestAnimationFrame(() => {
      revealDiffLineFocus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isActive, relativePath, focusLine, focusEndLine, focusNonce]);

  const debounceDiffChange =
    shouldDebounceMonacoEditorContentChange(modified.length) ||
    shouldDebounceMonacoEditorContentChange(original.length);
  const debounceDiffChangeRef = useRef(debounceDiffChange);
  debounceDiffChangeRef.current = debounceDiffChange;
  const [monacoApi, setMonacoApi] = useState<typeof Monaco | null>(null);
  const [diffEditors, setDiffEditors] = useState<{
    original: MonacoEditorNamespace.IStandaloneCodeEditor;
    modified: MonacoEditorNamespace.IStandaloneCodeEditor;
  } | null>(null);
  const diffEditorList = useMemo(
    () => (diffEditors ? [diffEditors.original, diffEditors.modified] : []),
    [diffEditors],
  );

  const diffContentLength = maxMonacoContentLength(original, modified);
  const mountContent = resolveDiffEditorMountContent({
    original,
    modified,
    contentLength: diffContentLength,
  });
  // medium/large：按 path/readOnly 快照冻结受控 props，避免 onChange→父重渲→DiffEditor 再 setValue。
  // inject/controlled 不读此快照（inject 传空；controlled 跟 live props）。
  const frozenContentRef = useRef({
    relativePath,
    readOnly,
    original,
    modified,
  });
  if (
    frozenContentRef.current.relativePath !== relativePath ||
    frozenContentRef.current.readOnly !== readOnly
  ) {
    frozenContentRef.current = { relativePath, readOnly, original, modified };
  }
  const editorOriginal =
    mountContent.strategy === "inject"
      ? ""
      : mountContent.strategy === "frozen"
        ? frozenContentRef.current.original
        : original;
  const editorModified =
    mountContent.strategy === "inject"
      ? ""
      : mountContent.strategy === "frozen"
        ? frozenContentRef.current.modified
        : modified;
  const hasCodeReviewFindings = useMonacoCodeReviewFindingDecorations({
    editor: isActive ? (diffEditors?.modified ?? null) : null,
    monaco: isActive ? monacoApi : null,
    repositoryPath,
    relativePath,
    enabled: Boolean(isActive && repositoryPath),
  });
  const renderSideBySide = shouldRenderDiffSideBySide(diffContentLength);
  const diffEditorOptions = useMemo(() => {
    const base = resolveWiseMonacoEditorOptionsFromLength(diffContentLength, relativePath);
    return hasCodeReviewFindings ? { ...base, glyphMargin: true } : base;
  }, [diffContentLength, hasCodeReviewFindings, relativePath]);
  const [surfaceReady, setSurfaceReady] = useState(
    () => !shouldDeferMonacoEditorMount(diffContentLength),
  );

  useEffect(() => {
    if (!shouldDeferMonacoEditorMount(diffContentLength)) {
      setSurfaceReady(true);
      return;
    }
    setSurfaceReady(false);
    return runWhenIdle(() => setSurfaceReady(true), {
      timeoutMs: resolveMonacoIdleDeferTimeoutMs(48),
    });
  }, [diffContentLength, relativePath]);

  const persistDiffScroll = () => {
    const key = viewStateKeyRef.current;
    const diffEditor = diffEditorRef.current;
    if (!key || !diffEditor || !canRecordScrollRef.current) return;
    const container = diffEditor.getContainerDomNode();
    const originalEditor = diffEditor.getOriginalEditor();
    const modifiedEditor = diffEditor.getModifiedEditor();
    const originalScrollTop = originalEditor.getScrollTop();
    const originalScrollLeft = originalEditor.getScrollLeft();
    const modifiedScrollTop = modifiedEditor.getScrollTop();
    const modifiedScrollLeft = modifiedEditor.getScrollLeft();
    if (
      (!container || container.clientHeight === 0) &&
      originalScrollTop === 0 &&
      originalScrollLeft === 0 &&
      modifiedScrollTop === 0 &&
      modifiedScrollLeft === 0
    ) {
      return;
    }
    updateFileEditorDiffViewState(key, {
      originalScrollTop,
      originalScrollLeft,
      modifiedScrollTop,
      modifiedScrollLeft,
    });
  };

  useLayoutEffect(
    () => () => {
      persistDiffScroll();
    },
    [relativePath, isActive],
  );

  useEffect(() => {
    setDiffEditors(null);
    return () => {
      persistDiffScroll();
      canRecordScrollRef.current = false;
      lastHunkIndexRef.current = -1;
      lastReportedNavStateRef.current = EMPTY_GIT_DIFF_NAVIGATION_STATE;
      onDiffNavigationHandleChangeRef.current?.(relativePath, null);
      scrollRestoreCancelRef.current?.();
      scrollRestoreCancelRef.current = null;
      if (modifiedChangeTimerRef.current != null) {
        window.clearTimeout(modifiedChangeTimerRef.current);
        modifiedChangeTimerRef.current = null;
      }
      contentInjectionCancelRef.current?.();
      contentInjectionCancelRef.current = null;
      modifiedListenerRef.current?.dispose();
      modifiedListenerRef.current = null;
      trackpadGuardRef.current?.dispose();
      trackpadGuardRef.current = null;
      // 切到消息视图或 tab 关闭/重打开时 panels 容器 unmount，DiffEditor 与其
      // 持有的 original/modified model 必须显式 dispose，否则会持续占用 TS
      // worker / 模型 URI 注册表，跨多次会话累积。
      const diffEditor = diffEditorRef.current;
      if (diffEditor) {
        try {
          diffEditor.getOriginalEditor().getModel()?.dispose();
        } catch {
          /* model 可能已被共享引用，本组件 dispose 时不能动；忽略 */
        }
        try {
          diffEditor.getModifiedEditor().getModel()?.dispose();
        } catch {
          /* 同上 */
        }
        diffEditor.dispose();
      }
      diffEditorRef.current = null;
    };
  }, [relativePath]);

  // 用 ResizeObserver 替代 automaticLayout：仅在容器尺寸真正变化时调用 diffEditor.layout()。
  useEffect(() => {
    const diffEditor = diffEditorRef.current;
    if (!diffEditor) return;
    const container = diffEditor.getContainerDomNode()?.parentElement;
    if (!container) return;
    let lastWidth = container.clientWidth;
    let lastHeight = container.clientHeight;
    const observer = new ResizeObserver(() => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (width !== lastWidth || height !== lastHeight) {
        lastWidth = width;
        lastHeight = height;
        diffEditor.layout();
      }
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [diffEditors]);

  // keep-alive：diff 编辑器常驻挂载，切回活跃态时 display:none→flex，需在下一帧
  // 显式 layout（双栏布局对尺寸更敏感），与普通编辑器的切回兜底对齐。
  useEffect(() => {
    if (!isActive) return;
    const diffEditor = diffEditorRef.current;
    if (!diffEditor) return;
    const frame = window.requestAnimationFrame(() => {
      diffEditor.layout();
      const key = viewStateKeyRef.current;
      const saved = key ? getFileEditorTabViewState(key)?.diff : undefined;
      if (saved && canRecordScrollRef.current) {
        restoreDiffScroll(diffEditor, saved);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isActive]);

  return (
    <Suspense
      fallback={
        <div className="app-file-editor-loading">
          <Spin size="small" />
        </div>
      }
    >
      {!surfaceReady ? (
        <div className="app-file-editor-loading">
          <Spin size="small" tip="准备 diff 编辑器…" />
        </div>
      ) : (
        <>
          <MonacoSelectionChatToolbar
            editors={diffEditorList}
            monaco={monacoApi}
            relativePath={relativePath}
            language={language}
            sessionId={activeSessionId}
          />
          <DiffEditor
            key={`${relativePath}:${readOnly ? "ro" : "rw"}`}
            height="100%"
            className="app-file-editor-monaco app-file-editor-monaco--diff"
            theme={wiseMonacoThemeName(dark, skin)}
            original={editorOriginal}
            modified={editorModified}
            language={language}
            originalModelPath={`wise-diff-left:${relativePath}`}
            modifiedModelPath={`wise-diff-right:${relativePath}`}
            beforeMount={(monaco) => {
              ensureWiseMonacoThemes(monaco);
              ensureWiseMonacoVueLanguage(monaco);
              setMonacoApi(monaco);
              configureWiseMonacoTypeScript(monaco);
            }}
            onMount={(diffEditor) => {
              modifiedListenerRef.current?.dispose();
              modifiedListenerRef.current = null;
              trackpadGuardRef.current?.dispose();
              contentInjectionCancelRef.current?.();
              contentInjectionCancelRef.current = null;
              scrollRestoreCancelRef.current?.();
              scrollRestoreCancelRef.current = null;
              canRecordScrollRef.current = false;
              diffEditorRef.current = diffEditor;
              const originalEditor = diffEditor.getOriginalEditor();
              const modifiedEditor = diffEditor.getModifiedEditor();
              setDiffEditors({ original: originalEditor, modified: modifiedEditor });
              const recordDiffScroll = () => {
                if (!canRecordScrollRef.current || !isActiveRef.current) return;
                const key = viewStateKeyRef.current;
                if (!key) return;
                const container = diffEditor.getContainerDomNode();
                if (!container || container.clientHeight === 0) return;
                updateFileEditorDiffViewState(key, {
                  originalScrollTop: originalEditor.getScrollTop(),
                  originalScrollLeft: originalEditor.getScrollLeft(),
                  modifiedScrollTop: modifiedEditor.getScrollTop(),
                  modifiedScrollLeft: modifiedEditor.getScrollLeft(),
                });
              };
              const syncDiffNavigationState = () => {
                if (diffEditorRef.current !== diffEditor) return;
                const hunks = extractDiffHunkAnchors(diffEditor.getLineChanges());
                const currentLine = modifiedEditor.getPosition()?.lineNumber ?? 1;
                const currentIndex = findActiveDiffHunkIndex(
                  hunks,
                  currentLine,
                  lastHunkIndexRef.current,
                );
                lastHunkIndexRef.current = currentIndex;
                const next: GitDiffNavigationState = { currentIndex, total: hunks.length };
                const prev = lastReportedNavStateRef.current;
                if (prev.currentIndex === next.currentIndex && prev.total === next.total) {
                  return;
                }
                lastReportedNavStateRef.current = next;
                onDiffNavigationStateChangeRef.current?.(relativePathRef.current, next);
              };
              const jumpToDiff = (direction: "previous" | "next") => {
                if (diffEditorRef.current !== diffEditor) return;
                const hunks = extractDiffHunkAnchors(diffEditor.getLineChanges());
                if (hunks.length === 0) {
                  diffEditor.goToDiff(direction);
                  return;
                }
                const currentLine = modifiedEditor.getPosition()?.lineNumber ?? 1;
                const targetIndex = resolveDiffHunkJumpIndex(
                  hunks,
                  currentLine,
                  direction,
                  lastHunkIndexRef.current,
                );
                if (targetIndex < 0) return;
                lastHunkIndexRef.current = targetIndex;
                const target = hunks[targetIndex];
                modifiedEditor.setPosition({ lineNumber: target.startLine, column: 1 });
                modifiedEditor.revealLineInCenter(target.startLine);
                modifiedEditor.focus();
                const next: GitDiffNavigationState = {
                  currentIndex: targetIndex,
                  total: hunks.length,
                };
                lastReportedNavStateRef.current = next;
                onDiffNavigationStateChangeRef.current?.(relativePathRef.current, next);
              };
              onDiffNavigationHandleChangeRef.current?.(relativePathRef.current, {
                goToPrevious: () => jumpToDiff("previous"),
                goToNext: () => jumpToDiff("next"),
              });
              const guards = [
                installMonacoTrackpadSelectionGuard(originalEditor),
                installMonacoTrackpadSelectionGuard(modifiedEditor),
                originalEditor.onDidScrollChange(recordDiffScroll),
                modifiedEditor.onDidScrollChange(recordDiffScroll),
                diffEditor.onDidUpdateDiff(syncDiffNavigationState),
                modifiedEditor.onDidChangeCursorPosition(syncDiffNavigationState),
              ];
              syncDiffNavigationState();
              trackpadGuardRef.current = {
                dispose: () => {
                  for (const guard of guards) {
                    guard.dispose();
                  }
                },
              };

              const savedDiff = viewStateKeyRef.current
                ? getFileEditorTabViewState(viewStateKeyRef.current)?.diff
                : undefined;
              const finalizeRestore = () => {
                if (diffEditorRef.current !== diffEditor) return;
                diffEditor.layout();
                if (savedDiff) {
                  restoreDiffScroll(diffEditor, savedDiff);
                }
                const frame = window.requestAnimationFrame(() => {
                  scrollRestoreCancelRef.current = null;
                  if (diffEditorRef.current !== diffEditor) return;
                  diffEditor.layout();
                  if (focusLineRef.current != null) {
                    revealDiffLineFocus();
                  } else if (savedDiff) {
                    restoreDiffScroll(diffEditor, savedDiff);
                  }
                  canRecordScrollRef.current = true;
                });
                scrollRestoreCancelRef.current = () => window.cancelAnimationFrame(frame);
              };

              if (mountContent.injectAfterMount) {
                const left = originalRef.current;
                const right = modifiedRef.current;
                const cancelLeft = scheduleMonacoLargeFileContentInjection(
                  originalEditor,
                  left,
                  undefined,
                  resolveMonacoIdleDeferTimeoutMs(96),
                );
                const cancelRight = scheduleMonacoLargeFileContentInjection(
                  modifiedEditor,
                  right,
                  () => {
                    finalizeRestore();
                  },
                  resolveMonacoIdleDeferTimeoutMs(96),
                );
                contentInjectionCancelRef.current = () => {
                  cancelLeft();
                  cancelRight();
                };
              } else {
                // automaticLayout 已移除：非 inject（受控/frozen）路径挂载后立即 layout 一次，
                // 后续由 ResizeObserver 接管。inject（huge）路径内容为空串挂载，立即 layout
                // 无意义，统一由右侧注入 onReady（两侧都 setValue 完）单次 layout，避免两次
                // 全量 diff 计算。
                finalizeRestore();
              }

              if (!readOnly) {
                // large/huge：getValue() 全量拷贝进 React 成本高，与普通编辑器共用防抖。
                const flushModified = () => {
                  onModifiedChangeRef.current(modifiedEditor.getValue());
                };
                modifiedListenerRef.current = modifiedEditor.onDidChangeModelContent(() => {
                  if (!debounceDiffChangeRef.current) {
                    flushModified();
                    return;
                  }
                  if (modifiedChangeTimerRef.current != null) {
                    window.clearTimeout(modifiedChangeTimerRef.current);
                  }
                  modifiedChangeTimerRef.current = window.setTimeout(() => {
                    modifiedChangeTimerRef.current = null;
                    flushModified();
                  }, resolveMonacoChangeDebounceMs(diffContentLength));
                });
              }
            }}
            options={{
              ...diffEditorOptions,
              readOnly,
              // large/huge 双栏 Diff 内存与布局开销过高，降级为 inline。
              renderSideBySide,
            }}
          />
        </>
      )}
    </Suspense>
  );
}
