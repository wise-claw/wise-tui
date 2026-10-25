import { ClaudeCodeUsageHeaderBtn } from "../ClaudeCodeUsagePopover";
import { WindowChromeDragUnderlay } from "../shared/WindowChromeDragUnderlay";
import { HoverHint } from "../shared/HoverHint";
import { ClaudeCodeToolsTopbarTrigger } from "../ClaudeSessions/ClaudeCodeToolsTopbarTrigger";
import { DefaultConfigTopbarTrigger } from "./DefaultConfigTopbarTrigger";
import { NewMainWindowTopbarTrigger } from "./NewMainWindowTopbarTrigger";
import { IconSettings } from "../icons/IconSettings";
import { IconFileTreeExplorer } from "../WorkspaceFileTreeRail/IconFileTreeExplorer";
import type { AuthorPane } from "../../types/viewMode";
import { resetOverlayDragCursorOnInteractiveHover } from "../../services/windowChromeDrag";
import { useCallback, type PointerEvent as ReactPointerEvent } from "react";
import "./NewMainWindowTopbarTrigger.css";

interface LeftSidebarTopbarProps {
  executionEngine?: import("../../constants/sessionExecutionEngine").SessionExecutionEngine;
  executionRepositoryPath?: string;
  executionSessionId?: string;
  authorDisabled?: boolean;
  authorTooltip?: string;
  activeRepositoryPath?: string;
  activeRepositoryId?: number | null;
  fileTreeRailOpen?: boolean;
  onToggleFileTreeRail?: () => void;
  onOpenAuthor: (pane?: AuthorPane) => void;
}

export function LeftSidebarTopbar({
  executionEngine = "claude",
  executionRepositoryPath,
  executionSessionId,
  authorDisabled = false,
  authorTooltip = "工作台配置",
  activeRepositoryPath,
  activeRepositoryId = null,
  fileTreeRailOpen = false,
  onToggleFileTreeRail,
  onOpenAuthor,
}: LeftSidebarTopbarProps) {
  const handleActionsPointerOver = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    resetOverlayDragCursorOnInteractiveHover(event.target);
  }, []);

  return (
    <div className="app-left-sidebar-topbar">
      <WindowChromeDragUnderlay className="app-left-sidebar-topbar-drag-underlay" />
      <div className="app-left-sidebar-topbar-brand app-logo-draggable">
        <span className="app-left-sidebar-topbar-mark" aria-hidden>
          W
        </span>
      </div>
      <div
        className="app-left-sidebar-topbar-actions"
        onPointerOver={handleActionsPointerOver}
      >
        <HoverHint title={authorDisabled ? authorTooltip : "工作台配置"}>
          <button
            type="button"
            className="app-left-sidebar-topbar-btn"
            aria-label="打开工作台配置"
            disabled={authorDisabled}
            onClick={() => onOpenAuthor()}
          >
            <IconSettings />
          </button>
        </HoverHint>
        <NewMainWindowTopbarTrigger activeRepositoryId={activeRepositoryId} />
        <DefaultConfigTopbarTrigger />
        <ClaudeCodeUsageHeaderBtn repositoryPath={activeRepositoryPath} />
        <ClaudeCodeToolsTopbarTrigger
          key={executionEngine}
          engine={executionEngine}
          sessionId={executionSessionId}
          variant="sidebar"
          repositoryPath={executionRepositoryPath || activeRepositoryPath}
          onOpenAuthorConfig={authorDisabled ? undefined : onOpenAuthor}
        />
        {onToggleFileTreeRail ? (
          <HoverHint title={fileTreeRailOpen ? "关闭文件树" : "打开文件树"}>
            <button
              type="button"
              className={`app-left-sidebar-topbar-btn${
                fileTreeRailOpen ? " app-left-sidebar-topbar-btn--active" : ""
              }`}
              aria-label={fileTreeRailOpen ? "关闭文件树" : "打开文件树"}
              aria-pressed={fileTreeRailOpen}
              onClick={onToggleFileTreeRail}
            >
              <IconFileTreeExplorer />
            </button>
          </HoverHint>
        ) : null}
      </div>
    </div>
  );
}
