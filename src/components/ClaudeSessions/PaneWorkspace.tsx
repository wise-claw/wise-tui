import { createContext, useContext, useCallback, useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { markPaneActive } from "../../stores/activePaneIndexStore";
import { useRepositoryFileDragOpen } from "../../hooks/useRepositoryFileDragOpen";
import {
  clampWorkspaceFileTreeRailWidthPx,
  WORKSPACE_FILE_TREE_RAIL_DEFAULT_WIDTH_PX,
} from "../../utils/workspaceFileTreeRailStorage";
import type { GitPanelOpenFileOptions } from "../GitPanel/types";
import { MainLayoutResizeHandle } from "../MainLayoutResizeHandle";
import { useRepositoryFileEditorOpenFile } from "../RepositoryFileEditorOpenFileContext";
import { RepositoryFileDropOverlay } from "./RepositoryFileDropOverlay";
import { WorkspaceFileTreeRail } from "../WorkspaceFileTreeRail";
import "./PaneWorkspace.css";

export const PaneFileTreeWidthContext = createContext<((paneIndex: number, width: number) => void) | null>(null);

/**
 * 多屏下「文件拖入打开」由 PaneWorkspace 根节点接管；单屏没有这层包装，
 * 由 ClaudeChat 根节点兜底。ClaudeChat 用本 Context 判断自己是否处在 PaneWorkspace
 * 里，避免两个落点同时亮蒙层、drop 被处理两次。
 */
export const InsidePaneWorkspaceContext = createContext(false);

interface PaneFileTreeControls {
  fileTreeRailOpen: boolean;
  onToggleFileTree: () => void;
}

interface PaneWorkspaceProps {
  paneIndex: number;
  repositoryPath: string;
  repositoryName: string;
  paneRef?: Ref<HTMLDivElement>;
  cornerButton?: ReactNode;
  children: (controls: PaneFileTreeControls) => ReactNode;
}

export function PaneWorkspace({
  paneIndex,
  repositoryPath,
  repositoryName,
  paneRef,
  cornerButton,
  children,
}: PaneWorkspaceProps) {
  const [open, setOpen] = useState(false);
  const [widthPx, setWidthPx] = useState(WORKSPACE_FILE_TREE_RAIL_DEFAULT_WIDTH_PX);
  const [paneWidthPx, setPaneWidthPx] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const setRootRef = useCallback((node: HTMLDivElement | null) => {
    rootRef.current = node;
    if (typeof paneRef === "function") paneRef(node);
    else if (paneRef) paneRef.current = node;
  }, [paneRef]);
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setPaneWidthPx(root.clientWidth));
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  const displayedWidthPx = paneWidthPx == null ? widthPx : Math.min(widthPx, paneWidthPx * 0.45);
  const reportTreeWidth = useContext(PaneFileTreeWidthContext);
  const treeWidth = open && repositoryPath ? displayedWidthPx + 1 : 0;
  useEffect(() => {
    reportTreeWidth?.(paneIndex, treeWidth);
  }, [reportTreeWidth, paneIndex, treeWidth]);
  useEffect(() => () => reportTreeWidth?.(paneIndex, 0), [reportTreeWidth, paneIndex]);
  const openFile = useRepositoryFileEditorOpenFile();
  const toggle = useCallback(() => setOpen((value) => !value), []);
  const close = useCallback(() => setOpen(false), []);
  const resize = useCallback((width: number) => {
    setWidthPx(clampWorkspaceFileTreeRailWidthPx(width));
  }, []);
  const handleOpenFile = useCallback((path: string, options?: GitPanelOpenFileOptions) => {
    markPaneActive(paneIndex);
    openFile(path, { ...options, fileRootPath: repositoryPath, targetPaneIndex: paneIndex });
  }, [openFile, paneIndex, repositoryPath]);

  /** 从文件树把文件拖到本屏任意位置即可打开（与点击文件树同一条通路）。 */
  const openDroppedFile = useCallback((relativePath: string) => {
    handleOpenFile(relativePath, { fromFileTree: true });
  }, [handleOpenFile]);
  const fileDragOpen = useRepositoryFileDragOpen({
    enabled: Boolean(repositoryPath?.trim()),
    onOpenFile: openDroppedFile,
  });

  return (
    <InsidePaneWorkspaceContext.Provider value={true}>
    <div
      ref={setRootRef}
      className="app-claude-sessions__pane app-claude-sessions__pane--workspace"
      data-pane-index={paneIndex}
      onMouseDownCapture={() => markPaneActive(paneIndex)}
      onFocusCapture={() => markPaneActive(paneIndex)}
      onDragOver={fileDragOpen.onDragOver}
      onDragLeave={fileDragOpen.onDragLeave}
      onDrop={fileDragOpen.onDrop}
    >
      {cornerButton}
      {open && repositoryPath ? (
        <>
          <div className="app-pane-file-tree" style={{ width: displayedWidthPx }}>
            <WorkspaceFileTreeRail
              key={repositoryPath}
              widthPx={displayedWidthPx}
              repositoryPath={repositoryPath}
              repositoryName={repositoryName}
              onOpenFile={handleOpenFile}
              onClose={close}
            />
          </div>
          <MainLayoutResizeHandle variant="left" startWidthPx={displayedWidthPx} onWidthChange={resize} />
        </>
      ) : null}
      <div className="app-pane-workspace-content">
        {children({ fileTreeRailOpen: open, onToggleFileTree: toggle })}
        {fileDragOpen.dropTargetPath ? (
          <RepositoryFileDropOverlay relativePath={fileDragOpen.dropTargetPath} />
        ) : null}
      </div>
    </div>
    </InsidePaneWorkspaceContext.Provider>
  );
}
