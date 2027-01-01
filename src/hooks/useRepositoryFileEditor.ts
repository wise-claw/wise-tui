import { useCallback, useEffect, useMemo, useRef, useState, startTransition, type MouseEvent } from "react";
import DOMPurify from "dompurify";
import { message, Modal } from "antd";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { GitPanelOpenFileOptions } from "../components/GitPanel/types";
import { clearGitShowRevisionCache, gitShowRevisionForEditor } from "../services/git";
import {
  classifyEditorFileReadError,
  editorDiskStatUnchanged,
  isEditorFileTooLargeError,
  readProjectRelativeFileBase64,
  readProjectRelativeFileForEditor,
  statProjectRelativeFile,
  writeProjectRelativeFile,
  type ProjectRelativeFileStat,
} from "../services/projectRelativeFiles";
import { base64ToArrayBuffer, joinRepositoryAbsolutePath } from "../utils/repositoryPreviewBinary";
import {
  buildRepositoryDocumentPayload,
  isRepositoryDocumentPreviewPath,
  type RepositoryDocumentPayload,
} from "../utils/repositoryDocumentPreview";
import { openInFinder } from "../services/repository";
import { listRepositoryExplorerChildren } from "../services/repositoryFiles";
import {
  extractSiblingImagePaths,
  getParentDirectoryFromRelativePath,
  isAudioFilePath,
  isInlineVideoFilePath,
  mediaMimeType,
  isDocxFilePath,
  isImageFilePath,
  isLegacyDocFilePath,
  isPdfFilePath,
  isRepositoryBinaryPreviewPath,
  isRepositoryExternalDefaultAppPath,
  mimeTypeForImagePath,
  resolveNextImageIndex,
  shouldOpenRepositoryFileInMonaco,
  type RepositoryBinaryPreviewState,
  type RepositoryImageTabState,
} from "../utils/repositoryFilePreview";
import { toUiErrorMessage } from "../utils/appErrorMessage";
import {
  clearFileEditorTabViewState,
  fileEditorViewStateKey,
} from "../stores/fileEditorViewStateStore";
import {
  isEditorFileContentTooLarge,
  isMonacoHugeFileContent,
  isMonacoLargeFileContent,
  resolveMonacoChangeDebounceMs,
  shouldDebounceMonacoEditorContentChange,
} from "../utils/monacoLargeFile";
import { safeUnlisten } from "../utils/safeTauriUnlisten";
import { startAdaptiveInterval } from "../utils/adaptivePoll";
import { isCurrentPrimaryMainWorkspaceWindowSync } from "../services/mainWindow";
import { subscribeWindowMemoryReclaim } from "../services/windowMemoryReclaimer";
import { setRepositoryEditorDirtyPaths } from "../stores/repositoryEditorDirtyPathsStore";
import { requestPaneCenterView } from "../stores/paneCenterViewControlStore";
import { refreshGitRepositoryUi } from "../services/gitRepositoryUiRefresh";
import { invalidateJavaWorkspaceIndex } from "../services/javaWorkspaceIndex";
import { clearJavaNavigationFileCache } from "../services/monacoJavaNavigation";
import {
  loadMarkdownDefaultOpenModeFromStore,
  WISE_MARKDOWN_DEFAULT_OPEN_MODE_CHANGED,
  type MarkdownDefaultOpenMode,
} from "../services/wiseDefaultConfigStore";
import {
  createWebPreviewNewTabUrl,
  createWebPreviewTabId,
  isWebPreviewBlankUrl,
  isWebPreviewUrl,
  normalizeWebPreviewInput,
  WEB_PREVIEW_ZOOM_DEFAULT,
  type WebPreviewTabState,
} from "../utils/webPreviewUrl";
import {
  destroyWebPreview,
  reloadWebPreview,
} from "../services/webPreviewRuntime";
import {
  createBranchCompareTabPath,
  isBranchCompareTabPath,
  readRememberedBranchCompareSelection,
  writeRememberedBranchCompareSelection,
  type BranchCompareDiffMode,
  type BranchCompareTabState,
} from "../utils/branchCompareTab";

/** 外部变更触发磁盘重读的合并节流间隔（毫秒）。git-changed、窗口聚焦、轮询共用。 */
const EDITOR_EXTERNAL_REFRESH_THROTTLE_MS = 300;

/**
 * 前台轮询兜底间隔（毫秒）。watcher 仅由 Git 面板启动，面板未挂载时无 git-changed
 * 事件；窗口持续聚焦在前台也不会触发 focus 兜底。故在编辑器可见且页面可见时低频
 * 轮询，确保外部修改（含多仓库、子工作区 tab）最终被刷新。
 */
const EDITOR_FOREGROUND_POLL_MS = 4000;
/** 离开 large+ tab 后延迟释放正文，避免快速来回切换时反复重读。 */
const EDITOR_LARGE_CONTENT_RELEASE_DELAY_MS = 500;
const EMPTY_TABS: FileEditorTab[] = [];
const EMPTY_RELEASED_CONTENT = "";

/**
 * Tauri IPC 桥是否可用。内联在本文件，避免 HMR 时新增 named import 未就绪
 * 导致 WKWebView「Can't find variable」。不依赖 `@tauri-apps/api` 的 isTauri()。
 */
function isEditorTauriIpcAlive(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !==
      "undefined"
  );
}

export interface FileEditorTab {
  relativePath: string;
  rootPath: string;
  content: string;
  originalContent: string;
  loading: boolean;
  /** 外部只读预览标记（如仓库外 / `~/.wise` 产物文件），Monaco 禁止写入。 */
  readOnly?: boolean;
  focusLine?: number | null;
  focusEndLine?: number | null;
  focusColumn?: number | null;
  focusNonce?: number;
  /** Displayed with Monaco diff when present. */
  diffOriginal?: string;
  /** Git changes source; staged diffs are read-only. */
  gitDiffSection?: "staged" | "unstaged";
  /** Historical commit diff; read-only. */
  gitCommitSha?: string;
  /** Compare two commits; read-only. */
  gitCommitCompare?: { baseSha: string; headSha: string };
  /** 文件被外部修改且当前 tab 有未保存修改；等待用户确认是否覆盖。 */
  externalChanged?: boolean;
  /** 文件被外部删除；保留内容供复制，提示用户关闭。 */
  externalDeleted?: boolean;
  /** 外部内容替换计数；自增时驱动大文件（非受控）编辑器重新注入内容。 */
  contentVersion?: number;
  /** 打开/刷新时记录的磁盘指纹，供轮询先比 mtime/size 再决定是否全文重读。 */
  diskStat?: ProjectRelativeFileStat;
  /**
   * 非活跃 large+ 且干净时释放 content/originalContent 以省内存。
   * 再次激活时按 diskStat/路径重读；为 true 时正文为空串不代表文件为空。
   */
  contentReleased?: boolean;
  /**
   * 文档预览标签页（PDF / Word / Excel）：内容以渲染数据形式持有，
   * 不走 Monaco、不可编辑、不参与磁盘刷新与保存（产物重新生成后点「重新加载」重取）。
   */
  documentPreview?: RepositoryDocumentPayload;
  /**
   * 图片预览标签页：在右侧文件面板内以标签页展示（与内置浏览器一致），
   * 支持缩放、旋转、同目录上下张切换与重新加载；只读、不参与保存与磁盘正文对比。
   */
  imagePreview?: RepositoryImageTabState;
  /**
   * 网页预览标签页：原生子 webview 渲染远程页面，只读、不参与磁盘刷新与保存。
   * relativePath 即打开时归一化后的 URL（同 URL 重复打开聚焦既有 tab）。
   */
  webPreview?: WebPreviewTabState;
  /**
   * 分支代码对比标签页：只读多文件 PR 风格对比视图，不参与磁盘刷新与保存。
   * relativePath 为 `wise-branch-compare://<encodedRepo>`，同仓库复用同一 tab。
   */
  branchCompare?: BranchCompareTabState;
}

/**
 * 单个编辑器 tab 在外部磁盘刷新时的决策。抽为纯函数便于单测。
 * - skip：loading / diff 只读视图 / 正在保存，不处理。
 * - unchanged：磁盘未变。
 * - reload-clean：tab 干净（effectiveContent === originalContent），用磁盘内容覆盖。
 * - mark-external-changed：tab 脏（有未保存修改），磁盘已变，仅打标记、不动内容。
 * - external-deleted：文件被外部删除。
 * - clear-external-flag：磁盘又变回与 originalContent 一致，清除旧标记。
 */
export type EditorTabRefreshDecision =
  | { kind: "skip"; reason: "loading" | "diff" | "saving" | "released" | "document" | "image" | "web" | "branch-compare" }
  | { kind: "unchanged" }
  | { kind: "reload-clean"; disk: string }
  | { kind: "mark-external-changed" }
  | { kind: "external-deleted" }
  | { kind: "clear-external-flag" };

export function planEditorTabRefresh(args: {
  tab: FileEditorTab;
  /** 考虑了待写入防抖的当前有效内容（pendingTabContentRef ?? tab.content）。 */
  effectiveContent: string;
  /** 磁盘内容；null 表示读取失败（通常为文件被删除）。 */
  diskContent: string | null;
  isSaving: boolean;
}): EditorTabRefreshDecision {
  const { tab, effectiveContent, diskContent, isSaving } = args;
  if (tab.loading) return { kind: "skip", reason: "loading" };
  if (tab.diffOriginal !== undefined) return { kind: "skip", reason: "diff" };
  // 文档预览 tab 的正文恒为空串，磁盘内容无意义（重新加载走自己的路径）。
  if (tab.documentPreview) return { kind: "skip", reason: "document" };
  // 图片预览 tab 的正文恒为空串，磁盘内容无意义（重新加载走自己的路径）。
  if (tab.imagePreview) return { kind: "skip", reason: "image" };
  // 网页预览 tab 渲染远程页面，与磁盘无关。
  if (tab.webPreview) return { kind: "skip", reason: "web" };
  // 分支对比 tab 对比 Git 历史提交，与工作区单文件磁盘刷新无关。
  if (tab.branchCompare) return { kind: "skip", reason: "branch-compare" };
  if (isSaving) return { kind: "skip", reason: "saving" };
  // 正文已释放：originalContent 为空，不能走普通对比；由 fingerprint 路径或激活重读处理。
  if (tab.contentReleased) return { kind: "skip", reason: "released" };
  if (diskContent === null) return { kind: "external-deleted" };
  if (diskContent === tab.originalContent) {
    if (tab.externalChanged || tab.externalDeleted) {
      return { kind: "clear-external-flag" };
    }
    return { kind: "unchanged" };
  }
  // 磁盘已变：干净 tab 直接覆盖，脏 tab 仅打标记。
  if (effectiveContent === tab.originalContent) {
    return { kind: "reload-clean", disk: diskContent };
  }
  return { kind: "mark-external-changed" };
}

/**
 * 合并待执行的外部刷新范围，用于节流去抖时保留最宽的刷新意图。
 * - null 表示全量刷新（focus/poll，或不同限定仓库冲突升级）。
 * - string 表示仅刷新该仓库的 tab。
 * - undefined 表示当前无待执行刷新。
 * 规则：全量(null)吞噬一切；不同限定仓库升级为全量（避免多仓库漏刷）；
 * 同限定仓库保持；已全量时不被后到的限定刷新降级。
 */
export function mergeEditorRefreshScope(
  prev: string | null | undefined,
  incoming: string | null,
): string | null | undefined {
  if (prev === undefined) return incoming;
  if (prev === null || incoming === null) return null;
  return prev === incoming ? prev : null;
}

/**
 * 廉价 dirty 判定：先引用相等，再比 length，最后才全量字符串比较。
 * Panel tab 点与 hook 内多处 dirty 统计共用，避免大文件每次 render O(n) 双扫。
 */
export function isFileEditorTabDirty(
  tab: Pick<
    FileEditorTab,
    "content" | "originalContent" | "contentReleased" | "documentPreview" | "imagePreview" | "webPreview" | "branchCompare"
  >,
  pending?: string,
): boolean {
  // 文档预览 / 图片预览 / 网页预览 / 分支对比 tab 只读，正文恒为空串，永远不算脏。
  if (tab.documentPreview || tab.imagePreview || tab.webPreview || tab.branchCompare) return false;
  if (tab.contentReleased) return false;
  const effective = pending ?? tab.content;
  if (effective === tab.originalContent) return false;
  if (effective.length !== tab.originalContent.length) return true;
  return effective !== tab.originalContent;
}

/** Diff 两侧正文二次闸门：任一侧超限则抛出，与编辑器封顶读错误文案对齐。 */
export function assertEditorDiffPayloadWithinLimit(left: string, right: string): void {
  if (isEditorFileContentTooLarge(left) || isEditorFileContentTooLarge(right)) {
    throw new Error("文件超过 4MB 编辑器上限，请用系统应用打开");
  }
}

/**
 * 是否应释放非活跃 large+ tab 的正文（仅干净、非 diff、未释放）。
 * 抽出便于单测，避免在 React effect 里堆叠条件。
 */
export function shouldReleaseInactiveLargeTabContent(args: {
  tab: Pick<
    FileEditorTab,
    "content" | "originalContent" | "contentReleased" | "diffOriginal" | "loading"
  >;
  isActive: boolean;
  pending?: string;
}): boolean {
  const { tab, isActive, pending } = args;
  if (isActive) return false;
  if (tab.contentReleased) return false;
  if (tab.loading) return false;
  if (tab.diffOriginal !== undefined) return false;
  if (!isMonacoLargeFileContent(tab.content)) return false;
  if (isFileEditorTabDirty(tab, pending)) return false;
  return true;
}

