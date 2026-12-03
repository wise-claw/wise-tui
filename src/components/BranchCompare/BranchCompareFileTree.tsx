import { memo, useCallback, useMemo, useState } from "react";
import { Button, Empty, Input, Tooltip } from "antd";
import {
  ApartmentOutlined,
  CheckCircleFilled,
  LeftOutlined,
  MenuFoldOutlined,
  RightOutlined,
  SearchOutlined,
  UnorderedListOutlined,
  VerticalAlignBottomOutlined,
  VerticalAlignTopOutlined,
} from "@ant-design/icons";
import type { GitBranchCompareFile } from "../../types";
import {
  buildCompactCompareFileTree,
  collectCompareTreeDirPaths,
  type BranchCompareTreeNode,
} from "../../utils/branchCompareDiff";
import {
  ExplorerTreeChevron,
  ExplorerTreeFileIcon,
  ExplorerTreeFolderIcon,
} from "../GitPanel/explorerTreeChrome";
import { getStatusColor, getStatusSymbol } from "../GitPanel/gitPanelUtils";

export type BranchCompareStatusFilter = "all" | "unviewed" | "A" | "M" | "D";

/**  memoized 文件行：滚动高亮切换时只重渲染新旧两行，避免大文件树全量重渲染 */
const TreeFileRow = memo(function TreeFileRow({
  file,
  depth,
  flat,
  isActive,
  isViewed,
  onSelectFile,
}: {
  file: GitBranchCompareFile;
  depth: number;
  flat: boolean;
  isActive: boolean;
  isViewed: boolean;
  onSelectFile: (path: string) => void;
}) {
  const slash = file.path.lastIndexOf("/");
  const fileName = slash >= 0 ? file.path.slice(slash + 1) : file.path;
  const dirPart = slash >= 0 ? file.path.slice(0, slash) : "";
  return (
    <button
      type="button"
      className={
        "bc-tree-row bc-tree-row--file" +
        (flat ? " bc-tree-row--flat" : "") +
        (isActive ? " bc-tree-row--active" : "") +
        (isViewed ? " bc-tree-row--viewed" : "")
      }
      style={flat ? undefined : { paddingLeft: 12 + depth * 14 }}
      title={`${file.oldPath ? `${file.oldPath} → ` : ""}${file.path} (+${file.additions} -${file.deletions})`}
      onClick={() => onSelectFile(file.path)}
    >
      <ExplorerTreeFileIcon fileName={fileName} className="bc-tree-icon" />
      {flat ? (
        <span className="bc-tree-flat-text">
          <span className="bc-tree-label">{fileName}</span>
          {dirPart ? <span className="bc-tree-dir-hint">{dirPart}</span> : null}
        </span>
      ) : (
        <span className="bc-tree-label">{fileName}</span>
      )}
      <span className="bc-tree-meta">
        {isViewed ? <CheckCircleFilled className="bc-tree-viewed-icon" /> : null}
        <span
          className="bc-tree-status"
          style={{ color: getStatusColor(file.status) }}
          aria-label={`状态 ${file.status}`}
        >
          {getStatusSymbol(file.status)}
        </span>
      </span>
    </button>
  );
});

interface BranchCompareFileTreeProps {
  files: readonly GitBranchCompareFile[];
  totalFiles: number;
  filteredTotalFiles: number;
  statusCounts: {
    added: number;
    modified: number;
    deleted: number;
  };
  pageIndex: number;
  pageCount: number;
  loading?: boolean;
  viewedPaths: ReadonlySet<string>;
  activeFilePath: string | null;
  searchQuery: string;
  statusFilter: BranchCompareStatusFilter;
  onSearchChange: (value: string) => void;
  onStatusFilterChange: (filter: BranchCompareStatusFilter) => void;
  onSelectFile: (path: string) => void;
  onStepPage?: (delta: -1 | 1) => void;
  onCollapseSidebar?: () => void;
}

