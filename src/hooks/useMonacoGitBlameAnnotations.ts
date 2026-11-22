import { useEffect, useRef } from "react";
import type * as Monaco from "monaco-editor";
import type { editor as MonacoEditorNamespace } from "monaco-editor";
import { gitBlameFile } from "../services/git";
import { formatCommitDate } from "../components/GitPanel/gitPanelUtils";
import {
  buildBlameLineMap,
  GIT_BLAME_UNCOMMITTED_TOOLTIP,
  formatBlameTooltip,
  getCachedGitBlame,
  gitBlameCacheKey,
  resolveBlameLineAnnotation,
  setCachedGitBlame,
  type BlameLineAnnotation,
} from "../utils/monacoGitBlame";
import { subscribeMinuteTick } from "../stores/minuteTickStore";
import type { GitBlameLineEntry } from "../types";

/** 光标移动/输入后更新行内注解的防抖间隔。 */
export const MONACO_GIT_BLAME_UPDATE_DEBOUNCE_MS = 100;

/** 注解与行尾代码之间的留白（px）。 */
const CHIP_GAP_PX = 10;

/** 行尾剩余宽度小于此值时直接隐藏注解（只剩省略号没有意义）。 */
const CHIP_MIN_VISIBLE_WIDTH_PX = 72;

/** 相对时间自刷新间隔：长时间停留时「刚刚 / N 分钟前」不会过期。 */
export const MONACO_GIT_BLAME_TIME_REFRESH_MS = 60_000;

const CHIP_CLASS = "wise-git-blame-chip";
const CHIP_CLICKABLE_CLASS = "wise-git-blame-chip--clickable";

/**
 * VSCode GitLens 风格的行内 Git 追溯：光标所在行行尾展示「改动人, 相对时间 • 提交摘要」，
 * hover 显示完整提交信息（改动人 / 绝对时间 / 摘要 / sha），点击打开提交详情（相关迭代）。
 *
 * 渲染方式是锚定在行尾的绝对定位浮层，而不是 Monaco 的 injected text
 * （`IModelDecorationOptions.after` 在 monaco-editor 0.55 的 DOM 渲染器里不产出任何节点）。
 * blame 基于 HEAD；与 HEAD 内容不一致的行显示「未提交的更改」。
 */
