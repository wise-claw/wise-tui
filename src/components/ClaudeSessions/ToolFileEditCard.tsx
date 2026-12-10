import { memo, useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { DiffOutlined } from "@ant-design/icons";
import {
  groupFileEditDiffRows,
  relativePathInRepository,
  type ToolFileEditPreviewLine,
} from "../../utils/toolFileEditPreview";
import { ExplorerTreeFileIcon } from "../GitPanel/explorerTreeChrome";
import { highlightMarkdownCode } from "../../utils/markdownCodeHighlight";
import type { ToolFileEditPreview } from "../../utils/toolFileEditPreview";
import { openChatMessageFileFromRow } from "./chatMessageFileOpen";
import {
  FILE_DIFF_RECOVERY_VERSION,
  loadWorkingTreeFileDiffLines,
} from "../../utils/workingTreeFileDiff";
import { useChatRepositoryPath } from "./chatRepositoryContext";
import "./markdownCodeHighlight.css";

function HighlightedCodeLine({
  text,
  lang,
  streaming,
}: {
  text: string;
  lang: string;
  streaming: boolean;
}) {
  const highlighted = useMemo(() => {
    if (!text || streaming) return null;
    return highlightMarkdownCode(text, lang);
  }, [text, lang, streaming]);
  const codeClass = highlighted?.resolvedLang ? `hljs language-${highlighted.resolvedLang}` : "hljs";
  if (highlighted) {
    return <code className={codeClass} dangerouslySetInnerHTML={{ __html: highlighted.html }} />;
  }
  return <code className={codeClass}>{text || " "}</code>;
}

function useWorkingTreeDiffLines(
  repositoryPath: string | null,
  filePath: string,
  enabled: boolean,
): ToolFileEditPreviewLine[] {
  const relativePath = repositoryPath ? relativePathInRepository(repositoryPath, filePath) : null;
  const [lines, setLines] = useState<ToolFileEditPreviewLine[]>([]);
  useEffect(() => {
    if (!enabled || !repositoryPath || !relativePath) {
      setLines([]);
      return;
    }
    let cancelled = false;
    void loadWorkingTreeFileDiffLines(repositoryPath, relativePath)
      .then((next) => {
        if (!cancelled) setLines(next);
      })
      .catch(() => {
        if (!cancelled) setLines([]);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, repositoryPath, relativePath, FILE_DIFF_RECOVERY_VERSION]);
  return lines;
}

function gutterLineNumber(line: ToolFileEditPreviewLine): string {
  if (line.kind === "remove") return line.oldLine == null ? "" : String(line.oldLine);
  return line.newLine == null ? "" : String(line.newLine);
}

function gutterTargetLine(line: ToolFileEditPreviewLine): number | null {
  const target = line.kind === "remove" ? line.oldLine : (line.newLine ?? line.oldLine);
  return typeof target === "number" && Number.isFinite(target) && target > 0 ? target : null;
}

function findFirstChangedLine(lines: readonly ToolFileEditPreviewLine[]): number | null {
  for (const line of lines) {
    if (line.kind === "add" || line.kind === "remove") {
      const target = gutterTargetLine(line);
      if (target != null) return target;
    }
  }
  return null;
}

/** 单卡最多画这么多 diff 行。长会话里每条编辑都挂全量高亮会把多窗格主线程拖死。 */
const VISIBLE_DIFF_ROW_CAP = 48;

function FoldChevron({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {expanded ? <path d="M4 6l4 4 4-4" /> : <path d="M6 4l4 4-4 4" />}
    </svg>
  );
}

function toolFileEditPreviewFingerprint(
  preview: ToolFileEditPreview,
  streaming?: boolean,
): string {
  if (streaming) {
    const last = preview.lines[preview.lines.length - 1];
    const lastLen = last?.text.length ?? 0;
    return `s|${preview.filePath}|${preview.lines.length}|${Math.floor(lastLen / 128)}`;
  }
  return `d|${preview.filePath}|${preview.addedLineCount}|${preview.removedLineCount}|${preview.truncated}|${preview.lines
    .map((line) => `${line.kind}:${line.text}`)
    .join("\n")}`;
}

export const ToolFileEditCard = memo(
  function ToolFileEditCard({
    preview,
    streaming = false,
    actionLabel,
  }: {
    preview: ToolFileEditPreview;
    streaming?: boolean;
    /**
     * 动作文案（写入文件 / 编辑文件 / 应用补丁 / 删除文件）。
     * 独立成卡（卡片自身就是标题行）时传入，对照 Codex 桌面端的「写入文件 · en.md」；
     * 外层已有工具标题行时不传，避免文件名重复出现。
     */
    actionLabel?: string;
  }) {
    const repositoryPath = useChatRepositoryPath();

    const recoveredLines = useWorkingTreeDiffLines(
      repositoryPath,
      preview.filePath,
      preview.lines.length === 0,
    );
    const displayLines = preview.lines.length > 0 ? preview.lines : recoveredLines;
    const firstChangedLine = useMemo(() => findFirstChangedLine(displayLines), [displayLines]);

    const handleOpenFile = useCallback(
      (event: MouseEvent<HTMLButtonElement>) => {
        openChatMessageFileFromRow(event, repositoryPath, preview.filePath, {
          line: firstChangedLine,
        });
      },
      [firstChangedLine, preview.filePath, repositoryPath],
    );

    const handleOpenDiff = useCallback(
      (event: MouseEvent<HTMLButtonElement>) => {
        openChatMessageFileFromRow(event, repositoryPath, preview.filePath, {
          line: firstChangedLine,
          fromGitChanges: "unstaged",
        });
      },
      [firstChangedLine, preview.filePath, repositoryPath],
    );

    const handleOpenLine = useCallback(
      (event: MouseEvent<HTMLButtonElement>, line: ToolFileEditPreviewLine) => {
        const targetLine = gutterTargetLine(line);
        openChatMessageFileFromRow(event, repositoryPath, preview.filePath, {
          line: targetLine,
          fromGitChanges: "unstaged",
        });
      },
      [preview.filePath, repositoryPath],
    );
    const addedLineCount =
      preview.lines.length > 0
        ? preview.addedLineCount
        : displayLines.filter((line) => line.kind === "add").length;
    const removedLineCount =
      preview.lines.length > 0
        ? preview.removedLineCount
        : displayLines.filter((line) => line.kind === "remove").length;

    const diffRows = useMemo(() => groupFileEditDiffRows(displayLines), [displayLines]);
    const shownDiffRows =
      diffRows.length > VISIBLE_DIFF_ROW_CAP ? diffRows.slice(0, VISIBLE_DIFF_ROW_CAP) : diffRows;
    const omittedDiffRowCount = diffRows.length - shownDiffRows.length;
    const foldSignature = `${preview.filePath}|${addedLineCount}|${removedLineCount}|${displayLines.length}`;
    const [foldState, setFoldState] = useState<{ signature: string; open: Record<string, boolean> }>({
      signature: foldSignature,
      open: {},
    });
    const openFolds = foldState.signature === foldSignature ? foldState.open : {};
    const toggleFold = useCallback((key: string) => {
      setFoldState((prev) => {
        const open = prev.signature === foldSignature ? prev.open : {};
        return { signature: foldSignature, open: { ...open, [key]: !open[key] } };
      });
    }, [foldSignature]);

    return (
      <div
        className={`app-tool-edit-card${streaming ? " app-tool-edit-card--streaming" : ""}${
          preview.truncated ? " app-tool-edit-card--truncated" : ""
        }`}
      >
        <div className="app-tool-edit-card__head">
          <ExplorerTreeFileIcon fileName={preview.fileName} className="app-tool-edit-card__icon" />
          {actionLabel ? (
            <span className="app-tool-edit-card__action">{actionLabel}</span>
          ) : null}
          {actionLabel ? (
            <span className="app-tool-edit-card__action-sep" aria-hidden>
              ·
            </span>
          ) : null}
          <button
            type="button"
            className="app-tool-edit-card__filename app-tool-edit-card__filename--clickable"
            title={preview.filePath}
            onClick={handleOpenFile}
          >
            {preview.fileName}
          </button>
          {addedLineCount > 0 || removedLineCount > 0 ? (
            <span className="app-tool-edit-card__stats">
              {addedLineCount > 0 ? (
                <span className="app-tool-edit-card__stats--add">+{addedLineCount}</span>
              ) : null}
              {addedLineCount > 0 && removedLineCount > 0 ? " " : null}
              {removedLineCount > 0 ? (
                <span className="app-tool-edit-card__stats--remove">-{removedLineCount}</span>
              ) : null}
            </span>
          ) : null}
          <button
            type="button"
            className="app-tool-edit-card__diff-btn"
            title="在右侧以 Diff 视图审阅此文件"
            aria-label="在右侧查看 Diff"
            onClick={handleOpenDiff}
          >
            <DiffOutlined />
            <span>Diff</span>
          </button>
        </div>
        {diffRows.length > 0 ? (
          <div className="app-tool-edit-card__body">
            <div className="app-tool-edit-card__code">
              {shownDiffRows.map((row) => {
                if (row.type === "fold") {
                  const expanded = openFolds[row.key] === true;
                  return (
                    <div key={row.key} className="app-tool-edit-card__fold-block">
                      <button
                        title={expanded ? "收起未修改行" : `展开 ${row.count} 行未修改内容`}
                        type="button"
                        className="app-tool-edit-card__fold"
                        aria-expanded={expanded}
                        onClick={() => toggleFold(row.key)}
                      >
                        <FoldChevron expanded={expanded} />
                        <span>{expanded ? "收起未修改行" : `${row.count} 行未修改`}</span>
                      </button>
                      {expanded
                        ? row.lines.map((line, index) => (
                            <div
                              key={`${row.key}-${index}`}
                              className={`app-tool-edit-card__line app-tool-edit-card__line--${line.kind}`}
                            >
                              <button
                                type="button"
                                className="app-tool-edit-card__gutter app-tool-edit-card__gutter--clickable"
                                title={
                                  gutterTargetLine(line) != null
                                    ? `跳转到第 ${gutterTargetLine(line)} 行`
                                    : "在右侧打开"
                                }
                                onClick={(event) => handleOpenLine(event, line)}
                              >
                                {gutterLineNumber(line)}
                              </button>
                              <HighlightedCodeLine text={line.text} lang={preview.language} streaming={streaming} />
                            </div>
                          ))
                        : null}
                    </div>
                  );
                }
                const line = row.line;
                return (
                  <div
                    key={row.key}
                    className={`app-tool-edit-card__line app-tool-edit-card__line--${line.kind}`}
                  >
                    <button
                      type="button"
                      className="app-tool-edit-card__gutter app-tool-edit-card__gutter--clickable"
                      title={
                        gutterTargetLine(line) != null
                          ? `跳转到第 ${gutterTargetLine(line)} 行`
                          : "在右侧打开"
                      }
                      onClick={(event) => handleOpenLine(event, line)}
                    >
                      {gutterLineNumber(line)}
                    </button>
                    <HighlightedCodeLine text={line.text} lang={preview.language} streaming={streaming} />
                  </div>
                );
              })}
              {omittedDiffRowCount > 0 ? (
                <button
                  type="button"
                  className="app-tool-edit-card__omitted app-tool-edit-card__omitted--clickable"
                  onClick={handleOpenDiff}
                >
                  其余 {omittedDiffRowCount} 段未展示 · 在右侧查看完整 Diff
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    );
  },
  (prev, next) =>
    prev.streaming === next.streaming &&
    prev.actionLabel === next.actionLabel &&
    toolFileEditPreviewFingerprint(prev.preview, prev.streaming) ===
      toolFileEditPreviewFingerprint(next.preview, next.streaming),
);
