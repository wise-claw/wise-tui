import type * as Monaco from "monaco-editor";
import type { editor as MonacoEditorNamespace } from "monaco-editor";

export interface DomScrollSnapshot {
  scrollTop: number;
  scrollLeft: number;
}

export interface MonacoViewSnapshot {
  scrollTop: number;
  scrollLeft: number;
  viewState?: MonacoEditorNamespace.ICodeEditorViewState | null;
  position?: Monaco.IPosition | null;
  selection?: Monaco.ISelection | null;
  /**
   * 最近一次已应用过的 focusLine 标识（`${relativePath}:${line}`）。
   * 跨卸载重挂（文件 ↔ 消息）时用于区分「此前已跳转过，应保留用户后续滚动位置」
   * 与「外部新请求跳转到另一行」。
   */
  lastAppliedFocusKey?: string | null;
}

export interface DiffViewSnapshot {
  originalScrollTop: number;
  originalScrollLeft: number;
  modifiedScrollTop: number;
  modifiedScrollLeft: number;
}

export interface FileEditorTabViewState {
  monaco?: MonacoViewSnapshot;
  diff?: DiffViewSnapshot;
  /** `.md` / `.markdown` / `.svg` / `.html` 画布视口滚动位置（`.app-canvas__viewport`） */
  canvasViewport?: DomScrollSnapshot;
  /** 画布文件是否处于画布/预览态（跨文件 ↔ 消息切换不回退到默认态） */
  canvasRequested?: boolean;
  /** 画布缩放百分比（与滚动偏移配套恢复，避免缩放复位引起偏移失真） */
  canvasZoom?: number;
  /** 非画布 Markdown 预览（`.mdx` 等，`.app-file-editor-md-preview`）滚动位置 */
  mdPreview?: DomScrollSnapshot;
  /** 文档预览正文容器（`.app-document-preview__body`）滚动位置 */
  documentBody?: DomScrollSnapshot;
}

const MAX_VIEW_STATE_ENTRIES = 200;

/**
 * 文件编辑器 tab 视图/滚动状态内存存储（非响应式 Map，滚动过程零 React 重渲）。
 *
 * `ClaudeChat` 在切离「文件」视图（切到「消息」等）时会主动卸载 `panelBelowMessages`
 * 以释放 Monaco / DiffEditor 与避免视觉穿透；本 store 负责在卸载与重挂、切 tab、
 * 以及 md 画布/源码切换期间保留各文件之前的阅读与滚动位置。
 */
const viewStateByKey = new Map<string, FileEditorTabViewState>();

function clampScroll(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return value > 0 ? value : 0;
}

function touchEntry(key: string, value: FileEditorTabViewState): void {
  if (viewStateByKey.has(key)) {
    viewStateByKey.delete(key);
  }
  viewStateByKey.set(key, value);
  while (viewStateByKey.size > MAX_VIEW_STATE_ENTRIES) {
    const oldestKey = viewStateByKey.keys().next().value;
    if (oldestKey === undefined) break;
    viewStateByKey.delete(oldestKey);
  }
}

export function fileEditorViewStateKey(args: {
  paneIndex: number;
  rootPath: string | null | undefined;
  relativePath: string;
}): string {
  const pane = Number.isFinite(args.paneIndex) ? Math.floor(args.paneIndex) : 0;
  const root = (args.rootPath ?? "").trim();
  return `${pane}::${root}::${args.relativePath}`;
}

export function getFileEditorTabViewState(key: string): FileEditorTabViewState | undefined {
  return viewStateByKey.get(key);
}

export function updateFileEditorTabViewState(
  key: string,
  patch: Partial<FileEditorTabViewState>,
): void {
  const prev = viewStateByKey.get(key);
  const next: FileEditorTabViewState = { ...prev, ...patch };
  if (patch.canvasViewport) {
    next.canvasViewport = {
      scrollTop: clampScroll(patch.canvasViewport.scrollTop),
      scrollLeft: clampScroll(patch.canvasViewport.scrollLeft),
    };
  }
  if (patch.mdPreview) {
    next.mdPreview = {
      scrollTop: clampScroll(patch.mdPreview.scrollTop),
      scrollLeft: clampScroll(patch.mdPreview.scrollLeft),
    };
  }
  if (patch.documentBody) {
    next.documentBody = {
      scrollTop: clampScroll(patch.documentBody.scrollTop),
      scrollLeft: clampScroll(patch.documentBody.scrollLeft),
    };
  }
  touchEntry(key, next);
}

export function updateFileEditorMonacoViewState(
  key: string,
  patch: Partial<MonacoViewSnapshot>,
): void {
  const prev = viewStateByKey.get(key);
  const prevMonaco = prev?.monaco;
  const nextMonaco: MonacoViewSnapshot = {
    scrollTop: clampScroll(patch.scrollTop ?? prevMonaco?.scrollTop ?? 0),
    scrollLeft: clampScroll(patch.scrollLeft ?? prevMonaco?.scrollLeft ?? 0),
    viewState: "viewState" in patch ? patch.viewState : prevMonaco?.viewState,
    position: "position" in patch ? patch.position : prevMonaco?.position,
    selection: "selection" in patch ? patch.selection : prevMonaco?.selection,
    lastAppliedFocusKey:
      "lastAppliedFocusKey" in patch
        ? patch.lastAppliedFocusKey
        : prevMonaco?.lastAppliedFocusKey,
  };
  touchEntry(key, { ...prev, monaco: nextMonaco });
}

export function updateFileEditorDiffViewState(
  key: string,
  patch: Partial<DiffViewSnapshot>,
): void {
  const prev = viewStateByKey.get(key);
  const prevDiff = prev?.diff;
  const nextDiff: DiffViewSnapshot = {
    originalScrollTop: clampScroll(patch.originalScrollTop ?? prevDiff?.originalScrollTop ?? 0),
    originalScrollLeft: clampScroll(patch.originalScrollLeft ?? prevDiff?.originalScrollLeft ?? 0),
    modifiedScrollTop: clampScroll(patch.modifiedScrollTop ?? prevDiff?.modifiedScrollTop ?? 0),
    modifiedScrollLeft: clampScroll(patch.modifiedScrollLeft ?? prevDiff?.modifiedScrollLeft ?? 0),
  };
  touchEntry(key, { ...prev, diff: nextDiff });
}

export function clearFileEditorTabViewState(key: string): void {
  viewStateByKey.delete(key);
}

export function clearAllFileEditorViewStates(): void {
  viewStateByKey.clear();
}
