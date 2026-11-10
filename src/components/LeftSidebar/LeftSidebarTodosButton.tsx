import { useWorkspaceTodoIncompleteCount } from "../../hooks/useWorkspaceTodoIncompleteCount";
import {
  toggleWorkspaceTodosPanel,
  useWorkspaceTodosPanelOpen,
} from "../../stores/workspaceTodosPanelStore";
import { DeferredHoverTooltip } from "../shared/DeferredHoverTooltip";
import { WorkspaceRemindersIcon } from "./SidebarIcons";

/**
 * 侧栏「待办事项」入口：打开右栏四象限看板，未完成数以角标提示。
 * 待办为全局作用域，不随工作区/仓库切换变化。
 */
export function LeftSidebarTodosButton() {
  const open = useWorkspaceTodosPanelOpen();
  const incompleteCount = useWorkspaceTodoIncompleteCount();
  const badge = incompleteCount > 99 ? "99+" : String(incompleteCount);
  const label = incompleteCount > 0 ? `待办事项（${incompleteCount} 项未完成）` : "待办事项";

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