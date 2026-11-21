import { memo } from "react";
import { Tooltip } from "antd";
import {
  EditOutlined,
  MessageOutlined,
  SettingOutlined,
} from "@ant-design/icons";
import type { ViewMode } from "../../types/viewMode";
import "./ActivityBar.css";

export interface ActivityBarProps {
  viewMode: ViewMode;
  sidebarCollapsed: boolean;
  onSelectChat: () => void;
  onSelectWriting: () => void;
  onSelectSettings: () => void;
}

interface ActivityBarItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  active: boolean;
  onClick: () => void;
}

export const ActivityBar = memo(function ActivityBar({
  viewMode,
  sidebarCollapsed,
  onSelectChat,
  onSelectWriting,
  onSelectSettings,
}: ActivityBarProps) {
  const isChat = viewMode.kind === "chat";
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
