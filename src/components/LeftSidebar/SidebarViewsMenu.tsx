import { useState } from "react";
import { App, Dropdown } from "antd";
import { CheckOutlined, EllipsisOutlined } from "@ant-design/icons";
import "./SidebarViewsMenu.css";
import { saveLeftSidebarRequirementsPanelVisibleToStore, saveLeftSidebarWorkspaceListVisibleToStore, saveRepoPanelPlacementToStore, saveWiseDefaultConfig } from "../../services/wiseDefaultConfigStore";

export interface SidebarViewsMenuProps {
  workspace: boolean;
  requirements: boolean;
  monitor: boolean;
  git: boolean;
  files: boolean;
  sessions: boolean;
  onSessionsChange: (visible: boolean) => void;
}

export function SidebarViewsMenu({ workspace, requirements, monitor, git, files, sessions, onSessionsChange }: SidebarViewsMenuProps) {
  const { message } = App.useApp();
  const [saving, setSaving] = useState(false);
  const views = [
    { key: "git", label: "源代码管理", checked: git },
    { key: "files", label: "文件", checked: files },
    { key: "requirements", label: "需求", checked: requirements },
    { key: "monitor", label: "运行面板", checked: monitor },
    { key: "sessions", label: "会话动态", checked: sessions },
    { key: "workspace", label: "工作区", checked: workspace },
  ];
  const toggle = async (key: string) => {
    if (saving) return;
    setSaving(true);
    try {
      switch (key) {
        case "git": await saveRepoPanelPlacementToStore({ gitPanelPlacement: git ? "hidden" : "visible" }); break;
        case "files": await saveRepoPanelPlacementToStore({ filesPanelPlacement: files ? "hidden" : "visible" }); break;
        case "requirements": await saveLeftSidebarRequirementsPanelVisibleToStore(!requirements); break;
        case "monitor": await saveWiseDefaultConfig(monitor ? { showLeftSidebarMonitorPanel: false } : { showLeftSidebarMonitorPanel: true, monitorPanelPlacement: "left" }); break;
        case "workspace": await saveLeftSidebarWorkspaceListVisibleToStore(!workspace); break;
        case "sessions": onSessionsChange(!sessions); break;
      }
    } catch (error) { message.error(`保存显示设置失败：${error instanceof Error ? error.message : String(error)}`); }
    finally { setSaving(false); }
  };
  return <Dropdown trigger={["click"]} placement="bottomRight" overlayClassName="app-sidebar-views-dropdown" menu={{ items: views.map(view => ({ key: view.key, label: view.label, icon: view.checked ? <CheckOutlined /> : <span className="app-sidebar-views-dropdown__unchecked" />, disabled: saving })), onClick: ({ key }) => void toggle(key) }}>
    <button type="button" className="app-left-sidebar-topbar-btn" aria-label="配置左栏模块显示" title="配置左栏模块显示"><EllipsisOutlined /></button>
  </Dropdown>;
}
