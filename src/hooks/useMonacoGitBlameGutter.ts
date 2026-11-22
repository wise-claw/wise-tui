import { useEffect, useRef } from "react";
import type * as Monaco from "monaco-editor";
import type { editor as MonacoEditorNamespace } from "monaco-editor";
import { gitBlameFile } from "../services/git";
import { formatCommitDate } from "../components/GitPanel/gitPanelUtils";
import {
  buildBlameGutterRows,
  formatBlameTooltip,
  getOrLoadGitBlame,
  gitBlameCacheKey,
  type BlameGutterRow,
} from "../utils/monacoGitBlame";
import { subscribeMinuteTick } from "../stores/minuteTickStore";
import type { GitBlameLineEntry } from "../types";

/** gutter 追溯列宽度：editor 通过 `lineDecorationsWidth` 预留这条带，浮层只负责画字。 */
export const MONACO_GIT_BLAME_GUTTER_WIDTH_PX = 168;

const ROW_CLASS = "wise-git-blame-gutter-row";
const ROW_ACTIVE_CLASS = "wise-git-blame-gutter-row--active";

/**
 * GitLens 的 file blame annotation：在行号右侧的装饰带（`decorationsLeft / decorationsWidth`）
 * 逐行显示「改动人, 相对时间 • 提交摘要」，同一提交只在块首出现一次。
 *
 * 为什么用浮层而非装饰：`linesDecorationsClassName` 只能给整行着色或放图标、画不了文本；
 * monaco 0.55 的 injected text 已不产出 DOM（见 useMonacoGitBlameAnnotations 注释）。
 * 只渲染可见行范围内的标签，滚动用 rAF 节流，长文件也不会一次建上万节点。
 */