export const BranchCompareFileTree = memo(function BranchCompareFileTree({
  files,
  totalFiles,
  filteredTotalFiles,
  statusCounts,
  pageIndex,
  pageCount,
  loading = false,
  viewedPaths,
  activeFilePath,
  searchQuery,
  statusFilter,
  onSearchChange,
  onStatusFilterChange,
  onSelectFile,
  onStepPage,
  onCollapseSidebar,
}: BranchCompareFileTreeProps) {
  const [viewMode, setViewMode] = useState<"tree" | "list">("tree");
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());

  const tree = useMemo(
    () => buildCompactCompareFileTree(files, viewedPaths),
    [files, viewedPaths],
  );

  const allDirPaths = useMemo(() => collectCompareTreeDirPaths(tree), [tree]);
  const allExpanded = allDirPaths.length === 0 || collapsedDirs.size === 0;

  const toggleDir = useCallback((dirPath: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
      }
      return next;
    });
  }, []);

  const toggleAllDirs = useCallback(() => {
    if (allExpanded) {
      setCollapsedDirs(new Set(allDirPaths));
    } else {
      setCollapsedDirs(new Set());
    }
  }, [allDirPaths, allExpanded]);

  const filterPills = useMemo(() => {
    const added = statusCounts.added;
    const modified = statusCounts.modified;
    const deleted = statusCounts.deleted;
    const unviewed = Math.max(0, totalFiles - viewedPaths.size);

    const nonZeroStatuses: Array<{ key: BranchCompareStatusFilter; label: string; count: number }> = [];
    if (added > 0) nonZeroStatuses.push({ key: "A", label: "新增", count: added });
    if (modified > 0) nonZeroStatuses.push({ key: "M", label: "修改", count: modified });
    if (deleted > 0) nonZeroStatuses.push({ key: "D", label: "删除", count: deleted });

    // Only show filter bar when multiple change types exist or a filter is active (keeps sidebar clean!)
    const hasViewedProgress = viewedPaths.size > 0 && unviewed > 0;
    if (nonZeroStatuses.length <= 1 && !hasViewedProgress && statusFilter === "all") {
      return [];
    }

    const pills: Array<{ key: BranchCompareStatusFilter; label: string; count: number }> = [
      { key: "all", label: "全部", count: totalFiles },
    ];
    if (hasViewedProgress || statusFilter === "unviewed") {
      pills.push({ key: "unviewed", label: "未查看", count: unviewed });
    }
    if (nonZeroStatuses.length > 1) {
      pills.push(...nonZeroStatuses);
    }
    return pills;
  }, [statusCounts.added, statusCounts.deleted, statusCounts.modified, statusFilter, totalFiles, viewedPaths.size]);

  const renderTreeNode = (node: BranchCompareTreeNode, depth: number) => {
    if (node.isDir) {
      const expanded = !collapsedDirs.has(node.path);
      return (
        <div key={`dir:${node.path}`} className="bc-tree-dir-group">
          <button
            type="button"
            className="bc-tree-row bc-tree-row--dir"
            style={{ paddingLeft: 8 + depth * 14 }}
            title={`${node.path}（${node.fileCount} 个文件，+${node.additions} / -${node.deletions}）`}
            aria-expanded={expanded}
            onClick={() => toggleDir(node.path)}
          >
            <span className={`bc-tree-chevron${expanded ? " bc-tree-chevron--expanded" : ""}`}>
              <ExplorerTreeChevron />
            </span>
            <ExplorerTreeFolderIcon
              name={node.name.split("/").pop() ?? node.name}
              expanded={expanded}
              className="bc-tree-icon"
            />
            <span className="bc-tree-label">{node.name}</span>
          </button>
          {expanded && node.children ? (
            <div className="bc-tree-children">
              {node.children.map((child) => renderTreeNode(child, depth + 1))}
            </div>
          ) : null}
        </div>
      );
    }

    const file = node.file!;
    return (
      <TreeFileRow
        key={`file:${file.path}`}
        file={file}
        depth={depth}
        flat={false}
        isActive={activeFilePath === file.path}
        isViewed={viewedPaths.has(file.path)}
        onSelectFile={onSelectFile}
      />
    );
  };

  return (
    <div className="bc-file-tree">
      <div className="bc-file-tree__header">
        <span className="bc-file-tree__title">
          变更文件 <span className="bc-file-tree__count">{filteredTotalFiles}</span>
        </span>
        <div className="bc-file-tree__header-actions">
          {viewMode === "tree" && allDirPaths.length > 0 ? (
            <Tooltip title={allExpanded ? "收起全部目录" : "展开全部目录"}>
              <Button
                type="text"
                size="small"
                className="bc-icon-btn"
                aria-label={allExpanded ? "收起全部目录" : "展开全部目录"}
                icon={allExpanded ? <VerticalAlignTopOutlined /> : <VerticalAlignBottomOutlined />}
                onClick={toggleAllDirs}
              />
            </Tooltip>
          ) : null}
          <Tooltip title={viewMode === "tree" ? "平铺列表" : "目录树"}>
            <Button
              type="text"
              size="small"
              className="bc-icon-btn"
              aria-label={viewMode === "tree" ? "切换为平铺列表" : "切换为目录树"}
              icon={viewMode === "tree" ? <UnorderedListOutlined /> : <ApartmentOutlined />}
              onClick={() => setViewMode((m) => (m === "tree" ? "list" : "tree"))}
            />
          </Tooltip>
          {onCollapseSidebar ? (
            <Tooltip title="收起文件列表">
              <Button
                type="text"
                size="small"
                className="bc-icon-btn"
                aria-label="收起文件列表"
                icon={<MenuFoldOutlined />}
                onClick={onCollapseSidebar}
              />
            </Tooltip>
          ) : null}
        </div>
      </div>

      <div className="bc-file-tree__search">
        <Input
          size="small"
          allowClear
          prefix={<SearchOutlined style={{ color: "var(--ant-color-text-quaternary)" }} />}
          placeholder="搜索变更文件..."
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
        />
      </div>

      {filterPills.length > 0 ? (
        <div className="bc-file-tree__filters" role="tablist" aria-label="文件筛选">
          {filterPills.map((opt) => {
            const selected = statusFilter === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`bc-filter-pill${selected ? " bc-filter-pill--active" : ""}`}
                onClick={() => onStatusFilterChange(opt.key)}
              >
                <span>{opt.label}</span>
                <span className="bc-filter-pill__count">{opt.count}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="bc-file-tree__body">
        {files.length === 0 ? (
          <div className="bc-file-tree__empty">
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="无匹配变更文件" />
          </div>
        ) : viewMode === "tree" ? (
          <div className="bc-tree-list">{tree.map((node) => renderTreeNode(node, 0))}</div>
        ) : (
          <div className="bc-tree-list">
            {files.map((file) => (
              <TreeFileRow
                key={`flat:${file.path}`}
                file={file}
                depth={0}
                flat
                isActive={activeFilePath === file.path}
                isViewed={viewedPaths.has(file.path)}
                onSelectFile={onSelectFile}
              />
            ))}
          </div>
        )}
      </div>

      {pageCount > 1 && onStepPage ? (
        <div className="bc-file-tree__pager">
          <Button
            type="text"
            size="small"
            className="bc-icon-btn"
            aria-label="上一页"
            icon={<LeftOutlined />}
            disabled={loading || pageIndex <= 0}
            onClick={() => onStepPage(-1)}
          />
          <span className="bc-file-tree__pager-text">
            第 {pageIndex + 1}/{pageCount} 页
          </span>
          <Button
            type="text"
            size="small"
            className="bc-icon-btn"
            aria-label="下一页"
            icon={<RightOutlined />}
            disabled={loading || pageIndex >= pageCount - 1}
            onClick={() => onStepPage(1)}
          />
        </div>
      ) : null}
    </div>
  );
});
