import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Checkbox, Dropdown, Spin, Tooltip, message, type MenuProps } from "antd";
import {
  CheckOutlined,
  CopyOutlined,
  DiffOutlined,
  DownOutlined,
  EllipsisOutlined,
  FileTextOutlined,
  HistoryOutlined,
  RightOutlined,
  VerticalAlignBottomOutlined,
  VerticalAlignMiddleOutlined,
  VerticalAlignTopOutlined,
} from "@ant-design/icons";
import type { GitBranchCompareFile } from "../../types";
import { gitShowRevisionForEditor } from "../../services/git";
import {
  applyGapExpandAction,
  buildRenderedDiffModel,
  computeDiffOps,
  DIFF_EXPAND_STEP_LINES,
  type GapExpansionState,
  type ParsedDiffOps,
} from "../../utils/branchCompareDiff";

export type BranchCompareLayoutMode = "split" | "unified";

export interface BranchCompareFileContentCacheEntry {
  oldText: string;
  newText: string;
  parsed: ParsedDiffOps;
}

const LARGE_DIFF_OPS_THRESHOLD = 2500;

function statusTagMeta(status: string): { label: string; className: string } {
  switch (status) {
    case "A":
      return { label: "新增", className: "bc-status-tag--add" };
    case "D":
      return { label: "删除", className: "bc-status-tag--del" };
    case "R":
      return { label: "重命名", className: "bc-status-tag--ren" };
    case "C":
      return { label: "复制", className: "bc-status-tag--ren" };
    default:
      return { label: "修改", className: "bc-status-tag--mod" };
  }
}

export interface BranchCompareDiffCardProps {
  repositoryPath: string;
  file: GitBranchCompareFile;
  effectiveBaseSha: string;
  headSha: string;
  layoutMode: BranchCompareLayoutMode;
  wrapLines: boolean;
  collapsed: boolean;
  viewed: boolean;
  active: boolean;
  eagerLoad: boolean;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  contentCacheRef: React.MutableRefObject<Map<string, BranchCompareFileContentCacheEntry>>;
  cardRefCallback: (path: string, node: HTMLElement | null) => void;
  onToggleCollapse: (path: string) => void;
  onToggleViewed: (path: string, nextViewed: boolean) => void;
  onOpenBlame: (file: GitBranchCompareFile) => void;
  onOpenFileInEditor?: (path: string) => void;
  onOpenFileInMonacoDiff?: (path: string) => void;
}

