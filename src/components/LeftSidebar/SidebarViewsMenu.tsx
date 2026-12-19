import { useState } from "react";
import { App, Dropdown } from "antd";
import { CheckOutlined, EllipsisOutlined } from "@ant-design/icons";
import "./SidebarViewsMenu.css";
import { saveLeftSidebarRequirementsPanelVisibleToStore, saveLeftSidebarWorkspaceListVisibleToStore, saveRepoPanelPlacementToStore, saveWiseDefaultConfig } from "../../services/wiseDefaultConfigStore";

export type SidebarViewKey = "git" | "files" | "requirements" | "monitor" | "sessions" | "workspace";

export interface SidebarViewItemConfig {
  key: SidebarViewKey;
  label: string;
  shortcutHint?: string;
}

export const SIDEBAR_VIEW_ITEMS: readonly SidebarViewItemConfig[] = [
  { key: "git", label: "源代码管理", shortcutHint: "⌘G / Ctrl+G" },
  { key: "files", label: "文件", shortcutHint: "⌘E / Ctrl+E" },
  { key: "requirements", label: "需求", shortcutHint: "⌥R / Alt+R" },
  { key: "monitor", label: "运行面板" },
  { key: "sessions", label: "会话动态" },
  { key: "workspace", label: "工作区" },
];

export function formatSidebarViewLabel(item: Pick<SidebarViewItemConfig, "label" | "shortcutHint">): string {
  return item.shortcutHint ? `${item.label}（${item.shortcutHint}）` : item.label;
}

export interface SidebarViewsMenuProps {
  workspace: boolean;
  requirements: boolean;
  monitor: boolean;
  git: boolean;
  files: boolean;
  sessions: boolean;
  onSessionsChange: (visible: boolean) => void;
  onToggleFiles?: () => void | Promise<void>;
}

export function SidebarViewsMenu({ workspace, requirements, monitor, git, files, sessions, onSessionsChange, onToggleFiles }: SidebarViewsMenuProps) {
  const { message } = App.useApp();
  const [saving, setSaving] = useState(false);
  const checkedByKey: Record<SidebarViewKey, boolean> = {
    git,
    files,
    requirements,
    monitor,
    sessions,
    workspace,
  };
  const toggle = async (key: string) => {
    if (saving) return;
    setSaving(true);
    try {
      switch (key) {
        case "git": await saveRepoPanelPlacementToStore({ gitPanelPlacement: git ? "hidden" : "visible" }); break;
        case "files":
          if (onToggleFiles) {
            await onToggleFiles();
          } else {
            await saveRepoPanelPlacementToStore({ filesPanelPlacement: files ? "hidden" : "visible" });
          }
          break;
        case "requirements": await saveLeftSidebarRequirementsPanelVisibleToStore(!requirements); break;
        case "monitor": await saveWiseDefaultConfig(monitor ? { showLeftSidebarMonitorPanel: false } : { showLeftSidebarMonitorPanel: true, monitorPanelPlacement: "left" }); break;
        case "workspace": await saveLeftSidebarWorkspaceListVisibleToStore(!workspace); break;
        case "sessions": onSessionsChange(!sessions); break;
      }
    } catch (error) { message.error(`保存显示设置失败：${error instanceof Error ? error.message : String(error)}`); }
    finally { setSaving(false); }
  };
  return <Dropdown
    trigger={["click"]}
    placement="bottomRight"
    classNames={{ root: "app-sidebar-views-dropdown" }}
    menu={{
      items: SIDEBAR_VIEW_ITEMS.map((view) => ({
        key: view.key,
        label: <span className="app-sidebar-views-dropdown__label">{formatSidebarViewLabel(view)}</span>,
        icon: checkedByKey[view.key] ? <CheckOutlined /> : <span className="app-sidebar-views-dropdown__unchecked" />,
        disabled: saving,
      })),
      onClick: ({ key }) => void toggle(key),
    }}
  >
    <button type="button" className="app-left-sidebar-topbar-btn" aria-label="配置左栏模块显示" title="配置左栏模块显示"><EllipsisOutlined /></button>
  </Dropdown>;
}
