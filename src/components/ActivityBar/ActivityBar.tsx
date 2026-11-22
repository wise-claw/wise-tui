import { memo } from "react";
import { Tooltip } from "antd";
import {
  BranchesOutlined,
  ClockCircleOutlined,
  CompassOutlined,
  EditOutlined,
  GatewayOutlined,
  MessageOutlined,
  SettingOutlined,
} from "@ant-design/icons";
import { useAutomationPause } from "../../services/automationPauseStore";
import type { ViewMode } from "../../types/viewMode";
import "./ActivityBar.css";

export interface ActivityBarProps {
  viewMode: ViewMode;
  sidebarCollapsed: boolean;
  onSelectChat: () => void;
  onSelectAgents: () => void;
  onSelectWorkflows: () => void;
  onSelectScheduledTasks: () => void;
  onSelectChannels: () => void;
  onSelectWriting: () => void;
  onSelectSettings: () => void;
}

interface ActivityBarItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  active: boolean;
  warningDot?: boolean;
  onClick: () => void;
}

export const ActivityBar = memo(function ActivityBar({
  viewMode,
  sidebarCollapsed,
  onSelectChat,
  onSelectAgents,
  onSelectWorkflows,
  onSelectScheduledTasks,
  onSelectChannels,
  onSelectWriting,
  onSelectSettings,
}: ActivityBarProps) {
  const automationPause = useAutomationPause();
  const isChat = viewMode.kind === "chat";
  const isAgents = viewMode.kind === "agents";
  const isWorkflows = viewMode.kind === "workflows";
  const isScheduledTasks =
    viewMode.kind === "scheduled-tasks" ||
    (viewMode.kind === "cockpit" && viewMode.hubPane === "automation");
  const isChannels = viewMode.kind === "channels";
  const isWriting = viewMode.kind === "writing";
  const isAuthor = viewMode.kind === "author";

  const topItems: ActivityBarItem[] = [
    {
      key: "chat",
      label: isChat ? (sidebarCollapsed ? "展开工作区侧栏" : "收起工作区侧栏") : "工作台对话",
      icon: <MessageOutlined />,
      active: isChat,
      onClick: onSelectChat,
    },
    {
      key: "agents",
      label: "智能体",
      icon: <CompassOutlined />,
      active: isAgents,
      onClick: onSelectAgents,
    },
    {
      key: "workflows",
      label: "工作流",
      icon: <BranchesOutlined />,
      active: isWorkflows,
      onClick: onSelectWorkflows,
    },
    {
      key: "scheduled-tasks",
      label: automationPause.global ? "定时任务（已全局暂停）" : "定时任务",
      icon: <ClockCircleOutlined />,
      active: isScheduledTasks,
      warningDot: automationPause.global,
      onClick: onSelectScheduledTasks,
    },
    {
      key: "channels",
      label: "远程入口",
      icon: <GatewayOutlined />,
      active: isChannels,
      onClick: onSelectChannels,
    },
    {
      key: "writing",
      label: "写作工坊（AI 写文章）",
      icon: <EditOutlined />,
      active: isWriting,
      onClick: onSelectWriting,
    },
  ];

  return (
    <aside className="app-activity-bar" aria-label="主导航栏">
      <div className="app-activity-bar__drag-top" data-tauri-drag-region />
      <nav className="app-activity-bar__group app-activity-bar__group--top" aria-label="主要功能">
        {topItems.map((item) => (
          <Tooltip key={item.key} title={item.label} placement="right" mouseEnterDelay={0.25}>
            <button
              type="button"
              className={`app-activity-bar__btn${item.active ? " app-activity-bar__btn--active" : ""}`}
              aria-label={item.label}
              aria-current={item.active ? "page" : undefined}
              onClick={item.onClick}
            >
              <span className="app-activity-bar__icon">{item.icon}</span>
              {item.warningDot ? (
                <span className="app-activity-bar__dot app-activity-bar__dot--warning" aria-hidden="true" />
              ) : null}
            </button>
          </Tooltip>
        ))}
      </nav>
      <div className="app-activity-bar__group app-activity-bar__group--bottom">
        <Tooltip title="工作台设置" placement="right" mouseEnterDelay={0.25}>
          <button
            type="button"
            className={`app-activity-bar__btn${isAuthor ? " app-activity-bar__btn--active" : ""}`}
            aria-label="工作台设置"
            aria-current={isAuthor ? "page" : undefined}
            onClick={onSelectSettings}
          >
            <span className="app-activity-bar__icon">
              <SettingOutlined />
            </span>
          </button>
        </Tooltip>
      </div>
    </aside>
  );
});