export const BranchCompareDiffCard = memo(function BranchCompareDiffCard({
  repositoryPath,
  file,
  effectiveBaseSha,
  headSha,
  layoutMode,
  wrapLines,
  collapsed,
  viewed,
  active,
  eagerLoad,
  scrollContainerRef,
  contentCacheRef,
  cardRefCallback,
  onToggleCollapse,
  onToggleViewed,
  onOpenBlame,
  onOpenFileInEditor,
  onOpenFileInMonacoDiff,
}: BranchCompareDiffCardProps) {
  const cardElRef = useRef<HTMLElement | null>(null);
  const cacheKey = `${effectiveBaseSha}:${headSha}:${file.oldPath ?? ""}:${file.path}`;

  const [inViewport, setInViewport] = useState(eagerLoad);
  const [entry, setEntry] = useState<BranchCompareFileContentCacheEntry | null>(
    () => contentCacheRef.current.get(cacheKey) ?? null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [gapExpansions, setGapExpansions] = useState<Record<string, GapExpansionState>>({});
  const [forceRenderLarge, setForceRenderLarge] = useState(false);
  const [copied, setCopied] = useState(false);

  const setRef = useCallback(
    (node: HTMLElement | null) => {
      cardElRef.current = node;
      cardRefCallback(file.path, node);
    },
    [cardRefCallback, file.path],
  );

  // Sync from cache when revisions change
  useEffect(() => {
    const cached = contentCacheRef.current.get(cacheKey) ?? null;
    setEntry(cached);
    setError(null);
    setGapExpansions({});
    setForceRenderLarge(false);
    if (eagerLoad) {
      setInViewport(true);
    }
  }, [cacheKey, contentCacheRef, eagerLoad]);

  // Lazy-load trigger via IntersectionObserver
  useEffect(() => {
    if (inViewport || collapsed || file.isBinary) return;
    if (eagerLoad) {
      setInViewport(true);
      return;
    }
    const el = cardElRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setInViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((item) => item.isIntersecting)) {
          setInViewport(true);
          observer.disconnect();
        }
      },
      {
        root: scrollContainerRef.current,
        rootMargin: "360px 0px",
      },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [collapsed, eagerLoad, file.isBinary, inViewport, scrollContainerRef]);

  // Fetch file contents for base and head revisions
  useEffect(() => {
    if (collapsed || file.isBinary || !inViewport) return;
    const cached = contentCacheRef.current.get(cacheKey);
    if (cached && reloadToken === 0) {
      setEntry(cached);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    const oldFilePath = (file.oldPath || file.path).replace(/\\/g, "/");
    const newFilePath = file.path.replace(/\\/g, "/");

    const loadOld =
      file.status === "A"
        ? Promise.resolve("")
        : gitShowRevisionForEditor(repositoryPath, `${effectiveBaseSha}:${oldFilePath}`);
    const loadNew =
      file.status === "D"
        ? Promise.resolve("")
        : gitShowRevisionForEditor(repositoryPath, `${headSha}:${newFilePath}`);

    void Promise.all([loadOld, loadNew])
      .then(([oldText, newText]) => {
        if (cancelled) return;
        const parsed = computeDiffOps(oldText, newText);
        const nextEntry: BranchCompareFileContentCacheEntry = { oldText, newText, parsed };
        contentCacheRef.current.set(cacheKey, nextEntry);
        setEntry(nextEntry);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    cacheKey,
    collapsed,
    contentCacheRef,
    effectiveBaseSha,
    file.isBinary,
    file.oldPath,
    file.path,
    file.status,
    headSha,
    inViewport,
    reloadToken,
    repositoryPath,
  ]);

  const isTooLargeForInline =
    entry !== null &&
    !forceRenderLarge &&
    entry.parsed.ops.length > LARGE_DIFF_OPS_THRESHOLD;

  const renderedModel = useMemo(() => {
    if (!entry || collapsed || isTooLargeForInline) return null;
    return buildRenderedDiffModel({
      ops: entry.parsed.ops,
      filePath: file.path,
      contextLines: 3,
      gapExpansions,
    });
  }, [collapsed, entry, file.path, gapExpansions, isTooLargeForInline]);

  const handleExpandGap = useCallback((gapId: string, action: "up" | "down" | "all") => {
    setGapExpansions((prev) => applyGapExpandAction(prev, gapId, action));
  }, []);

  const handleCopyPath = useCallback(() => {
    void navigator.clipboard
      ?.writeText(file.path)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {
        message.error("复制路径失败");
      });
  }, [file.path]);

  const moreMenuItems = useMemo<MenuProps["items"]>(() => {
    const items: MenuProps["items"] = [];
    if (file.status !== "D" && onOpenFileInEditor) {
      items.push({
        key: "open-file",
        label: "打开工作区文件",
        icon: <FileTextOutlined />,
        onClick: () => onOpenFileInEditor(file.path),
      });
    }
    if (!file.isBinary && onOpenFileInMonacoDiff) {
      items.push({
        key: "monaco-diff",
        label: "在独立 Diff 标签页打开",
        icon: <DiffOutlined />,
        onClick: () => onOpenFileInMonacoDiff(file.path),
      });
    }
    if (!file.isBinary) {
      items.push({
        key: "blame",
        label: "查看文件追溯 (Blame)",
        icon: <HistoryOutlined />,
        onClick: () => onOpenBlame(file),
      });
    }
    items.push({
      key: "copy-path",
      label: "复制文件路径",
      icon: <CopyOutlined />,
      onClick: handleCopyPath,
    });
    return items;
  }, [file, handleCopyPath, onOpenBlame, onOpenFileInEditor, onOpenFileInMonacoDiff]);

  const statusMeta = statusTagMeta(file.status);

  const renderGapControls = (
    gapId: string,
    hiddenCount: number,
    canExpandUp: boolean,
    canExpandDown: boolean,
    colSpan: number,
  ) => (
    <tr key={gapId} className="bc-diff-gap-row">
      <td colSpan={colSpan} className="bc-diff-gap-cell">
        <div className="bc-diff-gap-actions">
          {canExpandUp && hiddenCount > DIFF_EXPAND_STEP_LINES ? (
            <button
              type="button"
              className="bc-diff-gap-btn"
              onClick={() => handleExpandGap(gapId, "up")}
            >
              <VerticalAlignTopOutlined />
              <span>向上展开 {DIFF_EXPAND_STEP_LINES} 行</span>
            </button>
          ) : null}
          <button
            type="button"
            className="bc-diff-gap-btn"
            onClick={() => handleExpandGap(gapId, "all")}
          >
            <VerticalAlignMiddleOutlined />
            <span>展开全部 {hiddenCount} 行</span>
          </button>
          {canExpandDown && hiddenCount > DIFF_EXPAND_STEP_LINES ? (
            <button
              type="button"
              className="bc-diff-gap-btn"
              onClick={() => handleExpandGap(gapId, "down")}
            >
              <VerticalAlignBottomOutlined />
              <span>向下展开 {DIFF_EXPAND_STEP_LINES} 行</span>
            </button>
          ) : null}
        </div>
      </td>
    </tr>
  );

  return (
    <article
      ref={setRef}
      data-compare-file-path={file.path}
      className={
        "bc-diff-card" +
        (active ? " bc-diff-card--active" : "") +
        (collapsed ? " bc-diff-card--collapsed" : "") +
        (viewed ? " bc-diff-card--viewed" : "")
      }
    >
      <header className="bc-diff-card__header">
        <div className="bc-diff-card__header-left">
          <button
            type="button"
            className="bc-diff-card__collapse-btn"
            aria-label={collapsed ? `展开 ${file.path}` : `收起 ${file.path}`}
            aria-expanded={!collapsed}
            onClick={() => onToggleCollapse(file.path)}
          >
            {collapsed ? <RightOutlined /> : <DownOutlined />}
          </button>
          <span className={`bc-status-tag ${statusMeta.className}`}>{statusMeta.label}</span>
          <span className="bc-diff-card__path" title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
            {file.oldPath ? (
              <>
                <span className="bc-diff-card__old-path">{file.oldPath}</span>
                <span className="bc-diff-card__rename-arrow"> → </span>
                <span>{file.path}</span>
              </>
            ) : (
              file.path
            )}
          </span>
          <Tooltip title={copied ? "已复制路径" : "复制文件路径"}>
            <button
              type="button"
              className="bc-diff-card__icon-btn"
              aria-label="复制文件路径"
              onClick={handleCopyPath}
            >
              {copied ? <CheckOutlined style={{ color: "var(--ant-color-success)" }} /> : <CopyOutlined />}
            </button>
          </Tooltip>
        </div>

        <div className="bc-diff-card__header-right">
          {!file.isBinary && (file.additions > 0 || file.deletions > 0) ? (
            <span className="bc-diff-card__stats" aria-label={`新增 ${file.additions} 行，删除 ${file.deletions} 行`}>
              {file.additions > 0 ? <span className="bc-stat-add">+{file.additions}</span> : null}
              {file.deletions > 0 ? <span className="bc-stat-del">-{file.deletions}</span> : null}
            </span>
          ) : file.isBinary ? (
            <span className="bc-diff-card__binary-badge">二进制</span>
          ) : null}

          <Checkbox
            className="bc-diff-card__viewed-checkbox"
            checked={viewed}
            onChange={(e) => onToggleViewed(file.path, e.target.checked)}
          >
            已查看
          </Checkbox>

          <Dropdown trigger={["click"]} placement="bottomRight" menu={{ items: moreMenuItems }}>
            <Button
              type="text"
              size="small"
              className="bc-diff-card__icon-action"
              aria-label="更多文件操作"
              title="打开文件 / Blame / 独立 Diff"
              icon={<EllipsisOutlined />}
            />
          </Dropdown>
        </div>
      </header>

      {!collapsed ? (
        <div className={`bc-diff-card__body${wrapLines ? " bc-diff-card__body--wrap" : ""}`}>
          {file.isBinary ? (
            <div className="bc-diff-card__placeholder">二进制文件已变更，暂不支持文本差异预览</div>
          ) : error ? (
            <div className="bc-diff-card__placeholder bc-diff-card__placeholder--error">
              <span>加载差异失败：{error}</span>
              <Button
                size="small"
                type="link"
                onClick={() => {
                  contentCacheRef.current.delete(cacheKey);
                  setReloadToken((n) => n + 1);
                }}
              >
                重试
              </Button>
            </div>
          ) : !inViewport || loading || !entry ? (
            <div className="bc-diff-card__placeholder">
              <Spin size="small" />
              <span>正在加载差异…</span>
            </div>
          ) : isTooLargeForInline ? (
            <div className="bc-diff-card__placeholder">
              <span>该文件变更较大（共 {entry.parsed.ops.length} 行），已默认折叠以保持流畅滚动。</span>
              <div className="bc-diff-card__large-actions">
                <Button size="small" type="primary" ghost onClick={() => setForceRenderLarge(true)}>
                  展开完整差异
                </Button>
                {onOpenFileInMonacoDiff ? (
                  <Button size="small" onClick={() => onOpenFileInMonacoDiff(file.path)}>
                    在独立 Diff 中打开
                  </Button>
                ) : null}
              </div>
            </div>
          ) : !entry.parsed.hasChanges ? (
            <div className="bc-diff-card__placeholder">
              {file.oldPath ? "文件仅重命名，无文本内容变更" : "仅文件权限/元信息变更，无文本差异"}
            </div>
          ) : renderedModel && layoutMode === "split" ? (
            <div className="bc-diff-table-scroll">
              <table className="bc-diff-table bc-diff-table--split">
                <colgroup>
                  <col className="bc-col-ln" />
                  <col className="bc-col-sign" />
                  <col className="bc-col-code-split" />
                  <col className="bc-col-ln bc-col-ln--right" />
                  <col className="bc-col-sign" />
                  <col className="bc-col-code-split" />
                </colgroup>
                <tbody>
                  {renderedModel.splitItems.map((item) => {
                    if (item.type === "gap") {
                      return renderGapControls(
                        item.gapId,
                        item.hiddenCount,
                        item.canExpandUp,
                        item.canExpandDown,
                        6,
                      );
                    }
                    const leftKind = item.left.kind;
                    const rightKind = item.right.kind;
                    return (
                      <tr key={item.key} className="bc-diff-row">
                        <td className={`bc-ln bc-ln--${leftKind}`}>{item.left.lineNumber ?? ""}</td>
                        <td className={`bc-sign bc-sign--${leftKind}`}>
                          {leftKind === "delete" ? "-" : ""}
                        </td>
                        <td className={`bc-code bc-code--${leftKind}`}>
                          <span
                            className="bc-code-text hljs"
                            dangerouslySetInnerHTML={{ __html: item.left.html || "\u00a0" }}
                          />
                        </td>
                        <td className={`bc-ln bc-ln--right bc-ln--${rightKind}`}>
                          {item.right.lineNumber ?? ""}
                        </td>
                        <td className={`bc-sign bc-sign--${rightKind}`}>
                          {rightKind === "add" ? "+" : ""}
                        </td>
                        <td className={`bc-code bc-code--${rightKind}`}>
                          <span
                            className="bc-code-text hljs"
                            dangerouslySetInnerHTML={{ __html: item.right.html || "\u00a0" }}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : renderedModel ? (
            <div className="bc-diff-table-scroll">
              <table className="bc-diff-table bc-diff-table--unified">
                <colgroup>
                  <col className="bc-col-ln" />
                  <col className="bc-col-ln" />
                  <col className="bc-col-sign" />
                  <col className="bc-col-code-unified" />
                </colgroup>
                <tbody>
                  {renderedModel.unifiedItems.map((item) => {
                    if (item.type === "gap") {
                      return renderGapControls(
                        item.gapId,
                        item.hiddenCount,
                        item.canExpandUp,
                        item.canExpandDown,
                        4,
                      );
                    }
                    return (
                      <tr key={item.key} className="bc-diff-row">
                        <td className={`bc-ln bc-ln--${item.kind}`}>{item.oldLine ?? ""}</td>
                        <td className={`bc-ln bc-ln--${item.kind}`}>{item.newLine ?? ""}</td>
                        <td className={`bc-sign bc-sign--${item.kind}`}>
                          {item.kind === "add" ? "+" : item.kind === "delete" ? "-" : ""}
                        </td>
                        <td className={`bc-code bc-code--${item.kind}`}>
                          <span
                            className="bc-code-text hljs"
                            dangerouslySetInnerHTML={{ __html: item.html || "\u00a0" }}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  );
});