/** @deprecated 使用 shouldReleaseInactiveLargeTabContent */
export const shouldReleaseInactiveHugeTabContent = shouldReleaseInactiveLargeTabContent;

/**
 * 收集可释放正文的非活跃、干净纯文本标签页路径：
 * - 大文件标签（`isMonacoLargeFileContent`）总是立即列入释放；
 * - 其余干净非活跃纯文本标签仅保留最近 `maxWarmInactive` 个，超出部分释放正文并标记 `contentReleased: true`。
 */
export function collectReleasableInactiveTextTabPaths(args: {
  tabs: readonly FileEditorTab[];
  activePath: string | null;
  maxWarmInactive: number;
  recentOrder?: readonly string[];
  getPendingContent: (relativePath: string) => string | undefined;
}): string[] {
  const { tabs, activePath, maxWarmInactive, recentOrder, getPendingContent } = args;
  const keepCount = Math.max(0, Math.floor(maxWarmInactive));
  const releaseSet = new Set<string>();
  const cleanCandidates: string[] = [];

  for (const tab of tabs) {
    if (tab.relativePath === activePath) continue;
    if (tab.contentReleased || tab.loading) continue;
    if (tab.diffOriginal !== undefined) continue;
    if (tab.imagePreview || tab.documentPreview || tab.webPreview || tab.branchCompare) {
      continue;
    }
    const pending = getPendingContent(tab.relativePath);
    if (isFileEditorTabDirty(tab, pending)) continue;
    if (!tab.content && !tab.originalContent) continue;

    if (isMonacoLargeFileContent(tab.content)) {
      releaseSet.add(tab.relativePath);
      continue;
    }
    cleanCandidates.push(tab.relativePath);
  }

  if (cleanCandidates.length > keepCount) {
    if (recentOrder && recentOrder.length > 0) {
      const rankByPath = new Map<string, number>();
      for (let i = 0; i < recentOrder.length; i += 1) {
        rankByPath.set(recentOrder[i]!, i);
      }
      // 索引越小越新；未记录的按数组末尾优先保留的保守策略排在其后。
      const ordered = [...cleanCandidates].sort((a, b) => {
        const ra = rankByPath.get(a);
        const rb = rankByPath.get(b);
        if (ra !== undefined && rb !== undefined) return ra - rb;
        if (ra !== undefined) return -1;
        if (rb !== undefined) return 1;
        return cleanCandidates.indexOf(b) - cleanCandidates.indexOf(a);
      });
      for (const path of ordered.slice(keepCount)) {
        releaseSet.add(path);
      }
    } else {
      for (const path of cleanCandidates.slice(0, cleanCandidates.length - keepCount)) {
        releaseSet.add(path);
      }
    }
  }

  return [...releaseSet];
}

interface UseRepositoryFileEditorOptions {
  repositoryPath: string | null | undefined;
  /**
   * 多 pane 下每个 pane 各自挂载一份 hook 实例；用 `paneIndex` 把 `fileEditorTabs` /
   * `fileEditorActivePath` / 内部 ref 分桶，让两屏同时打开各自仓库文件时互不串扰。
   * 单 pane (`paneCount === 1`) 传 0 即可，行为与全局共享一致。
   */
  paneIndex: number;
}

function previewKey(rootPath: string, relativePath: string): string {
  return `${rootPath}::${relativePath}`;
}

/** 与编辑器 TabSurface 一致：.md / .mdx 才走 Markdown 预览切换。 */
export function isRepositoryMarkdownEditorPath(relativePath: string): boolean {
  return relativePath.endsWith(".md") || relativePath.endsWith(".mdx");
}

/**
 * 首次打开 Markdown 时是否应写入预览偏好。
 * 仅当尚未有会话内显式偏好、且默认模式为预览时返回 true。
 */
export function shouldSeedMarkdownPreviewOnOpen(args: {
  relativePath: string;
  hasExistingPreference: boolean;
  defaultOpenMode: MarkdownDefaultOpenMode;
}): boolean {
  if (args.hasExistingPreference) return false;
  if (args.defaultOpenMode !== "preview") return false;
  return isRepositoryMarkdownEditorPath(args.relativePath);
}

function pendingKey(paneIndex: number, relativePath: string): string {
  return `${paneIndex}::${relativePath}`;
}

function resolveFileRootPath(
  repositoryPath: string | null | undefined,
  options?: GitPanelOpenFileOptions,
): string | null {
  const fromOptions = options?.fileRootPath?.trim() ?? "";
  if (fromOptions) return fromOptions;
  const fromDefault = repositoryPath?.trim() ?? "";
  return fromDefault || null;
}

function missingFileRootMessage(): void {
  message.warning("请先选择工作区或仓库");
}

