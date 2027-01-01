import { memo, useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { DiffOutlined, DownOutlined, FileTextOutlined, UndoOutlined, UpOutlined } from "@ant-design/icons";
import type { TurnFileChangeEntry } from "../../utils/turnFileChangeSummary";
import { relativePathInRepository } from "../../utils/toolFileEditPreview";
import { openChatMessageFileFromRow } from "./chatMessageFileOpen";
import {
  FILE_DIFF_RECOVERY_VERSION,
  loadWorkingTreeFileDiffLines,
} from "../../utils/workingTreeFileDiff";
import { ExplorerTreeFileIcon } from "../GitPanel/explorerTreeChrome";
import { useChatRepositoryPath } from "./chatRepositoryContext";

/** 文件变更总结卡折叠展示上限：超过后默认只展示前 N 个，点击展开全部。 */
const FILES_CHANGED_COLLAPSED_LIMIT = 8;

type LineCounts = { added: number; removed: number };

function hasRecordedLineCounts(file: TurnFileChangeEntry): boolean {
  return file.addedLineCount > 0 || file.removedLineCount > 0;
}

function formatRelativeDirectoryLabel(
  filePath: string,
  repositoryPath: string | null,
): string {
  let rel = "";
  if (repositoryPath) {
    rel = relativePathInRepository(repositoryPath, filePath) ?? "";
  } else {
    const normalized = filePath.replace(/\\/g, "/").replace(/^file:\/\//i, "").trim();
    const isAbsolute =
      normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized);
    if (!isAbsolute) {
      rel = normalized.replace(/^\.\//, "");
    }
  }
  if (!rel) return "";
  const segments = rel.replace(/\\/g, "/").split("/").filter(Boolean);
  if (segments.length < 2) return "";
  return segments.slice(0, -1).join("/");
}

/** 工具入参没有 +/- 时，用工作区或最近一次提交的 diff 补行数。 */
function useRecoveredLineCounts(
  files: readonly TurnFileChangeEntry[],
  repositoryPath: string | null,
): Record<string, LineCounts> {
  const missingKey = files
    .filter((file) => !hasRecordedLineCounts(file))
    .map((file) => file.filePath)
    .join("\n");
  const [counts, setCounts] = useState<Record<string, LineCounts>>({});

  useEffect(() => {
    if (!repositoryPath || !missingKey) {
      setCounts({});
      return;
    }
    const missing = missingKey.split("\n");
    let cancelled = false;
    void Promise.all(
      missing.map(async (filePath) => {
        const relativePath = relativePathInRepository(repositoryPath, filePath);
        if (!relativePath) return null;
        const lines = await loadWorkingTreeFileDiffLines(repositoryPath, relativePath);
        return [
          filePath,
          {
            added: lines.filter((line) => line.kind === "add").length,
            removed: lines.filter((line) => line.kind === "remove").length,
          },
        ] as const;
      }),
    ).then((rows) => {
      if (cancelled) return;
      const next: Record<string, LineCounts> = {};
      for (const row of rows) {
        if (!row) continue;
        next[row[0]] = row[1];
      }
      setCounts(next);
    });
    return () => {
      cancelled = true;
    };
  }, [missingKey, repositoryPath, FILE_DIFF_RECOVERY_VERSION]);

  return counts;
}

function filesFingerprint(files: readonly TurnFileChangeEntry[]): string {
  return files
    .map((f) => `${f.filePath}:+${f.addedLineCount}-:${f.removedLineCount}`)
    .join("|");
}

export const TurnFilesChangedSummaryCard = memo(
  function TurnFilesChangedSummaryCard({ files, onUndo, compact = false }: { files: readonly TurnFileChangeEntry[]; onUndo?: () => void; compact?: boolean }) {
    const repositoryPath = useChatRepositoryPath();
    const recoveredCounts = useRecoveredLineCounts(files, repositoryPath);
    const [expanded, setExpanded] = useState(false);
    const [cardExpanded, setCardExpanded] = useState(true);

    const hasMore = files.length > FILES_CHANGED_COLLAPSED_LIMIT;
    const visibleFiles =
      expanded || !hasMore ? files : files.slice(0, FILES_CHANGED_COLLAPSED_LIMIT);
    const hiddenCount = files.length - FILES_CHANGED_COLLAPSED_LIMIT;

    const toggleExpanded = useCallback(() => {
      setExpanded((prev) => !prev);
    }, []);
    const toggleCardExpanded = useCallback(() => {
      setCardExpanded((prev) => !prev);
    }, []);

    const handleOpenFileDiff = useCallback(
      (event: MouseEvent<HTMLButtonElement>, file: TurnFileChangeEntry) => {
        openChatMessageFileFromRow(event, repositoryPath, file.filePath, {
          fromGitChanges: "unstaged",
        });
      },
      [repositoryPath],
    );

    const handleOpenFileSource = useCallback(
      (event: MouseEvent<HTMLButtonElement>, file: TurnFileChangeEntry) => {
        event.stopPropagation();
        openChatMessageFileFromRow(event, repositoryPath, file.filePath);
      },
      [repositoryPath],
    );

    const handleReviewAll = useCallback(
      (event: MouseEvent<HTMLButtonElement>) => {
        const first = files[0];
        if (!first) return;
        openChatMessageFileFromRow(event, repositoryPath, first.filePath, {
          fromGitChanges: "unstaged",
        });
      },
      [files, repositoryPath],
    );

    const title = useMemo(() => `${files.length} 个文件已修改`, [files.length]);

    if (files.length === 0) return null;

    return (
      <div
        className={`app-turn-files-changed${compact ? " app-turn-files-changed--compact" : ""}${hasMore ? " app-turn-files-changed--has-more" : ""}${cardExpanded ? "" : " app-turn-files-changed--collapsed"}`}
      >
        {!compact ? <div className="app-turn-files-changed__head">
          <span className="app-turn-files-changed__head-icon" aria-hidden>
            <DiffOutlined />
          </span>
          <span className="app-turn-files-changed__title">{title}</span>
          <button
            type="button"
            className="app-turn-files-changed__review"
            onClick={handleReviewAll}
            title="在右侧 Diff 视图逐项审阅本轮变更"
          >
            <DiffOutlined />
            <span>审阅变更</span>
          </button>
          {onUndo ? (
            <button
              type="button"
              className="app-turn-files-changed__undo"
              onClick={onUndo}
              aria-label="撤销上一轮并回滚文件"
              title="撤销上一轮并回滚文件"
            >
              <UndoOutlined />
              <span>撤销</span>
            </button>
          ) : null}
          <button
            type="button"
            className="app-turn-files-changed__card-toggle"
            onClick={toggleCardExpanded}
            aria-expanded={cardExpanded}
            aria-label={cardExpanded ? "收起文件变更详情" : "展开文件变更详情"}
            title={cardExpanded ? "收起" : "展开"}
          >
            {cardExpanded ? <UpOutlined /> : <DownOutlined />}
          </button>
        </div> : null}
        {cardExpanded ? (
          <>
            <ul className="app-turn-files-changed__list">
          {visibleFiles.map((file) => {
            const recorded = hasRecordedLineCounts(file);
            const added = recorded ? file.addedLineCount : (recoveredCounts[file.filePath]?.added ?? 0);
            const removed = recorded
              ? file.removedLineCount
              : (recoveredCounts[file.filePath]?.removed ?? 0);
            const dirLabel = formatRelativeDirectoryLabel(file.filePath, repositoryPath);
            return (
              <li key={file.filePath} className="app-turn-files-changed__row">
                <ExplorerTreeFileIcon
                  fileName={file.fileName}
                  className="app-turn-files-changed__icon"
                />
                <button
                  type="button"
                  className="app-turn-files-changed__file-btn"
                  title={`查看 Diff：${file.filePath}`}
                  onClick={(event) => handleOpenFileDiff(event, file)}
                >
                  <span className="app-turn-files-changed__filename app-turn-files-changed__filename--clickable">
                    {file.fileName}
                  </span>
                  {dirLabel ? (
                    <span className="app-turn-files-changed__dir">{dirLabel}</span>
                  ) : null}
                </button>
                {added > 0 || removed > 0 ? (
                  <span className="app-turn-files-changed__stats">
                    {added > 0 ? (
                      <span className="app-turn-files-changed__add">+{added}</span>
                    ) : null}
                    {removed > 0 ? (
                      <span className="app-turn-files-changed__remove">-{removed}</span>
                    ) : null}
                  </span>
                ) : null}
                <button
                  type="button"
                  className="app-turn-files-changed__source-btn"
                  title={`打开源码：${file.filePath}`}
                  aria-label={`打开源码 ${file.fileName}`}
                  onClick={(event) => handleOpenFileSource(event, file)}
                >
                  <FileTextOutlined />
                </button>
              </li>
            );
          })}
            </ul>
            {hasMore ? (
              <div className="app-turn-files-changed__footer">
                <button
                  type="button"
                  className="app-turn-files-changed__toggle"
                  onClick={toggleExpanded}
                  aria-expanded={expanded}
                >
                  <span>{expanded ? "收起" : `展开全部（共 ${files.length} 个文件）`}</span>
                  <span className="app-turn-files-changed__chevron" aria-hidden>
                    {expanded ? "▴" : "▾"}
                  </span>
                </button>
                {!expanded && hiddenCount > 0 ? (
                  <span className="app-turn-files-changed__hidden-count">
                    另有 {hiddenCount} 个文件未展示
                  </span>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    );
  },
  (prev, next) => prev.onUndo === next.onUndo && prev.compact === next.compact && filesFingerprint(prev.files) === filesFingerprint(next.files),
);
