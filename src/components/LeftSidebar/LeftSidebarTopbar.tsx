import { ClaudeCodeUsageHeaderBtn } from "../ClaudeCodeUsagePopover";
import { WindowChromeDragUnderlay } from "../shared/WindowChromeDragUnderlay";
import { HoverHint } from "../shared/HoverHint";
import { ClaudeCodeToolsTopbarTrigger } from "../ClaudeSessions/ClaudeCodeToolsTopbarTrigger";
import { IconSettings } from "../icons/IconSettings";
import type { AuthorPane } from "../../types/viewMode";
import { resetOverlayDragCursorOnInteractiveHover } from "../../services/windowChromeDrag";
import { useCallback, useEffect, type PointerEvent as ReactPointerEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import { safeUnlisten } from "../../utils/safeTauriUnlisten";
import "./NewMainWindowTopbarTrigger.css";
import { SidebarViewsMenu, type SidebarViewsMenuProps } from "./SidebarViewsMenu";

interface LeftSidebarTopbarProps {
  views: SidebarViewsMenuProps;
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
  views,
  executionEngine = "claude",
  executionRepositoryPath,
  executionSessionId,
  authorDisabled = false,
  authorTooltip = "工作台配置",
  activeRepositoryPath,
  onOpenAuthor,
}: LeftSidebarTopbarProps) {
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen("global-open-default-config", () => onOpenAuthor("defaults"))
      .then((fn) => { if (cancelled) safeUnlisten(fn); else unlisten = fn; })
      .catch(() => {});
    return () => { cancelled = true; safeUnlisten(unlisten); };
  }, [onOpenAuthor]);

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
        <ClaudeCodeUsageHeaderBtn repositoryPath={activeRepositoryPath} />
        <ClaudeCodeToolsTopbarTrigger
          key={executionEngine}
          engine={executionEngine}
          sessionId={executionSessionId}
          variant="sidebar"
          repositoryPath={executionRepositoryPath || activeRepositoryPath}
          onOpenAuthorConfig={authorDisabled ? undefined : onOpenAuthor}
        />
        <SidebarViewsMenu {...views} />
      </div>
    </div>
  );
}