export function useRepositoryFileEditor({ repositoryPath, paneIndex }: UseRepositoryFileEditorOptions) {
  const [fileEditorTabsByPane, setFileEditorTabsByPane] = useState<Map<number, FileEditorTab[]>>(
    () => new Map(),
  );
  const [fileEditorActivePathByPane, setFileEditorActivePathByPane] = useState<Map<number, string | null>>(
    () => new Map(),
  );
  const [editorSaving, setEditorSaving] = useState(false);
  const [contentSyncVersion, setContentSyncVersion] = useState(0);
  /**
   * md 预览状态按 `${rootPath}::${relativePath}` 持久化。提升到 hook 层，避免文件编辑器面板随
   * ClaudeChat（panelBelowMessages）重挂时本地 useState 丢失，导致预览回退到编辑态。
   * key 加 rootPath 是为了多 pane 下跨 rootPath 同名相对路径不互相覆盖。
   */
  const [mdPreviewByPath, setMdPreviewByPath] = useState<Record<string, boolean>>({});
  const mdPreviewByPathRef = useRef(mdPreviewByPath);
  mdPreviewByPathRef.current = mdPreviewByPath;
  const [markdownDefaultOpenMode, setMarkdownDefaultOpenMode] =
    useState<MarkdownDefaultOpenMode>("edit");
  const markdownDefaultOpenModeRef = useRef(markdownDefaultOpenMode);
  markdownDefaultOpenModeRef.current = markdownDefaultOpenMode;
  const setEditorTabMdPreview = useCallback((rootPath: string, relativePath: string, value: boolean) => {
    // 真值/删除/幂等等行为收敛到纯函数 reducer，便于不依赖 React 渲染的单测覆盖键空间。
    setMdPreviewByPath((prev) => mdPreviewReducer(prev, { rootPath, relativePath, value }));
  }, []);
  const fileEditorTabsRef = useRef<Map<number, FileEditorTab[]>>(new Map());
  fileEditorTabsRef.current = fileEditorTabsByPane;
  const fileEditorActivePathRef = useRef<Map<number, string | null>>(new Map());
  fileEditorActivePathRef.current = fileEditorActivePathByPane;
  /** per-pane MRU 激活历史栈（最新激活的文件在末尾），用于关闭当前 tab 时回到之前打开的文件。 */
  const fileEditorActiveHistoryRef = useRef<Map<number, string[]>>(new Map());
  const reloadEditorTabFromDiskRef = useRef<((relativePath: string) => Promise<void>) | null>(null);
  const fileEditorTabs = fileEditorTabsByPane.get(paneIndex) ?? [];
  const fileEditorActivePath = fileEditorActivePathByPane.get(paneIndex) ?? null;

  useEffect(() => {
    let cancelled = false;
    void loadMarkdownDefaultOpenModeFromStore().then((mode) => {
      if (!cancelled) setMarkdownDefaultOpenMode(mode);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ mode?: MarkdownDefaultOpenMode }>).detail;
      if (detail?.mode === "edit" || detail?.mode === "preview") {
        setMarkdownDefaultOpenMode(detail.mode);
      } else {
        void loadMarkdownDefaultOpenModeFromStore().then(setMarkdownDefaultOpenMode);
      }
    };
    window.addEventListener(WISE_MARKDOWN_DEFAULT_OPEN_MODE_CHANGED, onChanged as EventListener);
    return () => {
      window.removeEventListener(WISE_MARKDOWN_DEFAULT_OPEN_MODE_CHANGED, onChanged as EventListener);
    };
  }, []);

  /**
   * per-pane 化后的 setter helper。所有原本"在共享 tabs 数组上 .map / .filter"的
   * 操作都改走 helper：它把目标 pane 的 tabs 数组取出 → updater → 写回 Map。
   * `updater` 返回原引用（`prev`）时跳过 setState，保留引用相等以减少下游 re-render。
   */
  const updatePaneTabs = useCallback(
    (paneIdx: number, updater: (prev: FileEditorTab[]) => FileEditorTab[]) => {
      setFileEditorTabsByPane((prevMap) => {
        const prev = prevMap.get(paneIdx) ?? EMPTY_TABS;
        const next = updater(prev);
        if (next === prev) return prevMap;
        const nextMap = new Map(prevMap);
        nextMap.set(paneIdx, next);
        return nextMap;
      });
    },
    [],
  );
  const updatePaneActivePath = useCallback(
    (paneIdx: number, updater: (prev: string | null) => string | null) => {
      const prevFromRef = fileEditorActivePathRef.current.get(paneIdx) ?? null;
      const nextFromRef = updater(prevFromRef);
      if (nextFromRef !== prevFromRef) {
        const nextActiveMap = new Map(fileEditorActivePathRef.current);
        nextActiveMap.set(paneIdx, nextFromRef);
        fileEditorActivePathRef.current = nextActiveMap;
      }
      if (nextFromRef) {
        const prevHistory = fileEditorActiveHistoryRef.current.get(paneIdx) ?? [];
        const nextHistory = recordFileEditorTabHistory(prevHistory, nextFromRef);
        if (nextHistory !== prevHistory) {
          fileEditorActiveHistoryRef.current.set(paneIdx, nextHistory);
        }
      } else {
        fileEditorActiveHistoryRef.current.delete(paneIdx);
      }
      setFileEditorActivePathByPane((prevMap) => {
        const prev = prevMap.get(paneIdx) ?? null;
        const next = updater(prev);
        if (next === prev) return prevMap;
        const nextMap = new Map(prevMap);
        nextMap.set(paneIdx, next);
        return nextMap;
      });
    },
    [],
  );
  const detachPaneTab = useCallback(
    (paneIdx: number, relativePath: string) => {
      const prevTabs = fileEditorTabsRef.current.get(paneIdx) ?? EMPTY_TABS;
      const currentActivePath = fileEditorActivePathRef.current.get(paneIdx) ?? null;
      const currentHistory = fileEditorActiveHistoryRef.current.get(paneIdx) ?? [];
      const { nextActivePath, nextHistory } = resolveNextActivePathAfterTabClose({
        prevTabs,
        closedPath: relativePath,
        currentActivePath,
        activeHistory: currentHistory,
      });

      const nextTabsFromRef = prevTabs.filter((t) => t.relativePath !== relativePath);
      if (nextTabsFromRef.length !== prevTabs.length) {
        const nextTabsMap = new Map(fileEditorTabsRef.current);
        nextTabsMap.set(paneIdx, nextTabsFromRef);
        fileEditorTabsRef.current = nextTabsMap;
      }

      if (nextHistory.length > 0) {
        fileEditorActiveHistoryRef.current.set(paneIdx, nextHistory);
      } else {
        fileEditorActiveHistoryRef.current.delete(paneIdx);
      }

      updatePaneTabs(paneIdx, (prev) => {
        const idx = prev.findIndex((t) => t.relativePath === relativePath);
        if (idx < 0) return prev;
        return prev.filter((t) => t.relativePath !== relativePath);
      });
      updatePaneActivePath(paneIdx, () => nextActivePath);

      if (nextActivePath && nextActivePath !== currentActivePath) {
        const nextActiveTab = nextTabsFromRef.find((t) => t.relativePath === nextActivePath);
        if (nextActiveTab?.contentReleased && !nextActiveTab.loading) {
          void reloadEditorTabFromDiskRef.current?.(nextActivePath);
        }
      }
    },
    [updatePaneActivePath, updatePaneTabs],
  );
  const gitDiffLoadGenerationRef = useRef(0);
  const pendingTabContentRef = useRef<Map<string, string>>(new Map());
  const tabContentDebounceRef = useRef<Map<string, number>>(new Map());
  const savingPathsRef = useRef<Set<string>>(new Set());
  const refreshGenerationRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 待执行刷新的范围：undefined=无，null=全量，string=限定仓库。节流期间合并保留最宽意图。 */
  const pendingRefreshScopeRef = useRef<string | null | undefined>(undefined);

  const flushPendingTabContent = useCallback(
    (relativePath?: string) => {
      const allKeys = Array.from(pendingTabContentRef.current.keys());
      const paths = relativePath
        ? new Set([relativePath])
        : new Set(allKeys.map((k) => k.split("::", 2)[1] ?? k));
      if (paths.size === 0) return;
      // 多 pane 下需要按 pane 分别 flush：同一个 relativePath 可能存在于多 pane 的 tab 列表中。
      const paneIndices = new Set<number>();
      for (const key of allKeys) {
        const sep = key.indexOf("::");
        if (sep <= 0) continue;
        const paneIdx = Number(key.slice(0, sep));
        if (Number.isFinite(paneIdx)) paneIndices.add(paneIdx);
      }
      for (const paneIdx of paneIndices) {
        updatePaneTabs(paneIdx, (prev) => {
          let changed = false;
          const next = prev.map((tab) => {
            if (!paths.has(tab.relativePath)) return tab;
            const fullKey = pendingKey(paneIdx, tab.relativePath);
            const timer = tabContentDebounceRef.current.get(fullKey);
            if (timer != null) {
              window.clearTimeout(timer);
              tabContentDebounceRef.current.delete(fullKey);
            }
            const pending = pendingTabContentRef.current.get(fullKey);
            if (pending == null) return tab;
            pendingTabContentRef.current.delete(fullKey);
            if (tab.content === pending) return tab;
            changed = true;
            return { ...tab, content: pending };
          });
          return changed ? next : prev;
        });
      }
    },
    [updatePaneTabs],
  );

  const updateFileEditorTabContent = useCallback(
    (relativePath: string, content: string) => {
      const fullKey = pendingKey(paneIndex, relativePath);
      if (!shouldDebounceMonacoEditorContentChange(content.length)) {
        pendingTabContentRef.current.delete(fullKey);
        const timer = tabContentDebounceRef.current.get(fullKey);
        if (timer != null) {
          window.clearTimeout(timer);
          tabContentDebounceRef.current.delete(fullKey);
        }
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((tab) => (tab.relativePath === relativePath ? { ...tab, content } : tab)),
        );
        return;
      }

      const prevPending = pendingTabContentRef.current.get(fullKey);
      const currentTab = fileEditorTabsRef.current
        .get(paneIndex)
        ?.find((tab) => tab.relativePath === relativePath);
      const wasDirty = currentTab
        ? isFileEditorTabDirty(currentTab, prevPending)
        : false;
      const isNowDirty = currentTab
        ? isFileEditorTabDirty(currentTab, content)
        : true;
      pendingTabContentRef.current.set(fullKey, content);
      // 仅在 dirty 布尔态真正翻转时触发重渲染，避免大文件防抖期间每次击键仍驱动宿主重渲染。
      if (wasDirty !== isNowDirty) {
        setContentSyncVersion((version) => version + 1);
      }
      const existingTimer = tabContentDebounceRef.current.get(fullKey);
      if (existingTimer != null) {
        window.clearTimeout(existingTimer);
      }
      tabContentDebounceRef.current.set(
        fullKey,
        window.setTimeout(() => {
          tabContentDebounceRef.current.delete(fullKey);
          const pending = pendingTabContentRef.current.get(fullKey);
          if (pending == null) return;
          pendingTabContentRef.current.delete(fullKey);
          updatePaneTabs(paneIndex, (prev) =>
            prev.map((tab) =>
              tab.relativePath === relativePath ? { ...tab, content: pending } : tab,
            ),
          );
        }, resolveMonacoChangeDebounceMs(content.length)),
      );
    },
    [paneIndex, updatePaneTabs],
  );

  useEffect(
    () => () => {
      for (const timer of tabContentDebounceRef.current.values()) {
        window.clearTimeout(timer);
      }
      tabContentDebounceRef.current.clear();
      pendingTabContentRef.current.clear();
    },
    [],
  );

  const applyLoadedEditorContent = useCallback(
    (
      relativePath: string,
      rootPath: string,
      body: string,
      focusLine?: number | null,
      diskStat?: ProjectRelativeFileStat,
    ) => {
      // content 与 originalContent 共用同一字符串引用，避免干净 tab 双份拷贝。
      const apply = () => {
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((t) =>
            t.relativePath === relativePath
              ? {
                  relativePath,
                  rootPath,
                  content: body,
                  originalContent: body,
                  loading: false,
                  readOnly: t.readOnly,
                  focusLine: focusLine ?? t.focusLine ?? null,
                  focusEndLine: t.focusEndLine,
                  focusColumn: t.focusColumn,
                  focusNonce: t.focusNonce,
                  diskStat,
                  contentReleased: false,
                }
              : t,
          ),
        );
      };
      if (isMonacoLargeFileContent(body)) {
        startTransition(apply);
      } else {
        apply();
      }
    },
    [paneIndex, updatePaneTabs],
  );

  const editorVisible = fileEditorTabs.length > 0;
  const activeFileEditorTab = useMemo(
    () => fileEditorTabs.find((t) => t.relativePath === fileEditorActivePath) ?? null,
    [fileEditorTabs, fileEditorActivePath],
  );
  const editorDirty = useMemo(() => {
    if (!activeFileEditorTab) return false;
    const pending = pendingTabContentRef.current.get(
      pendingKey(paneIndex, activeFileEditorTab.relativePath),
    );
    return isFileEditorTabDirty(activeFileEditorTab, pending);
  }, [activeFileEditorTab, contentSyncVersion, paneIndex]);

  const [dirtyOwner] = useState(() => Symbol("pane editor"));
  const dirtyRootsRef = useRef(new Set<string>());
  const recentTabPathsRef = useRef<string[]>([]);
  useEffect(() => {
    const groups = new Map<string, Set<string>>();
    for (const tab of fileEditorTabs) {
      const root = tab.rootPath.trim() || repositoryPath?.trim();
      if (!root) continue;
      const pending = pendingTabContentRef.current.get(pendingKey(paneIndex, tab.relativePath));
      if (!isFileEditorTabDirty(tab, pending)) continue;
      const paths = groups.get(root) ?? new Set<string>();
      paths.add(tab.relativePath);
      groups.set(root, paths);
    }
    for (const root of dirtyRootsRef.current) {
      if (!groups.has(root)) setRepositoryEditorDirtyPaths(root, new Set(), dirtyOwner);
    }
    for (const [root, paths] of groups) setRepositoryEditorDirtyPaths(root, paths, dirtyOwner);
    dirtyRootsRef.current = new Set(groups.keys());
  }, [repositoryPath, paneIndex, fileEditorTabs, contentSyncVersion, dirtyOwner]);

  useEffect(() => () => {
    for (const root of dirtyRootsRef.current) setRepositoryEditorDirtyPaths(root, new Set(), dirtyOwner);
    dirtyRootsRef.current.clear();
  }, [dirtyOwner]);

  const [repositoryBinaryPreview, setRepositoryBinaryPreview] = useState<RepositoryBinaryPreviewState | null>(null);
  const repositoryBinaryPreviewRef = useRef<RepositoryBinaryPreviewState | null>(null);
  const binaryPreviewSeqRef = useRef(0);

  // Keep ownership synchronous: React may batch or skip state updaters during unmount.
  const releaseBinaryPreview = useCallback(() => {
    const prev = repositoryBinaryPreviewRef.current;
    repositoryBinaryPreviewRef.current = null;
    if (prev?.kind === "pdf" || prev?.kind === "audio" || prev?.kind === "video") {
      URL.revokeObjectURL(prev.blobUrl);
    }
  }, []);

  const replaceBinaryPreview = useCallback((next: RepositoryBinaryPreviewState | null) => {
    releaseBinaryPreview();
    repositoryBinaryPreviewRef.current = next;
    setRepositoryBinaryPreview(next);
  }, [releaseBinaryPreview]);

  const closeRepositoryBinaryPreview = useCallback(() => {
    binaryPreviewSeqRef.current += 1;
    replaceBinaryPreview(null);
  }, [replaceBinaryPreview]);

  useEffect(() => () => {
    // The pane owns its tabs. A temporary unmount of the file surface alone keeps them alive.
    binaryPreviewSeqRef.current += 1;
    releaseBinaryPreview();
    for (const tabs of fileEditorTabsRef.current.values()) {
      for (const tab of tabs) {
        if (tab.webPreview) destroyWebPreview(tab.webPreview.id);
      }
    }
  }, [releaseBinaryPreview]);

  const openRepositoryBinaryPreview = useCallback(
    async (relativePath: string, options?: GitPanelOpenFileOptions) => {
      const rootPath = resolveFileRootPath(repositoryPath, options);
      if (!rootPath) {
        missingFileRootMessage();
        return;
      }
      const seq = ++binaryPreviewSeqRef.current;
      const absPath = joinRepositoryAbsolutePath(rootPath, relativePath);

      if (isLegacyDocFilePath(relativePath)) {
        const nextState: RepositoryBinaryPreviewState = { kind: "doc", relativePath, absolutePath: absPath };
        replaceBinaryPreview(nextState);
        return;
      }

      try {
        if (isAudioFilePath(relativePath) || isInlineVideoFilePath(relativePath)) {
          const stat = await statProjectRelativeFile(rootPath, relativePath);
          if (binaryPreviewSeqRef.current !== seq) return;
          if (stat.byteLen > 45 * 1024 * 1024) {
            message.info("文件超过应用内预览大小限制，正在使用系统默认应用打开。");
            await openInFinder(absPath);
            return;
          }
          const b64 = await readProjectRelativeFileBase64(rootPath, relativePath);
          if (binaryPreviewSeqRef.current !== seq) return;
          const blobUrl = URL.createObjectURL(new Blob([base64ToArrayBuffer(b64)], { type: mediaMimeType(relativePath) }));
          const nextState: RepositoryBinaryPreviewState = {
            kind: isAudioFilePath(relativePath) ? "audio" : "video",
            relativePath,
            blobUrl,
            absolutePath: absPath,
            byteLen: stat.byteLen,
          };
          replaceBinaryPreview(nextState);
          return;
        }
        if (isImageFilePath(relativePath)) {
          const parentDir = getParentDirectoryFromRelativePath(relativePath);
          const [b64, siblingEntries] = await Promise.all([
            readProjectRelativeFileBase64(rootPath, relativePath),
            listRepositoryExplorerChildren(rootPath, parentDir).catch(() => []),
          ]);
          if (binaryPreviewSeqRef.current !== seq) return;
          const { siblingImages, currentIndex } = extractSiblingImagePaths(siblingEntries, relativePath);
          const resolvedRelativePath = siblingImages[currentIndex] ?? relativePath;
          const mime = mimeTypeForImagePath(resolvedRelativePath);
          const nextState: RepositoryBinaryPreviewState = {
            kind: "image",
            relativePath: resolvedRelativePath,
            src: `data:${mime};base64,${b64}`,
            rootPath,
            siblingImages,
            currentIndex,
            loading: false,
          };
          replaceBinaryPreview(nextState);
          return;
        }
        if (isPdfFilePath(relativePath)) {
          const b64 = await readProjectRelativeFileBase64(rootPath, relativePath);
          if (binaryPreviewSeqRef.current !== seq) return;
          const buf = base64ToArrayBuffer(b64);
          const blob = new Blob([buf], { type: "application/pdf" });
          const blobUrl = URL.createObjectURL(blob);
          const nextState: RepositoryBinaryPreviewState = { kind: "pdf", relativePath, blobUrl };
          replaceBinaryPreview(nextState);
          return;
        }
        if (isDocxFilePath(relativePath)) {
          const b64 = await readProjectRelativeFileBase64(rootPath, relativePath);
          if (binaryPreviewSeqRef.current !== seq) return;
          const buf = base64ToArrayBuffer(b64);
          const mammoth = await import("mammoth");
          const { value } = await mammoth.convertToHtml({ arrayBuffer: buf });
          if (binaryPreviewSeqRef.current !== seq) return;
          const html = DOMPurify.sanitize(value, {
            USE_PROFILES: { html: true },
            FORBID_TAGS: ["style", "script"],
          });
          const nextState: RepositoryBinaryPreviewState = { kind: "docx", relativePath, html };
          replaceBinaryPreview(nextState);
        }
      } catch (error) {
        if (binaryPreviewSeqRef.current !== seq) return;
        console.error("Repository file preview failed:", error);
        message.error(`预览失败：${toUiErrorMessage(error)}`);
      }
    },
    [repositoryPath, replaceBinaryPreview],
  );

  const navigateRepositoryImagePreview = useCallback(
    async (delta: -1 | 1) => {
      const current = repositoryBinaryPreviewRef.current;
      if (!current || current.kind !== "image") return;
      const siblingImages = current.siblingImages ?? [];
      if (siblingImages.length <= 1) return;
      const rootPath = current.rootPath ?? repositoryPath;
      if (!rootPath) return;

      const curIdx = current.currentIndex ?? Math.max(0, siblingImages.indexOf(current.relativePath));
      const nextIndex = resolveNextImageIndex(curIdx, siblingImages.length, delta);
      const nextRelativePath = siblingImages[nextIndex];
      if (!nextRelativePath) return;

      const seq = ++binaryPreviewSeqRef.current;
      const pendingState: RepositoryBinaryPreviewState = {
        ...current,
        relativePath: nextRelativePath,
        currentIndex: nextIndex,
        loading: true,
      };
      replaceBinaryPreview(pendingState);

      try {
        const b64 = await readProjectRelativeFileBase64(rootPath, nextRelativePath);
        if (binaryPreviewSeqRef.current !== seq) return;
        const mime = mimeTypeForImagePath(nextRelativePath);
        const loadedState: RepositoryBinaryPreviewState = {
          ...pendingState,
          src: `data:${mime};base64,${b64}`,
          loading: false,
        };
        replaceBinaryPreview(loadedState);
      } catch (error) {
        if (binaryPreviewSeqRef.current !== seq) return;
        const failedState: RepositoryBinaryPreviewState = {
          ...pendingState,
          loading: false,
        };
        replaceBinaryPreview(failedState);
        console.error("Repository sibling image preview failed:", error);
        message.error(`预览失败：${toUiErrorMessage(error)}`);
      }
    },
    [repositoryPath, replaceBinaryPreview],
  );

  const openRepositoryExternalFile = useCallback(
    async (relativePath: string, options?: GitPanelOpenFileOptions) => {
      const rootPath = resolveFileRootPath(repositoryPath, options);
      if (!rootPath) {
        missingFileRootMessage();
        return;
      }
      try {
        const absPath = joinRepositoryAbsolutePath(rootPath, relativePath);
        await openInFinder(absPath);
      } catch (error) {
        console.error("Open repository file externally failed:", error);
        message.error(`打开失败：${toUiErrorMessage(error)}`);
      }
    },
    [repositoryPath],
  );

  const removeFileEditorTab = useCallback(
    (relativePath: string) => {
      // mdPreviewByPath key 是 `${rootPath}::${relativePath}`，先反查本 pane tab 拿 rootPath
      const tab = fileEditorTabsRef.current.get(paneIndex)?.find((t) => t.relativePath === relativePath);
      const tabRootPath = tab?.rootPath ?? "";
      // 网页预览 tab：关闭即销毁原生子 webview（surface 卸载只隐藏，不销毁）。
      if (tab?.webPreview) {
        destroyWebPreview(tab.webPreview.id);
      }
      clearFileEditorTabViewState(
        fileEditorViewStateKey({ paneIndex, rootPath: tabRootPath, relativePath }),
      );
      setMdPreviewByPath((prev) => {
        const key = previewKey(tabRootPath, relativePath);
        if (prev[key] === undefined) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      detachPaneTab(paneIndex, relativePath);
    },
    [detachPaneTab, paneIndex],
  );

  const loadEditorFile = useCallback(
    async (relativePath: string, options?: GitPanelOpenFileOptions) => {
      const rootPath = resolveFileRootPath(repositoryPath, options);
      if (!rootPath) {
        missingFileRootMessage();
        return;
      }
      if (!shouldOpenRepositoryFileInMonaco(relativePath)) {
        return;
      }

      const existing = fileEditorTabsRef.current.get(paneIndex)?.find((t) => t.relativePath === relativePath);
      // 命中既有 tab 时仍需校验 rootPath：跨多 pane / dispatcher 降级到错 host 路径下，
      // 可能存在「同 relativePath 但 rootPath 来自另一仓库」的旧 tab。
      // 旧实现直接沿用旧 content，表现为打开「错的仓库」的文件 —— 这是 bug 5-4 真根因。
      // contentReleased：正文已腾空，不能只聚焦，必须走下方重读。
      if (
        existing &&
        existing.rootPath === rootPath &&
        !existing.loading &&
        existing.diffOriginal === undefined &&
        !existing.contentReleased
      ) {
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((tab) =>
            tab.relativePath === relativePath
              ? {
                  ...tab,
                  focusLine: options?.line ?? null,
                  focusEndLine: options?.endLine ?? null,
                  focusColumn: options?.column ?? null,
                  focusNonce: options?.focusNonce ?? tab.focusNonce,
                  readOnly: options?.readOnly ?? tab.readOnly,
                  rootPath,
                }
              : tab,
          ),
        );
        updatePaneActivePath(paneIndex, () => relativePath);
        return;
      }
      // 同 relativePath + 异 rootPath：视为新建 tab —— 老 tab 继续保留还是关闭交给后续
      // 调用方决定（本函数不强删，避免覆盖外部焦点）。
      // rootPath 不同意味着「另一仓库同名文件」，更新 focusLine + 走下面 loading 分支
      // 读目标仓库的内容，原 tab 内容保留但 active 切换到新 tab。

      updatePaneTabs(paneIndex, (prev) => {
        const i = prev.findIndex((t) => t.relativePath === relativePath);
        const slot: FileEditorTab = {
          relativePath,
          rootPath,
          content: "",
          originalContent: "",
          loading: true,
          readOnly: options?.readOnly,
          focusLine: options?.line ?? null,
          focusEndLine: options?.endLine ?? null,
          focusColumn: options?.column ?? null,
          focusNonce: options?.focusNonce,
        };
        if (i >= 0) {
          const next = [...prev];
          next[i] = slot;
          return next;
        }
        return [...prev, slot];
      });
      updatePaneActivePath(paneIndex, () => relativePath);

      // 首次打开 md：按默认配置种入预览偏好（已有会话内显式切换则不覆盖）。
      if (
        shouldSeedMarkdownPreviewOnOpen({
          relativePath,
          hasExistingPreference:
            mdPreviewByPathRef.current[previewKey(rootPath, relativePath)] !== undefined,
          defaultOpenMode: markdownDefaultOpenModeRef.current,
        })
      ) {
        setEditorTabMdPreview(rootPath, relativePath, true);
      }

      try {
        const loaded = await readProjectRelativeFileForEditor(rootPath, relativePath);
        applyLoadedEditorContent(relativePath, rootPath, loaded.content, options?.line ?? null, {
          byteLen: loaded.byteLen,
          mtimeMs: loaded.mtimeMs,
        });
      } catch (error) {
        console.error("Failed to read file:", error);
        const absPath = joinRepositoryAbsolutePath(rootPath, relativePath);
        const failure = classifyEditorFileReadError(error);
        if (failure === "too-large") {
          try {
            await openInFinder(absPath);
            message.info(`文件过大（超过 4MB），已用系统应用打开：${relativePath}`);
          } catch (openError) {
            message.error(
              `文件过大（超过 4MB），系统应用打开也失败：${relativePath}（${toUiErrorMessage(openError)}）`,
            );
          }
        } else if (failure === "missing") {
          message.warning(`文件不存在或无法访问（可能已被删除、移动）：${relativePath}`);
        } else if (failure === "not-regular-file") {
          message.warning(`目标不是普通文件（可能是目录），无法在编辑器打开：${relativePath}`);
        } else if (failure === "binary") {
          const parentDir = getParentDirectoryFromRelativePath(relativePath);
          const parentAbsPath = parentDir
            ? joinRepositoryAbsolutePath(rootPath, parentDir)
            : rootPath;
          void openInFinder(parentAbsPath).then(
            () => message.info(`当前格式暂不支持内部预览，已打开所在目录：${parentAbsPath}`),
            (openError) =>
              message.error(`目录打不开：${parentAbsPath}（${toUiErrorMessage(openError)}）`),
          );
        } else {
          void openInFinder(absPath).catch(() => undefined);
          message.error(`读取文件失败：${relativePath}（${toUiErrorMessage(error)}）`);
        }
        detachPaneTab(paneIndex, relativePath);
      }
    },
    [applyLoadedEditorContent, detachPaneTab, repositoryPath, paneIndex, setEditorTabMdPreview, updatePaneActivePath, updatePaneTabs],
  );

  const loadGitDiffFile = useCallback(
    async (relativePath: string, section: GitPanelOpenFileOptions["fromGitChanges"], options?: GitPanelOpenFileOptions) => {
      const rootPath = resolveFileRootPath(repositoryPath, options);
      if (!rootPath) {
        missingFileRootMessage();
        return;
      }
      if (!shouldOpenRepositoryFileInMonaco(relativePath)) {
        return;
      }

      const existing = fileEditorTabsRef.current.get(paneIndex)?.find((t) => t.relativePath === relativePath);
      if (
        existing &&
        existing.gitDiffSection === section &&
        !existing.loading &&
        existing.diffOriginal !== undefined
      ) {
        updatePaneActivePath(paneIndex, () => relativePath);
        return;
      }

      const loadGeneration = ++gitDiffLoadGenerationRef.current;
      const norm = relativePath.replace(/\\/g, "/");

      updatePaneTabs(paneIndex, (prev) => {
        const i = prev.findIndex((t) => t.relativePath === relativePath);
        const slot: FileEditorTab = {
          relativePath,
          rootPath,
          content: "",
          originalContent: "",
          loading: true,
        };
        if (i >= 0) {
          const next = [...prev];
          next[i] = slot;
          return next;
        }
        return [...prev, slot];
      });
      updatePaneActivePath(paneIndex, () => relativePath);

      try {
        let left = "";
        let right = "";
        if (section === "unstaged") {
          const [indexLeft, loaded] = await Promise.all([
            gitShowRevisionForEditor(rootPath, `:${norm}`),
            readProjectRelativeFileForEditor(rootPath, relativePath),
          ]);
          left = indexLeft;
          right = loaded.content;
        } else {
          const [headLeft, indexRight] = await Promise.all([
            gitShowRevisionForEditor(rootPath, `HEAD:${norm}`),
            gitShowRevisionForEditor(rootPath, `:${norm}`),
          ]);
          left = headLeft;
          right = indexRight;
        }
        assertEditorDiffPayloadWithinLimit(left, right);
        if (loadGeneration !== gitDiffLoadGenerationRef.current) {
          return;
        }
        const applyDiff = () => {
          updatePaneTabs(paneIndex, (prev) =>
            prev.map((t) =>
              t.relativePath === relativePath
                ? {
                    relativePath,
                    rootPath,
                    content: right,
                    originalContent: right,
                    loading: false,
                    focusLine: options?.line ?? null,
                    focusEndLine: options?.endLine ?? null,
                    focusNonce: options?.focusNonce,
                    diffOriginal: left,
                    gitDiffSection: section,
                  }
                : t,
            ),
          );
        };
        if (isMonacoHugeFileContent(right) || isMonacoHugeFileContent(left)) {
          startTransition(applyDiff);
        } else {
          applyDiff();
        }
      } catch (error) {
        if (loadGeneration !== gitDiffLoadGenerationRef.current) {
          return;
        }
        console.error("Failed to load git diff:", error);
        message.error(
          isEditorFileTooLargeError(error)
            ? `Diff 文件过大（超过 4MB）：${relativePath}`
            : `无法加载 diff：${relativePath}`,
        );
        detachPaneTab(paneIndex, relativePath);
      }
    },
    [detachPaneTab, repositoryPath, paneIndex, updatePaneActivePath, updatePaneTabs],
  );

  const loadCommitDiffFile = useCallback(
    async (relativePath: string, sha: string, options?: GitPanelOpenFileOptions) => {
      const rootPath = resolveFileRootPath(repositoryPath, options);
      if (!rootPath) {
        missingFileRootMessage();
        return;
      }
      if (!shouldOpenRepositoryFileInMonaco(relativePath)) {
        return;
      }

      const existing = fileEditorTabsRef.current.get(paneIndex)?.find((t) => t.relativePath === relativePath);
      if (
        existing &&
        existing.gitCommitSha === sha &&
        !existing.loading &&
        existing.diffOriginal !== undefined
      ) {
        updatePaneActivePath(paneIndex, () => relativePath);
        return;
      }

      const loadGeneration = ++gitDiffLoadGenerationRef.current;
      const norm = relativePath.replace(/\\/g, "/");

      updatePaneTabs(paneIndex, (prev) => {
        const i = prev.findIndex((t) => t.relativePath === relativePath);
        const slot: FileEditorTab = {
          relativePath,
          rootPath,
          content: "",
          originalContent: "",
          loading: true,
        };
        if (i >= 0) {
          const next = [...prev];
          next[i] = slot;
          return next;
        }
        return [...prev, slot];
      });
      updatePaneActivePath(paneIndex, () => relativePath);

      try {
        const [left, right] = await Promise.all([
          gitShowRevisionForEditor(rootPath, `${sha}^:${norm}`),
          gitShowRevisionForEditor(rootPath, `${sha}:${norm}`),
        ]);
        assertEditorDiffPayloadWithinLimit(left, right);
        if (loadGeneration !== gitDiffLoadGenerationRef.current) {
          return;
        }
        const applyDiff = () => {
          updatePaneTabs(paneIndex, (prev) =>
            prev.map((t) =>
              t.relativePath === relativePath
                ? {
                    relativePath,
                    rootPath,
                    content: right,
                    originalContent: right,
                    loading: false,
                    focusLine: null,
                    diffOriginal: left,
                    gitCommitSha: sha,
                  }
                : t,
            ),
          );
        };
        if (isMonacoHugeFileContent(right) || isMonacoHugeFileContent(left)) {
          startTransition(applyDiff);
        } else {
          applyDiff();
        }
      } catch (error) {
        if (loadGeneration !== gitDiffLoadGenerationRef.current) {
          return;
        }
        console.error("Failed to load commit diff:", error);
        message.error(
          isEditorFileTooLargeError(error)
            ? `Diff 文件过大（超过 4MB）：${relativePath}`
            : `无法加载提交 diff：${relativePath}`,
        );
        detachPaneTab(paneIndex, relativePath);
      }
    },
    [detachPaneTab, repositoryPath, paneIndex, updatePaneActivePath, updatePaneTabs],
  );

  const loadCommitCompareDiffFile = useCallback(
    async (relativePath: string, baseSha: string, headSha: string, options?: GitPanelOpenFileOptions) => {
      const rootPath = resolveFileRootPath(repositoryPath, options);
      if (!rootPath) {
        missingFileRootMessage();
        return;
      }
      if (!shouldOpenRepositoryFileInMonaco(relativePath)) {
        return;
      }

      const existing = fileEditorTabsRef.current.get(paneIndex)?.find((t) => t.relativePath === relativePath);
      if (
        existing &&
        existing.gitCommitCompare?.baseSha === baseSha &&
        existing.gitCommitCompare?.headSha === headSha &&
        !existing.loading &&
        existing.diffOriginal !== undefined
      ) {
        updatePaneActivePath(paneIndex, () => relativePath);
        return;
      }

      const loadGeneration = ++gitDiffLoadGenerationRef.current;
      const norm = relativePath.replace(/\\/g, "/");

      updatePaneTabs(paneIndex, (prev) => {
        const i = prev.findIndex((t) => t.relativePath === relativePath);
        const slot: FileEditorTab = {
          relativePath,
          rootPath,
          content: "",
          originalContent: "",
          loading: true,
        };
        if (i >= 0) {
          const next = [...prev];
          next[i] = slot;
          return next;
        }
        return [...prev, slot];
      });
      updatePaneActivePath(paneIndex, () => relativePath);

      try {
        const [left, right] = await Promise.all([
          gitShowRevisionForEditor(rootPath, `${baseSha}:${norm}`),
          gitShowRevisionForEditor(rootPath, `${headSha}:${norm}`),
        ]);
        assertEditorDiffPayloadWithinLimit(left, right);
        if (loadGeneration !== gitDiffLoadGenerationRef.current) {
          return;
        }
        const applyDiff = () => {
          updatePaneTabs(paneIndex, (prev) =>
            prev.map((t) =>
              t.relativePath === relativePath
                ? {
                    relativePath,
                    rootPath,
                    content: right,
                    originalContent: right,
                    loading: false,
                    focusLine: null,
                    diffOriginal: left,
                    gitCommitCompare: { baseSha, headSha },
                  }
                : t,
            ),
          );
        };
        if (isMonacoHugeFileContent(right) || isMonacoHugeFileContent(left)) {
          startTransition(applyDiff);
        } else {
          applyDiff();
        }
      } catch (error) {
        if (loadGeneration !== gitDiffLoadGenerationRef.current) {
          return;
        }
        console.error("Failed to load commit compare diff:", error);
        message.error(
          isEditorFileTooLargeError(error)
            ? `Diff 文件过大（超过 4MB）：${relativePath}`
            : `无法加载对比 diff：${relativePath}`,
        );
        detachPaneTab(paneIndex, relativePath);
      }
    },
    [detachPaneTab, repositoryPath, paneIndex, updatePaneActivePath, updatePaneTabs],
  );

  const loadRepositoryDocumentTab = useCallback(
    async (relativePath: string, rootPath: string) => {
      try {
        const base64 = await readProjectRelativeFileBase64(rootPath, relativePath);
        const bytes = new Uint8Array(base64ToArrayBuffer(base64));
        const payload = await buildRepositoryDocumentPayload(relativePath, bytes);
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((tab) =>
            tab.relativePath === relativePath && tab.rootPath === rootPath
              ? {
                  ...tab,
                  loading: false,
                  documentPreview: payload,
                  externalChanged: false,
                  externalDeleted: false,
                }
              : tab,
          ),
        );
      } catch (error) {
        console.error("Failed to load repository document preview:", error);
        // 保留标签页，用 unsupported 态给出「用默认应用打开」的出口，避免点开一片空白。
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((tab) =>
            tab.relativePath === relativePath && tab.rootPath === rootPath
              ? {
                  ...tab,
                  loading: false,
                  documentPreview: {
                    kind: "unsupported",
                    message: `读取失败：${toUiErrorMessage(error)}`,
                  },
                }
              : tab,
          ),
        );
      }
    },
    [paneIndex, updatePaneTabs],
  );

  /**
   * PDF / Word / Excel：在面板内开一个只读预览标签页（与 Markdown 预览一致的心智模型：
   * 同一个标签条、⌘W 关闭、分屏各自独立），不再弹窗、也不再整包交给系统应用。
   */
  const openRepositoryDocumentTab = useCallback(
    (relativePath: string, options?: GitPanelOpenFileOptions) => {
      const rootPath = resolveFileRootPath(repositoryPath, options);
      if (!rootPath) {
        missingFileRootMessage();
        return;
      }
      requestPaneCenterView(paneIndex, "files");
      updatePaneTabs(paneIndex, (prev) => {
        const index = prev.findIndex((tab) => tab.relativePath === relativePath);
        // 同名文件换 rootPath（跨仓库）时整体替换，避免沿用另一仓库的预览数据。
        const slot: FileEditorTab = {
          relativePath,
          rootPath,
          content: "",
          originalContent: "",
          loading: true,
          focusLine: null,
        };
        if (index < 0) return [...prev, slot];
        const next = [...prev];
        next[index] = slot;
        return next;
      });
      updatePaneActivePath(paneIndex, () => relativePath);
      void loadRepositoryDocumentTab(relativePath, rootPath);
    },
    [
      loadRepositoryDocumentTab,
      paneIndex,
      repositoryPath,
      updatePaneActivePath,
      updatePaneTabs,
    ],
  );

  const loadRepositoryImageTab = useCallback(
    async (relativePath: string, rootPath: string) => {
      try {
        const parentDir = getParentDirectoryFromRelativePath(relativePath);
        const [b64, siblingEntries] = await Promise.all([
          readProjectRelativeFileBase64(rootPath, relativePath),
          listRepositoryExplorerChildren(rootPath, parentDir).catch(() => []),
        ]);
        const { siblingImages, currentIndex } = extractSiblingImagePaths(siblingEntries, relativePath);
        const resolvedRelativePath = siblingImages[currentIndex] ?? relativePath;
        const mime = mimeTypeForImagePath(resolvedRelativePath);
        const src = `data:${mime};base64,${b64}`;
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((tab) =>
            tab.relativePath === relativePath && tab.rootPath === rootPath && tab.imagePreview
              ? {
                  ...tab,
                  loading: false,
                  imagePreview: {
                    ...tab.imagePreview,
                    src,
                    siblingImages,
                    currentIndex,
                    loading: false,
                    error: null,
                  },
                  externalChanged: false,
                  externalDeleted: false,
                }
              : tab,
          ),
        );
      } catch (error) {
        console.error("Failed to load repository image preview:", error);
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((tab) =>
            tab.relativePath === relativePath && tab.rootPath === rootPath && tab.imagePreview
              ? {
                  ...tab,
                  loading: false,
                  imagePreview: {
                    ...tab.imagePreview,
                    loading: false,
                    error: `读取失败：${toUiErrorMessage(error)}`,
                  },
                }
              : tab,
          ),
        );
      }
    },
    [paneIndex, updatePaneTabs],
  );

  /**
   * 图片预览：在右侧文件面板内开一个只读图片标签页（与内置浏览器 / 文档预览同一标签体系）。
   * 支持仓库内图片、外部绝对路径图片（拆分 rootPath + relativePath）以及直接 URL/dataUrl 图片。
   */
  const openRepositoryImageTab = useCallback(
    (relativePath: string, options?: GitPanelOpenFileOptions) => {
      if (options?.imagePreview?.direct) {
        const directSrc = options.imagePreview.src;
        const directTitle = options.imagePreview.title;
        requestPaneCenterView(paneIndex, "files");
        updatePaneTabs(paneIndex, (prev) => {
          const index = prev.findIndex((tab) => tab.relativePath === relativePath);
          const slot: FileEditorTab = {
            relativePath,
            rootPath: "",
            content: "",
            originalContent: "",
            loading: false,
            focusLine: null,
            imagePreview: {
              src: directSrc,
              title: directTitle,
              loading: false,
              error: null,
              direct: true,
            },
          };
          if (index < 0) return [...prev, slot];
          const next = [...prev];
          next[index] = slot;
          return next;
        });
        updatePaneActivePath(paneIndex, () => relativePath);
        return;
      }

      const rootPath = resolveFileRootPath(repositoryPath, options);
      if (!rootPath) {
        if (options?.imagePreview?.src) {
          requestPaneCenterView(paneIndex, "files");
          updatePaneTabs(paneIndex, (prev) => {
            const index = prev.findIndex((tab) => tab.relativePath === relativePath);
            const slot: FileEditorTab = {
              relativePath,
              rootPath: "",
              content: "",
              originalContent: "",
              loading: false,
              focusLine: null,
              imagePreview: {
                src: options.imagePreview!.src,
                title: options.imagePreview!.title,
                loading: false,
                error: null,
                direct: true,
              },
            };
            if (index < 0) return [...prev, slot];
            const next = [...prev];
            next[index] = slot;
            return next;
          });
          updatePaneActivePath(paneIndex, () => relativePath);
          return;
        }
        missingFileRootMessage();
        return;
      }

      requestPaneCenterView(paneIndex, "files");
      const initialSrc = options?.imagePreview?.src ?? "";
      updatePaneTabs(paneIndex, (prev) => {
        const index = prev.findIndex((tab) => tab.relativePath === relativePath);
        const existing = index >= 0 ? prev[index] : null;
        const reuseSrc = existing && existing.rootPath === rootPath && existing.imagePreview?.src
          ? existing.imagePreview.src
          : initialSrc;
        const slot: FileEditorTab = {
          relativePath,
          rootPath,
          content: "",
          originalContent: "",
          loading: !reuseSrc,
          focusLine: null,
          imagePreview: {
            src: reuseSrc,
            title: options?.imagePreview?.title,
            siblingImages: existing?.rootPath === rootPath ? existing.imagePreview?.siblingImages : undefined,
            currentIndex: existing?.rootPath === rootPath ? existing.imagePreview?.currentIndex : undefined,
            loading: !reuseSrc,
            error: null,
          },
        };
        if (index < 0) return [...prev, slot];
        const next = [...prev];
        next[index] = slot;
        return next;
      });
      updatePaneActivePath(paneIndex, () => relativePath);
      void loadRepositoryImageTab(relativePath, rootPath);
    },
    [loadRepositoryImageTab, paneIndex, repositoryPath, updatePaneActivePath, updatePaneTabs],
  );

  /** 在图片标签页内切换同目录上一张 / 下一张图片。 */
  const navigateRepositoryImageTab = useCallback(
    async (relativePath: string, delta: -1 | 1) => {
      const ownTabs = fileEditorTabsRef.current.get(paneIndex) ?? [];
      const tab = ownTabs.find((t) => t.relativePath === relativePath && t.imagePreview);
      if (!tab?.imagePreview) return;
      const siblingImages = tab.imagePreview.siblingImages ?? [];
      if (siblingImages.length <= 1) return;
      const rootPath = tab.rootPath.trim();
      if (!rootPath) return;

      const curIdx = tab.imagePreview.currentIndex ?? Math.max(0, siblingImages.indexOf(tab.relativePath));
      const nextIndex = resolveNextImageIndex(curIdx, siblingImages.length, delta);
      const nextRelativePath = siblingImages[nextIndex];
      if (!nextRelativePath || nextRelativePath === relativePath) return;

      const alreadyOpen = ownTabs.find(
        (t) => t.relativePath === nextRelativePath && t.rootPath === rootPath && t.imagePreview,
      );
      if (alreadyOpen) {
        updatePaneActivePath(paneIndex, () => nextRelativePath);
        return;
      }

      const wasActive = fileEditorActivePathRef.current.get(paneIndex) === relativePath;
      updatePaneTabs(paneIndex, (prev) =>
        prev.map((t) =>
          t.relativePath === relativePath && t.rootPath === rootPath && t.imagePreview
            ? {
                ...t,
                relativePath: nextRelativePath,
                imagePreview: {
                  ...t.imagePreview,
                  title: undefined,
                  currentIndex: nextIndex,
                  loading: true,
                  error: null,
                },
              }
            : t,
        ),
      );
      if (wasActive) {
        updatePaneActivePath(paneIndex, () => nextRelativePath);
      }

      try {
        const b64 = await readProjectRelativeFileBase64(rootPath, nextRelativePath);
        const mime = mimeTypeForImagePath(nextRelativePath);
        const nextSrc = `data:${mime};base64,${b64}`;
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((t) =>
            t.relativePath === nextRelativePath && t.rootPath === rootPath && t.imagePreview
              ? {
                  ...t,
                  loading: false,
                  imagePreview: {
                    ...t.imagePreview,
                    src: nextSrc,
                    currentIndex: nextIndex,
                    loading: false,
                    error: null,
                  },
                }
              : t,
          ),
        );
      } catch (error) {
        console.error("Repository image tab sibling load failed:", error);
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((t) =>
            t.relativePath === nextRelativePath && t.rootPath === rootPath && t.imagePreview
              ? {
                  ...t,
                  loading: false,
                  imagePreview: {
                    ...t.imagePreview,
                    loading: false,
                    error: `读取失败：${toUiErrorMessage(error)}`,
                  },
                }
              : t,
          ),
        );
      }
    },
    [paneIndex, updatePaneActivePath, updatePaneTabs],
  );

  /**
   * 网页预览：在标签条内直接开 tab（与文件 tab 同一交互模型）。
   * about:blank 新标签页每次独立开（地址栏接管输入）；同 URL 已打开时聚焦既有 tab。
   * 子 webview 的创建 / keep-alive 由 surface 负责。
   */
  const openWebPreviewTab = useCallback(
    (rawUrl: string) => {
      const normalized = normalizeWebPreviewInput(rawUrl);
      if (!normalized) {
        message.warning("请输入有效的网页地址（http / https）");
        return;
      }
      const url = isWebPreviewBlankUrl(normalized) ? createWebPreviewNewTabUrl() : normalized;
      requestPaneCenterView(paneIndex, "files");
      const existing = isWebPreviewBlankUrl(url)
        ? undefined
        : fileEditorTabsRef.current.get(paneIndex)?.find((t) => t.relativePath === url && t.webPreview);
      if (existing?.webPreview) {
        updatePaneActivePath(paneIndex, () => url);
        return;
      }
      const slot: FileEditorTab = {
        relativePath: url,
        rootPath: "",
        content: "",
        originalContent: "",
        loading: false,
        focusLine: null,
        webPreview: {
          id: createWebPreviewTabId(),
          initialUrl: url,
          url,
          title: "",
          loading: true,
          canGoBack: false,
          canGoForward: false,
          zoom: WEB_PREVIEW_ZOOM_DEFAULT,
          error: null,
        },
      };
      updatePaneTabs(paneIndex, (prev) => [...prev, slot]);
      updatePaneActivePath(paneIndex, () => url);
    },
    [paneIndex, updatePaneActivePath, updatePaneTabs],
  );

  /** surface 把后端事件 / 轮询结果写回 tab 状态；无变化时保持引用相等。 */
  const updateWebPreviewTab = useCallback(
    (relativePath: string, patch: Partial<WebPreviewTabState>) => {
      updatePaneTabs(paneIndex, (prev) => {
        const idx = prev.findIndex((t) => t.relativePath === relativePath && t.webPreview);
        if (idx < 0) return prev;
        const tab = prev[idx]!;
        const current = tab.webPreview!;
        const keys = Object.keys(patch) as Array<keyof WebPreviewTabState>;
        if (!keys.some((key) => current[key] !== patch[key])) return prev;
        const next = [...prev];
        next[idx] = { ...tab, webPreview: { ...current, ...patch } };
        return next;
      });
    },
    [paneIndex, updatePaneTabs],
  );

  /**
   * 分支代码对比：在文件面板标签条内直接开 tab（与文件 / 网页标签页同一交互模型）。
   * 同一仓库复用既有分支对比 tab；若显式传入 baseRef / headRef 则同步更新对比目标。
   */
  const openBranchCompareTab = useCallback(
    (options?: {
      repositoryPath?: string;
      repositoryName?: string;
      baseRef?: string;
      headRef?: string;
      mode?: BranchCompareDiffMode;
    }) => {
      const rootPath = (options?.repositoryPath?.trim() || repositoryPath?.trim() || "");
      if (!rootPath) {
        missingFileRootMessage();
        return;
      }
      const tabPath = createBranchCompareTabPath(rootPath);
      requestPaneCenterView(paneIndex, "files");
      const existing = fileEditorTabsRef.current
        .get(paneIndex)
        ?.find((t) => t.relativePath === tabPath && t.branchCompare);
      if (existing?.branchCompare) {
        const nextBase = options?.baseRef?.trim();
        const nextHead = options?.headRef?.trim();
        const nextMode = options?.mode;
        if (nextBase || nextHead || nextMode) {
          const merged = {
            baseRef: nextBase ?? existing.branchCompare.baseRef,
            headRef: nextHead ?? existing.branchCompare.headRef,
            mode: nextMode ?? existing.branchCompare.mode,
          };
          writeRememberedBranchCompareSelection(rootPath, merged);
          updatePaneTabs(paneIndex, (prev) =>
            prev.map((t) =>
              t.relativePath === tabPath && t.branchCompare
                ? {
                    ...t,
                    branchCompare: {
                      ...t.branchCompare,
                      repositoryName: options?.repositoryName ?? t.branchCompare.repositoryName,
                      ...merged,
                    },
                  }
                : t,
            ),
          );
        }
        updatePaneActivePath(paneIndex, () => tabPath);
        return;
      }
      // 未显式指定分支时恢复该仓库上次选择的基准/对比分支（跨会话记忆）。
      const remembered = readRememberedBranchCompareSelection(rootPath);
      const initialBase = options?.baseRef?.trim() || remembered?.baseRef || "";
      const initialHead = options?.headRef?.trim() || remembered?.headRef || "";
      const initialMode = options?.mode ?? remembered?.mode ?? "three-dot";
      writeRememberedBranchCompareSelection(rootPath, {
        baseRef: initialBase,
        headRef: initialHead,
        mode: initialMode,
      });
      const slot: FileEditorTab = {
        relativePath: tabPath,
        rootPath,
        content: "",
        originalContent: "",
        loading: false,
        focusLine: null,
        branchCompare: {
          repositoryPath: rootPath,
          repositoryName: options?.repositoryName,
          baseRef: initialBase,
          headRef: initialHead,
          mode: initialMode,
        },
      };
      updatePaneTabs(paneIndex, (prev) => [...prev, slot]);
      updatePaneActivePath(paneIndex, () => tabPath);
    },
    [paneIndex, repositoryPath, updatePaneActivePath, updatePaneTabs],
  );

  const updateBranchCompareTab = useCallback(
    (relativePath: string, patch: Partial<BranchCompareTabState>) => {
      // 用户切换基准/对比分支或对比模式时，按仓库记住最新选择供下次打开恢复。
      if (patch.baseRef !== undefined || patch.headRef !== undefined || patch.mode !== undefined) {
        const current = fileEditorTabsRef.current
          .get(paneIndex)
          ?.find((t) => t.relativePath === relativePath && t.branchCompare)?.branchCompare;
        if (current) {
          writeRememberedBranchCompareSelection(current.repositoryPath, {
            baseRef: patch.baseRef ?? current.baseRef,
            headRef: patch.headRef ?? current.headRef,
            mode: patch.mode ?? current.mode,
          });
        }
      }
      updatePaneTabs(paneIndex, (prev) => {
        const idx = prev.findIndex((t) => t.relativePath === relativePath && t.branchCompare);
        if (idx < 0) return prev;
        const tab = prev[idx]!;
        const current = tab.branchCompare!;
        const keys = Object.keys(patch) as Array<keyof BranchCompareTabState>;
        if (!keys.some((key) => current[key] !== patch[key])) return prev;
        const next = [...prev];
        next[idx] = { ...tab, branchCompare: { ...current, ...patch } };
        return next;
      });
    },
    [paneIndex, updatePaneTabs],
  );

  const openRepositoryFile = useCallback(
    (relativePath: string, opts?: GitPanelOpenFileOptions) => {
      // 分支代码对比 tab（来自 Git 工具栏 / 分支切换器 / 编辑器顶栏）
      if (isBranchCompareTabPath(relativePath) || opts?.branchCompare) {
        openBranchCompareTab({
          repositoryPath: opts?.fileRootPath?.trim() || repositoryPath?.trim() || "",
          repositoryName: opts?.branchCompare?.repositoryName,
          baseRef: opts?.branchCompare?.baseRef,
          headRef: opts?.branchCompare?.headRef,
          mode: opts?.branchCompare?.mode,
        });
        return;
      }
      // 显式图片预览（如聊天/输入框图片附件直接预览）→ 右侧图片预览标签页（与浏览器一致）。
      if (opts?.imagePreview?.direct) {
        openRepositoryImageTab(relativePath, opts);
        return;
      }
      // 显式 http(s) / 新标签页地址 → 网页预览 tab（文件树 / Git 面板不会产出 URL，
      // 此分支服务于「打开网页」菜单 / 标签条入口、命令式 openFile(url) 等）。
      if (isWebPreviewUrl(relativePath)) {
        openWebPreviewTab(relativePath);
        return;
      }
      // 本地图片文件 → 右侧图片预览标签页（与浏览器 / 文档预览同一标签体系）。
      if (isImageFilePath(relativePath)) {
        openRepositoryImageTab(relativePath, opts);
        return;
      }
      // PDF / Word / Excel 优先走面板内预览标签页（只读），
      // 因此要排在 binary preview（弹窗）与系统默认应用兜底之前。
      if (isRepositoryDocumentPreviewPath(relativePath)) {
        openRepositoryDocumentTab(relativePath, opts);
        return;
      }
      if (isRepositoryBinaryPreviewPath(relativePath)) {
        void openRepositoryBinaryPreview(relativePath, opts);
        return;
      }
      if (isRepositoryExternalDefaultAppPath(relativePath)) {
        void openRepositoryExternalFile(relativePath, opts);
        return;
      }
      // 以下分支都会在编辑器打开内容（普通 tab / commit diff / git changes），
      // 切到「文件」视图。binary / external 已提前 return；editorVisible 未翻转时
      // ClaudeChat 渲染守卫仍显示消息视图，无空白。paneIndex 为目标 pane（hook 由
      // 对应 PaneEditorHost 持有，恒等于文件实际显示的 pane）。
      // 需求 / 快捷操作 / 终端已是独立 CenterView slot，打开文件不再关闭它们。
      requestPaneCenterView(paneIndex, "files");
      if (opts?.fromCommitCompare) {
        void loadCommitCompareDiffFile(
          relativePath,
          opts.fromCommitCompare.baseSha,
          opts.fromCommitCompare.headSha,
          opts,
        );
        return;
      }
      if (opts?.fromCommit) {
        void loadCommitDiffFile(relativePath, opts.fromCommit.sha, opts);
        return;
      }
      if (opts?.fromGitChanges) {
        void loadGitDiffFile(relativePath, opts.fromGitChanges, opts);
        return;
      }
      void loadEditorFile(relativePath, opts);
    },
    [openBranchCompareTab, openRepositoryImageTab, openWebPreviewTab, openRepositoryDocumentTab, paneIndex, loadEditorFile, loadCommitCompareDiffFile, loadCommitDiffFile, loadGitDiffFile, openRepositoryBinaryPreview, openRepositoryExternalFile, requestPaneCenterView, repositoryPath],
  );

  const closeFileEditorPanel = useCallback(() => {
    // per-pane: dirtyCount 与 clearAll 只清当前 pane。
    const ownTabs = fileEditorTabsRef.current.get(paneIndex) ?? [];
    const dirtyCount = ownTabs.filter((t) => {
      const pending = pendingTabContentRef.current.get(pendingKey(paneIndex, t.relativePath));
      return isFileEditorTabDirty(t, pending);
    }).length;
    const clearAll = () => {
      for (const t of ownTabs) {
        if (t.webPreview) destroyWebPreview(t.webPreview.id);
        clearFileEditorTabViewState(
          fileEditorViewStateKey({ paneIndex, rootPath: t.rootPath, relativePath: t.relativePath }),
        );
      }
      updatePaneTabs(paneIndex, () => []);
      updatePaneActivePath(paneIndex, () => null);
      setEditorSaving(false);
      setMdPreviewByPath((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const t of ownTabs) {
          const k = previewKey(t.rootPath, t.relativePath);
          if (k in next) {
            delete next[k];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };
    if (dirtyCount === 0) {
      clearAll();
      return;
    }
    Modal.confirm({
      title: "关闭文件编辑面板？",
      content:
        dirtyCount === 1
          ? "当前有 1 个文件未保存，关闭后将丢失修改。"
          : `有 ${dirtyCount} 个文件未保存，关闭后将丢失修改。`,
      okText: "仍要关闭",
      okType: "danger",
      cancelText: "取消",
      centered: true,
      onOk: clearAll,
    });
  }, [paneIndex, updatePaneActivePath, updatePaneTabs]);

  const closeFileEditorTab = useCallback(
    (relativePath: string, e?: MouseEvent) => {
      e?.stopPropagation();
      const tab = fileEditorTabsRef.current
        .get(paneIndex)
        ?.find((t) => t.relativePath === relativePath);
      if (!tab) {
        return;
      }
      const pending = pendingTabContentRef.current.get(pendingKey(paneIndex, relativePath));
      if (isFileEditorTabDirty(tab, pending)) {
        Modal.confirm({
          title: "关闭文件标签？",
          content: `「${relativePath}」有未保存修改，关闭后将丢失。`,
          okText: "仍要关闭",
          okType: "danger",
          cancelText: "取消",
          centered: true,
          onOk: () => {
            flushPendingTabContent(relativePath);
            removeFileEditorTab(relativePath);
          },
        });
        return;
      }
      flushPendingTabContent(relativePath);
      removeFileEditorTab(relativePath);
    },
    [paneIndex, flushPendingTabContent, removeFileEditorTab],
  );

  const saveEditor = useCallback(async () => {
    if (!fileEditorActivePath) {
      return;
    }
    const tab = fileEditorTabsRef.current
      .get(paneIndex)
      ?.find((t) => t.relativePath === fileEditorActivePath);
    if (!tab || tab.loading) {
      return;
    }
    // 文档预览 / 图片预览 / 网页预览 / 分支对比 tab 只读：content 恒为空串，绝不能落到写入路径上。
    if (tab.documentPreview || tab.imagePreview || tab.webPreview || tab.branchCompare) {
      return;
    }
    const saveKey = pendingKey(paneIndex, fileEditorActivePath);
    const content = pendingTabContentRef.current.get(saveKey) ?? tab.content;
    const rootPath = tab.rootPath.trim();
    if (!rootPath) {
      missingFileRootMessage();
      return;
    }
    if (tab.gitDiffSection === "staged") {
      message.info("暂存区与上一版本的对比为只读；要修改文件请在工作区编辑并保存。");
      return;
    }
    setEditorSaving(true);
    savingPathsRef.current.add(fileEditorActivePath);
    try {
      await writeProjectRelativeFile(rootPath, fileEditorActivePath, content);
      pendingTabContentRef.current.delete(saveKey);
      const timer = tabContentDebounceRef.current.get(saveKey);
      if (timer != null) {
        window.clearTimeout(timer);
        tabContentDebounceRef.current.delete(saveKey);
      }
      updatePaneTabs(paneIndex, (prev) =>
        prev.map((t) =>
          t.relativePath === fileEditorActivePath
            ? {
                ...t,
                content,
                originalContent: content,
                externalChanged: false,
                externalDeleted: false,
              }
            : t,
        ),
      );
      refreshGitRepositoryUi(rootPath);
      if (/\.(?:java|kt|xml)$/i.test(fileEditorActivePath)) {
        clearJavaNavigationFileCache();
        void invalidateJavaWorkspaceIndex(rootPath);
      }
    } catch (error) {
      console.error("Failed to save file:", error);
      message.error(`保存失败：${fileEditorActivePath}`);
    } finally {
      savingPathsRef.current.delete(fileEditorActivePath);
      setEditorSaving(false);
    }
  }, [fileEditorActivePath, paneIndex, updatePaneTabs]);

  /** 清掉指定 tab 待写入的防抖内容与定时器，用于外部刷新覆盖内容前避免残留 flush 覆盖。 */
  const discardTabPendingContent = useCallback(
    (relativePath: string) => {
      const key = pendingKey(paneIndex, relativePath);
      pendingTabContentRef.current.delete(key);
      const timer = tabContentDebounceRef.current.get(key);
      if (timer != null) {
        window.clearTimeout(timer);
        tabContentDebounceRef.current.delete(key);
      }
    },
    [paneIndex],
  );

  /** 用磁盘内容覆盖一个干净 tab 的内容（含大文件 startTransition、contentVersion 自增）。 */
  const applyExternalDiskContent = useCallback(
    (relativePath: string, disk: string, diskStat?: ProjectRelativeFileStat) => {
      discardTabPendingContent(relativePath);
      const apply = () => {
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((t) =>
            t.relativePath === relativePath
              ? {
                  ...t,
                  content: disk,
                  originalContent: disk,
                  loading: false,
                  externalChanged: false,
                  externalDeleted: false,
                  contentReleased: false,
                  contentVersion: (t.contentVersion ?? 0) + 1,
                  diskStat: diskStat ?? t.diskStat,
                }
              : t,
          ),
        );
      };
      if (isMonacoLargeFileContent(disk)) {
        startTransition(apply);
      } else {
        apply();
      }
    },
    [paneIndex, discardTabPendingContent, updatePaneTabs],
  );

  /**
   * 刷新所有（或某仓库下）已打开的普通 tab，用磁盘最新内容对齐。
   * - 合并节流 EDITOR_EXTERNAL_REFRESH_THROTTLE_MS。
   * - 跳过 loading / diff 只读视图 / 正在保存的 tab。
   * - 干净 tab 静默覆盖；脏 tab 仅打 externalChanged 标记；删除打 externalDeleted。
   * 用 refreshGenerationRef 丢弃过期异步读结果，避免竞态覆盖。
   * 多 pane 化后：每 pane 各持一份 hook，自身只刷自己 pane 的 tab。
   */
  const refreshOpenEditorTabsFromDisk = useCallback(
    (opts?: { repoPath?: string; trigger: "git-changed" | "focus" | "poll" }) => {
      // 窗口隐藏时，git-changed 触发的刷新延迟到回焦/轮询统一处理。
      if (opts?.trigger === "git-changed" && typeof document !== "undefined" && document.hidden) {
        return;
      }
      // 合并待执行刷新范围：focus/poll 为全量(null)；git-changed 为限定仓库（空则全量）。
      // 后到的限定刷新不会降级已排队的全量；不同限定仓库升级为全量，避免多仓库漏刷。
      const incomingScope =
        opts?.trigger === "git-changed" ? opts.repoPath?.trim() || null : null;
      // git-changed 后丢掉短缓存，避免 gutter/Diff 读到旧 HEAD blob。
      if (opts?.trigger === "git-changed") {
        clearGitShowRevisionCache();
      }
      pendingRefreshScopeRef.current = mergeEditorRefreshScope(
        pendingRefreshScopeRef.current,
        incomingScope,
      );
      // 一律先 stat：mtime/size 未变则跳过全文 IPC（focus/git-changed/poll 同策略）。
      // 无 diskStat 或 fingerprint 变化时仍会全文重读。
      if (refreshTimerRef.current != null) {
        clearTimeout(refreshTimerRef.current);
      }
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        const scheduledScope = pendingRefreshScopeRef.current;
        pendingRefreshScopeRef.current = undefined;
        if (scheduledScope === undefined) return;
        const generation = ++refreshGenerationRef.current;
        const repoPath = scheduledScope ?? "";
        const snapshot = (fileEditorTabsRef.current.get(paneIndex) ?? []).filter((tab) => {
          if (tab.loading) return false;
          if (tab.diffOriginal !== undefined) return false;
          // 文档预览 / 图片预览 tab 没有可对比的正文，外部变更由「重新加载」按钮显式触发。
          if (tab.documentPreview || tab.imagePreview) return false;
          // 网页预览 tab 渲染远程页面，与磁盘无关。
          if (tab.webPreview) return false;
          // 分支对比 tab 对比 Git 提交，与工作区磁盘刷新无关。
          if (tab.branchCompare) return false;
          if (savingPathsRef.current.has(tab.relativePath)) return false;
          if (repoPath && tab.rootPath.trim() !== repoPath) return false;
          return true;
        });
        if (snapshot.length === 0) return;
        void Promise.allSettled(
          snapshot.map(async (tab) => {
            const activePath = fileEditorActivePathRef.current.get(paneIndex) ?? null;
            const releasedInactive =
              Boolean(tab.contentReleased) && tab.relativePath !== activePath;
            try {
              // 已释放正文的非活跃 large+ tab：只维护 diskStat，绝不把正文重新灌进内存。
              if (releasedInactive) {
                const stat = await statProjectRelativeFile(tab.rootPath, tab.relativePath);
                if (editorDiskStatUnchanged(tab.diskStat, stat)) {
                  return {
                    tab,
                    disk: null,
                    oversized: false as const,
                    skipped: true as const,
                    fingerprintOnly: false as const,
                    diskStat: stat,
                    missing: false as const,
                  };
                }
                return {
                  tab,
                  disk: null,
                  oversized: false as const,
                  skipped: false as const,
                  fingerprintOnly: true as const,
                  diskStat: stat,
                  missing: false as const,
                };
              }
              // 先轻量 stat；mtime/size 未变则跳过全文 IPC（尤其惠及 large/huge）。
              const stat = await statProjectRelativeFile(tab.rootPath, tab.relativePath);
              if (editorDiskStatUnchanged(tab.diskStat, stat)) {
                return {
                  tab,
                  disk: null,
                  oversized: false as const,
                  skipped: true as const,
                  fingerprintOnly: false as const,
                  diskStat: stat,
                  missing: false as const,
                };
              }
              const loaded = await readProjectRelativeFileForEditor(
                tab.rootPath,
                tab.relativePath,
              );
              return {
                tab,
                disk: loaded.content,
                oversized: false as const,
                skipped: false as const,
                fingerprintOnly: false as const,
                diskStat: { byteLen: loaded.byteLen, mtimeMs: loaded.mtimeMs },
                missing: false as const,
              };
            } catch (error) {
              // 文件长大超过编辑器上限：保留当前内容，不误标删除。
              if (isEditorFileTooLargeError(error)) {
                return {
                  tab,
                  disk: null,
                  oversized: true as const,
                  skipped: false as const,
                  fingerprintOnly: false as const,
                  diskStat: undefined,
                  missing: false as const,
                };
              }
              return {
                tab,
                disk: null,
                oversized: false as const,
                skipped: false as const,
                fingerprintOnly: false as const,
                diskStat: undefined,
                missing: releasedInactive,
              };
            }
          }),
        ).then((results) => {
          if (generation !== refreshGenerationRef.current) return;
          for (const result of results) {
            if (result.status !== "fulfilled") continue;
            const { tab, disk, oversized, skipped, diskStat, fingerprintOnly, missing } =
              result.value;
            if (oversized || skipped) continue;
            // apply 前再次校验：tab 可能已被关闭或切换为 diff 视图。
            const current = fileEditorTabsRef.current
              .get(paneIndex)
              ?.find((t) => t.relativePath === tab.relativePath);
            if (!current || current.loading || current.diffOriginal !== undefined) continue;
            if (savingPathsRef.current.has(tab.relativePath)) continue;

            if (fingerprintOnly && diskStat) {
              if (!editorDiskStatUnchanged(current.diskStat, diskStat)) {
                updatePaneTabs(paneIndex, (prev) =>
                  prev.map((t) =>
                    t.relativePath === tab.relativePath ? { ...t, diskStat } : t,
                  ),
                );
              }
              continue;
            }

            // 已释放且非活跃：stat 失败视为外部删除（不走 plan，避免空 original 误判）。
            // 若结果到达时 tab 已重新激活并灌回正文，丢弃该过期 missing，避免误标删除。
            if (missing) {
              if (current.contentReleased) {
                updatePaneTabs(paneIndex, (prev) =>
                  prev.map((t) =>
                    t.relativePath === tab.relativePath
                      ? { ...t, externalDeleted: true, externalChanged: false }
                      : t,
                  ),
                );
              }
              continue;
            }

            const pending = pendingTabContentRef.current.get(
              pendingKey(paneIndex, tab.relativePath),
            );
            const effectiveContent = pending ?? tab.content;
            const decision = planEditorTabRefresh({
              tab,
              effectiveContent,
              diskContent: disk,
              isSaving: savingPathsRef.current.has(tab.relativePath),
            });
            if (decision.kind === "skip") continue;
            switch (decision.kind) {
              case "unchanged":
                // 内容未变但可能缺 fingerprint：补齐 diskStat 供后续轮询短路。
                if (diskStat && !current.diskStat) {
                  updatePaneTabs(paneIndex, (prev) =>
                    prev.map((t) =>
                      t.relativePath === tab.relativePath ? { ...t, diskStat } : t,
                    ),
                  );
                }
                continue;
              case "reload-clean":
                applyExternalDiskContent(tab.relativePath, decision.disk, diskStat);
                continue;
              case "mark-external-changed":
                updatePaneTabs(paneIndex, (prev) =>
                  prev.map((t) =>
                    t.relativePath === tab.relativePath
                      ? { ...t, externalChanged: true, externalDeleted: false }
                      : t,
                  ),
                );
                continue;
              case "external-deleted":
                updatePaneTabs(paneIndex, (prev) =>
                  prev.map((t) =>
                    t.relativePath === tab.relativePath
                      ? { ...t, externalDeleted: true, externalChanged: false }
                      : t,
                  ),
                );
                continue;
              case "clear-external-flag":
                updatePaneTabs(paneIndex, (prev) =>
                  prev.map((t) =>
                    t.relativePath === tab.relativePath
                      ? { ...t, externalChanged: false, externalDeleted: false }
                      : t,
                  ),
                );
                continue;
              default:
                continue;
            }
          }
        });
      }, EDITOR_EXTERNAL_REFRESH_THROTTLE_MS);
    },
    [applyExternalDiskContent, paneIndex, updatePaneTabs],
  );

  /** 用户点「重新加载」：强制用磁盘内容覆盖（即使 tab 脏）。也用于 contentReleased 再激活灌回。 */
  const reloadEditorTabFromDisk = useCallback(
    async (relativePath: string) => {
      const tab = fileEditorTabsRef.current
        .get(paneIndex)
        ?.find((t) => t.relativePath === relativePath);
      if (!tab || tab.loading) return;
      // 网页预览 tab：重新加载远程页面（rootPath 为空，不能走下面的磁盘路径）。
      if (tab.webPreview) {
        const webTabId = tab.webPreview.id;
        updateWebPreviewTab(relativePath, { loading: true, error: null });
        void reloadWebPreview(webTabId).catch(() => {
          updateWebPreviewTab(relativePath, { loading: false });
        });
        return;
      }
      // 分支对比 tab：递增 refreshNonce 触发分支列表与差异重新拉取。
      if (tab.branchCompare) {
        updateBranchCompareTab(relativePath, {
          refreshNonce: (tab.branchCompare.refreshNonce ?? 0) + 1,
        });
        return;
      }
      const rootPath = tab.rootPath.trim();
      if (!rootPath) {
        missingFileRootMessage();
        return;
      }
      // 文档预览 tab：重新读二进制并重解析（产物被重新生成后手动刷新）。
      if (tab.documentPreview) {
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((t) => (t.relativePath === relativePath ? { ...t, loading: true } : t)),
        );
        await loadRepositoryDocumentTab(relativePath, rootPath);
        return;
      }
      // 图片预览 tab：从磁盘重新读取图片（direct URL 模式无需重读磁盘）。
      if (tab.imagePreview) {
        if (tab.imagePreview.direct) return;
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((t) =>
            t.relativePath === relativePath && t.imagePreview
              ? { ...t, imagePreview: { ...t.imagePreview, loading: true, error: null } }
              : t,
          ),
        );
        await loadRepositoryImageTab(relativePath, rootPath);
        return;
      }
      const rehydratingReleased = Boolean(tab.contentReleased);
      if (rehydratingReleased) {
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((t) =>
            t.relativePath === relativePath ? { ...t, loading: true } : t,
          ),
        );
      }
      try {
        const loaded = await readProjectRelativeFileForEditor(rootPath, relativePath);
        const current = fileEditorTabsRef.current
          .get(paneIndex)
          ?.find((t) => t.relativePath === relativePath);
        // 再激活灌回时 loading=true 是预期态，仍允许写入；其它路径保持原守卫。
        if (
          !current ||
          current.diffOriginal !== undefined ||
          (current.loading && !rehydratingReleased)
        ) {
          return;
        }
        applyExternalDiskContent(relativePath, loaded.content, {
          byteLen: loaded.byteLen,
          mtimeMs: loaded.mtimeMs,
        });
      } catch (error) {
        console.error("Failed to reload file from disk:", error);
        if (isEditorFileTooLargeError(error)) {
          const absPath = joinRepositoryAbsolutePath(rootPath, relativePath);
          void openInFinder(absPath).catch(() => undefined);
          message.error(`文件过大（超过 4MB），已用系统应用打开：${relativePath}`);
          if (rehydratingReleased) {
            updatePaneTabs(paneIndex, (prev) =>
              prev.map((t) =>
                t.relativePath === relativePath
                  ? { ...t, loading: false, contentReleased: true }
                  : t,
              ),
            );
          }
          return;
        }
        updatePaneTabs(paneIndex, (prev) =>
          prev.map((t) =>
            t.relativePath === relativePath
              ? {
                  ...t,
                  loading: false,
                  externalDeleted: true,
                  externalChanged: false,
                }
              : t,
          ),
        );
        message.error(`重新加载失败：${relativePath}`);
      }
    },
    [applyExternalDiskContent, loadRepositoryDocumentTab, paneIndex, updateBranchCompareTab, updatePaneTabs, updateWebPreviewTab],
  );
  reloadEditorTabFromDiskRef.current = reloadEditorTabFromDisk;

  // 监听后端文件系统变更事件（notify watcher 发出 git-changed），刷新所属仓库的已打开 tab。
  useEffect(() => {
    if (!editorVisible) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    if (!isEditorTauriIpcAlive()) return;
    void listen<{ path?: string }>("git-changed", (event) => {
      const repoPath = event.payload?.path?.trim() ?? "";
      refreshOpenEditorTabsFromDisk({ repoPath, trigger: "git-changed" });
    })
      .then((fn) => {
        if (cancelled) {
          safeUnlisten(fn);
          return;
        }
        unlisten = fn;
      })
      .catch(() => {
        /* 非 Tauri 环境或监听失败，忽略；聚焦兜底仍可用 */
      });
    return () => {
      cancelled = true;
      safeUnlisten(unlisten);
    };
  }, [editorVisible, refreshOpenEditorTabsFromDisk]);

  // 窗口聚焦兜底：watcher 仅由 Git 面板启动，未挂载时无事件；回焦时直接重读磁盘刷新所有 tab。
  useEffect(() => {
    if (!editorVisible) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    // getCurrentWindow() 会同步读取 window.__TAURI_INTERNALS__.metadata；非 Tauri / CDP 监控
    // 环境下该对象为 undefined，会**同步**抛错（发生在 Promise 创建前，.catch() 无法兜底），
    // 未捕获时冒泡触发 React ErrorBoundary。故先做环境守卫。
    if (!isEditorTauriIpcAlive()) return;
    try {
      void getCurrentWindow()
        .onFocusChanged(({ payload: focused }) => {
          if (!focused) return;
          refreshOpenEditorTabsFromDisk({ trigger: "focus" });
        })
        .then((fn) => {
          if (cancelled) {
            safeUnlisten(fn);
            return;
          }
          unlisten = fn;
        })
        .catch(() => {
          /* 非 Tauri 测试环境忽略 */
        });
    } catch {
      /* 同步抛错（IPC 桥缺失）时忽略 */
      return;
    }
    return () => {
      cancelled = true;
      safeUnlisten(unlisten);
    };
  }, [editorVisible, refreshOpenEditorTabsFromDisk]);

  // 前台轮询兜底：watcher 仅由 Git 面板启动，面板未挂载时无 git-changed 事件；
  // 窗口持续聚焦在前台也不会触发 focus 兜底。故在编辑器可见且页面可见时低频轮询，
  // 确保外部修改（含多仓库、子工作区 tab）最终被刷新。轮询为全量范围，与 git-changed
  // 限定刷新经 mergeEditorRefreshScope 合并，不会互相降级。
  useEffect(() => {
    if (!editorVisible) return;
    return startAdaptiveInterval(() => {
      refreshOpenEditorTabsFromDisk({ trigger: "poll" });
    }, EDITOR_FOREGROUND_POLL_MS, EDITOR_FOREGROUND_POLL_MS * 4);
  }, [editorVisible, refreshOpenEditorTabsFromDisk]);

  useEffect(
    () => () => {
      if (refreshTimerRef.current != null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    },
    [],
  );

  /**
   * 非活跃、干净的文本 tab：大文件总是释放；普通文本仅保留最近少量热标签，
   * 其余释放正文仅保留元数据。再次激活时由 setFileEditorActivePath / loadEditorFile 重读。
   */
  const releaseInactiveCleanTabs = useCallback(
    (maxWarmInactive: number) => {
      const activePath = fileEditorActivePathRef.current.get(paneIndex) ?? null;
      const tabs = fileEditorTabsRef.current.get(paneIndex) ?? [];
      const toRelease = collectReleasableInactiveTextTabPaths({
        tabs,
        activePath,
        maxWarmInactive,
        recentOrder: recentTabPathsRef.current,
        getPendingContent: (relativePath) =>
          pendingTabContentRef.current.get(pendingKey(paneIndex, relativePath)),
      });
      if (toRelease.length === 0) return;
      const releaseSet = new Set(toRelease);
      for (const relativePath of toRelease) {
        discardTabPendingContent(relativePath);
      }
      updatePaneTabs(paneIndex, (prev) => {
        let changed = false;
        const next = prev.map((tab) => {
          if (!releaseSet.has(tab.relativePath)) return tab;
          // 再次确认仍符合释放条件（延迟窗口内可能又被激活/弄脏）。
          const pending = pendingTabContentRef.current.get(
            pendingKey(paneIndex, tab.relativePath),
          );
          if (
            tab.relativePath === (fileEditorActivePathRef.current.get(paneIndex) ?? null)
            || tab.contentReleased
            || tab.loading
            || tab.diffOriginal !== undefined
            || tab.imagePreview
            || tab.documentPreview
            || tab.webPreview
            || tab.branchCompare
            || isFileEditorTabDirty(tab, pending)
          ) {
            return tab;
          }
          changed = true;
          return {
            ...tab,
            content: EMPTY_RELEASED_CONTENT,
            originalContent: EMPTY_RELEASED_CONTENT,
            contentReleased: true,
          };
        });
        return changed ? next : prev;
      });
    },
    [discardTabPendingContent, paneIndex, updatePaneTabs],
  );

  useEffect(() => {
    const activePath = fileEditorActivePath;
    if (activePath) {
      recentTabPathsRef.current = [
        activePath,
        ...recentTabPathsRef.current.filter((p) => p !== activePath),
      ].slice(0, 12);
    }
    const maxWarmInactive = isCurrentPrimaryMainWorkspaceWindowSync() ? 3 : 1;
    const timer = window.setTimeout(() => {
      releaseInactiveCleanTabs(maxWarmInactive);
    }, EDITOR_LARGE_CONTENT_RELEASE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [fileEditorActivePath, fileEditorTabs, releaseInactiveCleanTabs]);

  useEffect(() => {
    return subscribeWindowMemoryReclaim((level) => {
      releaseInactiveCleanTabs(level === "hidden" ? 0 : 1);
    });
  }, [releaseInactiveCleanTabs]);

  /**
   * per-pane 化后：layout 端持有一份"按 paneIndex 取 setter 闭包"的 map
   * （见 `AppWorkspaceLayout` 的 `paneProviderMap`）。这里的 setter 只改
   * 当前 hook 实例的 pane，保持原签名以便 layout 直接接入。
   *
   * 必须用 `useCallback` 稳定引用：`AppWorkspaceLayout` 的 `panelContextValue`
   * useMemo 依赖本 setter，若每次渲染为新箭头会让 `panelContextValue` 每渲染变新引用，
   * 进而触发 `setCenterAuxPanelsNodeForPane` 所在 useEffect（依赖 panelContextValue）
   * 每渲染重跑 → 每次写入新 JSX 节点 → version++ → 重渲 → 死循环
   * （编辑器可见时才暴露，因 editorVisible=false 走 null 早退分支被 current===node 守卫挡住）。
   */
  const setFileEditorActivePath = useCallback(
    (path: string | null) => {
      updatePaneActivePath(paneIndex, () => path);
      if (!path) return;
      const tab = fileEditorTabsRef.current
        .get(paneIndex)
        ?.find((t) => t.relativePath === path);
      if (!tab?.contentReleased || tab.loading) return;
      void reloadEditorTabFromDisk(path);
    },
    [paneIndex, reloadEditorTabFromDisk, updatePaneActivePath],
  );

  return {
    closeFileEditorPanel,
    closeFileEditorTab,
    closeRepositoryBinaryPreview,
    editorDirty,
    editorSaving,
    editorVisible,
    fileEditorActivePath,
    fileEditorTabs,
    mdPreviewByPath,
    navigateRepositoryImagePreview,
    navigateRepositoryImageTab,
    openBranchCompareTab,
    openRepositoryFile,
    openWebPreviewTab,
    refreshOpenEditorTabsFromDisk,
    reloadEditorTabFromDisk,
    repositoryBinaryPreview,
    saveEditor,
    setEditorTabMdPreview,
    setFileEditorActivePath,
    updateBranchCompareTab,
    updateFileEditorTabContent,
    updateWebPreviewTab,
  };
}

/**
 * md 文件预览状态的纯函数 reducer。
 *
 * 键空间约定：`previewKey(rootPath, relativePath) = ${rootPath}::${relativePath}`。
 * 真值/幂等/删除行为与 hook 内 `setEditorTabMdPreview` 1:1 对应，但作为不依赖 React 渲染
 * 的纯函数导出，便于单测直接覆盖写入/删除/跨 rootPath 同 relativePath 不互覆盖等键空间语义。
 *
 * - `value === true`：写入该 key。同 key 二次写 true 引用不变，保留 useState 合并稳定性。
 * - `value === false`：删除该 key。不存在的 key 上写 false 引用不变。
 */
export function mdPreviewReducer(
  prev: Record<string, boolean>,
  args: { rootPath: string; relativePath: string; value: boolean },
): Record<string, boolean> {
  const key = previewKey(args.rootPath, args.relativePath);
  if (args.value) {
    return prev[key] === true ? prev : { ...prev, [key]: true };
  }
  if (prev[key] === undefined) return prev;
  const next = { ...prev };
  delete next[key];
  return next;
}

/**
 * 将新激活的 tab 路径记录到 MRU 历史栈尾部（最新激活在末尾，去重）。
 * 若 path 为空或已位于栈尾，则返回原引用以保持幂等。
 */
export function recordFileEditorTabHistory(
  history: readonly string[],
  activePath: string | null,
): string[] {
  if (!activePath) return history as string[];
  if (history.length > 0 && history[history.length - 1] === activePath) {
    return history as string[];
  }
  const next = history.filter((item) => item !== activePath);
  next.push(activePath);
  return next;
}

/**
 * 从 MRU 历史栈中裁剪掉已不在当前打开标签列表中的路径。
 */
export function pruneFileEditorTabHistory(
  history: readonly string[],
  remainingTabs: readonly Pick<FileEditorTab, "relativePath">[],
): string[] {
  if (remainingTabs.length === 0) return [];
  const openPaths = new Set(remainingTabs.map((tab) => tab.relativePath));
  return history.filter((path) => openPaths.has(path));
}

/**
 * 关闭 `closedPath` 后，决定下一个应激活的 tab 与更新后的 MRU 历史栈：
 * 1. 若剩余 tabs 为空，返回 null；
 * 2. 若关闭的不是当前激活 tab，且原激活 tab 仍在剩余 tabs 中，保持不变；
 * 3. 若关闭的是当前激活 tab，优先回到 MRU 历史栈中最近一次打开/激活的剩余文件；
 * 4. 若历史栈中无可用记录（极端兜底），回退到关闭位置相邻的 tab（优先左侧，其次新的首项）。
 */
export function resolveNextActivePathAfterTabClose(args: {
  prevTabs: readonly Pick<FileEditorTab, "relativePath">[];
  closedPath: string;
  currentActivePath: string | null;
  activeHistory: readonly string[];
}): {
  nextActivePath: string | null;
  nextHistory: string[];
} {
  const closedIndex = args.prevTabs.findIndex((tab) => tab.relativePath === args.closedPath);
  const nextTabs =
    closedIndex >= 0
      ? args.prevTabs.filter((tab) => tab.relativePath !== args.closedPath)
      : args.prevTabs;
  const prunedHistory = pruneFileEditorTabHistory(args.activeHistory, nextTabs);

  if (nextTabs.length === 0) {
    return { nextActivePath: null, nextHistory: [] };
  }

  const openPaths = new Set(nextTabs.map((tab) => tab.relativePath));

  if (
    args.currentActivePath &&
    args.currentActivePath !== args.closedPath &&
    openPaths.has(args.currentActivePath)
  ) {
    return {
      nextActivePath: args.currentActivePath,
      nextHistory: recordFileEditorTabHistory(prunedHistory, args.currentActivePath),
    };
  }

  for (let i = prunedHistory.length - 1; i >= 0; i -= 1) {
    const candidate = prunedHistory[i]!;
    if (openPaths.has(candidate)) {
      return {
        nextActivePath: candidate,
        nextHistory: recordFileEditorTabHistory(prunedHistory, candidate),
      };
    }
  }

  const fallbackIndex = closedIndex > 0 ? Math.min(closedIndex - 1, nextTabs.length - 1) : 0;
  const fallbackPath = nextTabs[fallbackIndex]!.relativePath;
  return {
    nextActivePath: fallbackPath,
    nextHistory: recordFileEditorTabHistory(prunedHistory, fallbackPath),
  };
}