export function useMonacoGitBlameGutter(args: {
  editor: MonacoEditorNamespace.IStandaloneCodeEditor | null;
  monaco: typeof Monaco | null;
  repositoryPath: string | null | undefined;
  relativePath: string | null | undefined;
  enabled: boolean;
  /** Git 状态版本号；提交/切分支后自增以重新拉取 blame。 */
  gitStatusRevision: number;
  onOpenCommit: (sha: string) => void;
}): void {
  const { editor, monaco, repositoryPath, relativePath, enabled, gitStatusRevision } = args;
  const onOpenCommitRef = useRef(args.onOpenCommit);
  onOpenCommitRef.current = args.onOpenCommit;

  useEffect(() => {
    if (!enabled || !editor || !monaco || !relativePath?.trim()) return;
    const repoPath = repositoryPath?.trim() ?? "";
    if (!repoPath) return;
    const filePath = relativePath.trim();
    const domNode = editor.getDomNode();
    if (!domNode) return;

    let cancelled = false;
    let entries: GitBlameLineEntry[] = [];
    let rowsByLine = new Map<number, BlameGutterRow>();
    let entriesByLine = new Map<number, GitBlameLineEntry>();
    let rafId = 0;
    let lastRenderKey = "";

    const layer = document.createElement("div");
    layer.className = "wise-git-blame-gutter";
    layer.style.display = "none";
    domNode.appendChild(layer);

    const renderRows = () => {
      if (cancelled) return;
      if (!rowsByLine.size) {
        layer.replaceChildren();
        layer.style.display = "none";
        lastRenderKey = "";
        return;
      }
      const layout = editor.getLayoutInfo();
      if (layout.decorationsWidth <= 0) {
        layer.style.display = "none";
        return;
      }
      const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight);
      const fontSize = editor.getOption(monaco.editor.EditorOption.fontSize);
      const fontFamily = editor.getOption(monaco.editor.EditorOption.fontFamily);
      layer.style.left = `${layout.decorationsLeft}px`;
      layer.style.width = `${layout.decorationsWidth}px`;
      layer.style.height = `${layout.height}px`;
      layer.style.fontSize = `${Math.max(10, Math.round(fontSize * 0.78))}px`;
      layer.style.fontFamily = fontFamily;

      const activeLine = editor.getPosition()?.lineNumber ?? -1;
      const keyParts: string[] = [];
      const visibleRows: Array<{ line: number; top: number; row: BlameGutterRow }> = [];
      for (const range of editor.getVisibleRanges()) {
        for (let line = range.startLineNumber; line <= range.endLineNumber; line++) {
          const row = rowsByLine.get(line);
          if (!row) continue;
          const coords = editor.getScrolledVisiblePosition({ lineNumber: line, column: 1 });
          if (!coords) continue;
          keyParts.push(`${line}:${Math.round(coords.top)}:${row.sha}:${line === activeLine ? 1 : 0}`);
          visibleRows.push({ line, top: coords.top, row });
        }
      }

      const renderKey = keyParts.join("|");
      if (renderKey === lastRenderKey) return;
      lastRenderKey = renderKey;

      const nodes: HTMLElement[] = [];
      for (const { line, top, row } of visibleRows) {
        const entry = entriesByLine.get(line);
        const node = document.createElement("div");
        node.className = line === activeLine ? `${ROW_CLASS} ${ROW_ACTIVE_CLASS}` : ROW_CLASS;
        node.style.top = `${top}px`;
        node.style.height = `${lineHeight}px`;
        node.style.lineHeight = `${lineHeight}px`;
        node.textContent = row.text;
        if (entry) {
          node.title = formatBlameTooltip({ entry, absoluteTime: formatCommitDate(entry.timestamp) });
        }
        node.dataset.sha = row.sha;
        nodes.push(node);
      }
      layer.replaceChildren(...nodes);
      layer.style.display = nodes.length ? "block" : "none";
    };

    const scheduleRender = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        renderRows();
      });
    };

    const applyBlame = (lines: GitBlameLineEntry[]) => {
      entries = lines;
      entriesByLine = new Map(lines.map((entry) => [entry.line, entry]));
      rowsByLine = new Map(buildBlameGutterRows(lines, Date.now()).map((row) => [row.line, row]));
      lastRenderKey = "";
      renderRows();
    };

    const loadBlame = async () => {
      const cacheKey = gitBlameCacheKey(repoPath, filePath, `HEAD@${gitStatusRevision}`);
      try {
        const lines = await getOrLoadGitBlame(cacheKey, async () => {
          const response = await gitBlameFile(repoPath, "HEAD", filePath);
          return response.lines;
        });
        if (cancelled) return;
        applyBlame(lines);
      } catch {
        // 非 Git 仓库 / 未跟踪新文件 / 空仓库：静默不展示。
        if (cancelled) return;
        applyBlame([]);
      }
    };

    // 装饰带本身负责「点行号选整行」「滚轮滚动」，浮层只接管落在标签上的点击；
    // 滚轮转发回 editor，避免鼠标停在追溯列上时无法滚动。
    const onLayerMouseDown = (event: MouseEvent) => {
      const target = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>(`.${ROW_CLASS}`) : null;
      const sha = target?.dataset.sha;
      if (!sha) return;
      event.preventDefault();
      event.stopPropagation();
      onOpenCommitRef.current(sha);
    };
    const onLayerWheel = (event: WheelEvent) => {
      event.preventDefault();
      editor.setScrollTop(editor.getScrollTop() + event.deltaY);
    };
    layer.addEventListener("mousedown", onLayerMouseDown);
    layer.addEventListener("wheel", onLayerWheel, { passive: false });

    const scrollDisposable = editor.onDidScrollChange(scheduleRender);
    const layoutDisposable = editor.onDidLayoutChange(scheduleRender);
    const cursorDisposable = editor.onDidChangeCursorPosition(scheduleRender);
    const contentDisposable = editor.onDidChangeModelContent(scheduleRender);
    const unsubscribeMinuteTick = subscribeMinuteTick(() => {
      if (cancelled || entries.length === 0) return;
      // 相对时间会过期：仅重建标签文本（entriesByLine 未变，无需重复建 Map）。
      rowsByLine = new Map(buildBlameGutterRows(entries, Date.now()).map((row) => [row.line, row]));
      lastRenderKey = "";
      renderRows();
    });

    void loadBlame();

    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      unsubscribeMinuteTick();
      scrollDisposable.dispose();
      layoutDisposable.dispose();
      cursorDisposable.dispose();
      contentDisposable.dispose();
      layer.removeEventListener("mousedown", onLayerMouseDown);
      layer.removeEventListener("wheel", onLayerWheel);
      layer.remove();
    };
  }, [editor, monaco, repositoryPath, relativePath, enabled, gitStatusRevision]);
}
