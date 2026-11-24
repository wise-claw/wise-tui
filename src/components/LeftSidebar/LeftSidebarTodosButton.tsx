import { useWorkspaceTodoIncompleteCount } from "../../hooks/useWorkspaceTodoIncompleteCount";
import {
  toggleWorkspaceTodosPanel,
  useWorkspaceTodosPanelOpen,
} from "../../stores/workspaceTodosPanelStore";
import { DeferredHoverTooltip } from "../shared/DeferredHoverTooltip";
import { WorkspaceRemindersIcon } from "./SidebarIcons";

export interface LeftSidebarTodosButtonProps {
  /** 仅在存在未完成待办或面板已打开时展示，作为页面轻量数量提示。 */
  onlyWhenHasIncomplete?: boolean;
}

/**
 * 侧栏「待办事项」入口：打开右栏四象限看板，未完成数以角标提示。
 * 待办为全局作用域，不随工作区/仓库切换变化。
 */
export function LeftSidebarTodosButton({
  onlyWhenHasIncomplete = false,
}: LeftSidebarTodosButtonProps = {}) {
  const open = useWorkspaceTodosPanelOpen();
  const incompleteCount = useWorkspaceTodoIncompleteCount();
  if (onlyWhenHasIncomplete && incompleteCount === 0 && !open) {
    return null;
  }
  const badge = incompleteCount > 99 ? "99+" : String(incompleteCount);
  const label = incompleteCount > 0 ? `待办事项（${incompleteCount} 项未完成）` : "待办事项";

  if (onlyWhenHasIncomplete) {
    return (
      <DeferredHoverTooltip title={label}>
        <button
          title={label}
          type="button"
          className={`app-workspace-todo-hint-pill${open ? " app-workspace-todo-hint-pill--active" : ""}`}
          aria-label={label}
          aria-pressed={open}
          onClick={() => toggleWorkspaceTodosPanel()}
        >
          <WorkspaceRemindersIcon />
          {incompleteCount > 0 ? (
            <span className="app-workspace-todo-hint-pill__count">{badge}</span>
          ) : null}
        </button>
      </DeferredHoverTooltip>
    );
  }

  return (
    <DeferredHoverTooltip title={label}>
      <button
        title={label}
        type="button"
        className={`app-repository-header-btn${open ? " app-repository-header-btn--active" : ""}`}
        aria-label={label}
        aria-pressed={open}
        onClick={() => toggleWorkspaceTodosPanel()}
      >
        <span className="app-repository-action-icon-wrap">
          <WorkspaceRemindersIcon />
          {incompleteCount > 0 ? (
            <span className="app-repository-action-count-badge app-repository-action-count-badge--workspace-reminders">
              {badge}
            </span>
          ) : null}
        </span>
      </button>
    </DeferredHoverTooltip>
  );
}