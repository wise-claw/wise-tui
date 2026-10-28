import { Dropdown } from "antd";
import { DownOutlined } from "@ant-design/icons";
import "./workspaceAgents.css";

export type WorkspaceAgentView = "workspace" | "agents";
const STORAGE_KEY = "wise.leftPanel.workspaceAgentView";
export function readWorkspaceAgentView(): WorkspaceAgentView {
  try { return window.localStorage.getItem(STORAGE_KEY) === "agents" ? "agents" : "workspace"; }
  catch { return "workspace"; }
}
export function saveWorkspaceAgentView(view: WorkspaceAgentView): void {
  try { window.localStorage.setItem(STORAGE_KEY, view); } catch { /* Storage may be unavailable. */ }
}

/** Keep the switch separate from the header's collapse and drag actions. */
export function WorkspaceAgentViewSwitch({ value, onChange }: {
  value: WorkspaceAgentView; onChange: (value: WorkspaceAgentView) => void;
}) {
  return <span onClick={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()}>
    <Dropdown trigger={["click"]} menu={{ selectedKeys: [value], selectable: true, items: [
      { key: "workspace", label: "工作区" }, { key: "agents", label: "智能体" },
    ], onClick: ({ key }) => { if (key === "workspace" || key === "agents") onChange(key); } }}>
      <button type="button" className="workspace-agent-view-switch" aria-label="切换工作区或智能体" aria-haspopup="menu">
        {value === "agents" ? "智能体" : "工作区"}<DownOutlined />
      </button>
    </Dropdown>
  </span>;
}