export function useMonacoGitBlameAnnotations(args: {
  editor: MonacoEditorNamespace.IStandaloneCodeEditor | null;
  monaco: typeof Monaco | null;
  repositoryPath: string | null | undefined;
  relativePath: string | null | undefined;
  /** 当前正文相对已保存基准是否有未保存修改。 */
  fileDirty: boolean;
  enabled: boolean;
  /** Git 状态版本号；提交/切分支后自增以重新拉取 blame。 */
  gitStatusRevision: number;
  onOpenCommit: (sha: string) => void;
}): void {
  const { editor, monaco, repositoryPath, relativePath, enabled, gitStatusRevision } = args;
  const fileDirtyRef = useRef(args.fileDirty);
  fileDirtyRef.current = args.fileDirty;
  const onOpenCommitRef = useRef(args.onOpenCommit);
  onOpenCommitRef.current = args.onOpenCommit;
  const refreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled || !editor || !monaco || !relativePath?.trim()) return;
    const repoPath = repositoryPath?.trim() ?? "";
    if (!repoPath) return;
    const filePath = relativePath.trim();
    const domNode = editor.getDomNode();
    if (!domNode) return;

    let cancelled = false;
    let loadGeneration = 0;
    let blameByLine: Map<number, GitBlameLineEntry> = new Map();
    let annotation: BlameLineAnnotation | null = null;
    let debounceTimer = 0;
    let positionRaf = 0;

    const chip = document.createElement("div");
    chip.className = CHIP_CLASS;
    chip.style.display = "none";
    domNode.appendChild(chip);

    const hideChip = () => {
      annotation = null;
      chip.style.display = "none";
      chip.textContent = "";
      chip.removeAttribute("title");
      chip.removeAttribute("role");
      chip.classList.remove(CHIP_CLICKABLE_CLASS);
    };

    const applyAnnotation = (next: BlameLineAnnotation | null) => {
      annotation = next;
      if (!next) {
        hideChip();
        return;
      }
      chip.textContent = next.text;
      if (next.kind === "commit") {
        chip.classList.add(CHIP_CLICKABLE_CLASS);
        chip.setAttribute("role", "button");
        chip.title = formatBlameTooltip({ entry: next.entry, absoluteTime: formatCommitDate(next.entry.timestamp) });
      } else {
        chip.classList.remove(CHIP_CLICKABLE_CLASS);
        chip.removeAttribute("role");
        chip.title = GIT_BLAME_UNCOMMITTED_TOOLTIP;
      }
    };

    /** 把浮层贴到当前行行尾；越界（被滚出视口 / 右侧不够宽）时隐藏。 */
    const positionChip = () => {
      if (cancelled || !annotation) return;
      const model = editor.getModel();
      const position = editor.getPosition();
      if (!model || !position) {
        chip.style.display = "none";
        return;
      }
      const maxColumn = model.getLineMaxColumn(position.lineNumber);
      const coords = editor.getScrolledVisiblePosition({ lineNumber: position.lineNumber, column: maxColumn });
      if (!coords) {
        chip.style.display = "none";
        return;
      }
      const layout = editor.getLayoutInfo();
      const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight);
      const fontSize = editor.getOption(monaco.editor.EditorOption.fontSize);
      const fontFamily = editor.getOption(monaco.editor.EditorOption.fontFamily);
      const left = coords.left + CHIP_GAP_PX;
      // 右侧边界停在正文区末端，避免压到 minimap / 竖向滚动条。
      const available = layout.contentLeft + layout.contentWidth - left - 4;
      if (coords.top < 0 || coords.top + lineHeight > layout.height || available < CHIP_MIN_VISIBLE_WIDTH_PX) {
        chip.style.display = "none";
        return;
      }
      chip.style.display = "block";
      chip.style.left = `${left}px`;
      chip.style.top = `${coords.top}px`;
      chip.style.height = `${lineHeight}px`;
      chip.style.lineHeight = `${lineHeight}px`;
      chip.style.maxWidth = `${available}px`;
      chip.style.fontSize = `${Math.max(10, Math.round(fontSize * 0.92))}px`;
      chip.style.fontFamily = fontFamily;
    };

    const schedulePosition = () => {
      if (positionRaf) return;
      positionRaf = window.requestAnimationFrame(() => {
        positionRaf = 0;
        positionChip();
      });
    };

    const updateAnnotation = () => {
      if (cancelled) return;
      const model = editor.getModel();
      const position = editor.getPosition();
      if (!model || !position) {
        hideChip();
        return;
      }
      applyAnnotation(
        resolveBlameLineAnnotation({
          entry: blameByLine.get(position.lineNumber),
          lineContent: model.getLineContent(position.lineNumber),
          fileDirty: fileDirtyRef.current,
          nowMs: Date.now(),
        }),
      );
      positionChip();
    };

    const scheduleUpdate = () => {
      if (debounceTimer) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        debounceTimer = 0;
        updateAnnotation();
      }, MONACO_GIT_BLAME_UPDATE_DEBOUNCE_MS);
    };
    refreshRef.current = updateAnnotation;

    const loadBlame = async () => {
      const generation = ++loadGeneration;
      const cacheKey = gitBlameCacheKey(repoPath, filePath, `HEAD@${gitStatusRevision}`);
      const cached = getCachedGitBlame(cacheKey);
      if (cached) {
        blameByLine = buildBlameLineMap(cached);
        updateAnnotation();
        return;
      }
      try {
        const response = await gitBlameFile(repoPath, "HEAD", filePath);
        if (cancelled || generation !== loadGeneration) return;
        setCachedGitBlame(cacheKey, response.lines);
        blameByLine = buildBlameLineMap(response.lines);
      } catch {
        // 非 Git 仓库 / 未跟踪新文件 / 空仓库：静默降级为不展示。
        if (cancelled || generation !== loadGeneration) return;
        blameByLine = new Map();
      }
      updateAnnotation();
    };

    const onChipMouseDown = (event: MouseEvent) => {
      // 不抢编辑器焦点：点注解只是打开详情，光标位置应保持不变。
      event.preventDefault();
      event.stopPropagation();
    };
    const onChipClick = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (annotation?.kind === "commit") onOpenCommitRef.current(annotation.entry.sha);
    };
    chip.addEventListener("mousedown", onChipMouseDown);
    chip.addEventListener("click", onChipClick);

    const cursorDisposable = editor.onDidChangeCursorPosition(scheduleUpdate);
    const contentDisposable = editor.onDidChangeModelContent(scheduleUpdate);
    const scrollDisposable = editor.onDidScrollChange(schedulePosition);
    const layoutDisposable = editor.onDidLayoutChange(updateAnnotation);
    const unsubscribeMinuteTick = subscribeMinuteTick(() => {
      if (!cancelled) updateAnnotation();
    });

    void loadBlame();

    return () => {
      cancelled = true;
      if (debounceTimer) window.clearTimeout(debounceTimer);
      if (positionRaf) window.cancelAnimationFrame(positionRaf);
      unsubscribeMinuteTick();
      refreshRef.current = null;
      cursorDisposable.dispose();
      contentDisposable.dispose();
      scrollDisposable.dispose();
      layoutDisposable.dispose();
      chip.removeEventListener("mousedown", onChipMouseDown);
      chip.removeEventListener("click", onChipClick);
      chip.remove();
    };
  }, [editor, monaco, repositoryPath, relativePath, enabled, gitStatusRevision]);

  // 保存后 dirty 翻转：立即重算当前行注解（commit ↔ 未提交的更改）。
  useEffect(() => {
    refreshRef.current?.();
  }, [args.fileDirty]);
}
