import { CompassOutlined } from "@ant-design/icons";
import { Collapse } from "antd";
import { AuthorPanelPageShell } from "../AuthorPanel/AuthorPanelPageShell";
import { CollabGroupsHubSection } from "../Collaboration/groups/CollabGroupsHubSection";
import { CollabResourcesHubSection } from "../Collaboration/resources/CollabResourcesHubSection";
import { RepositoryAgentsManager } from "./RepositoryAgentsManager";

export function AgentManagementPage() {
  return <AuthorPanelPageShell icon={<CompassOutlined />} title="智能体" subtitle="统一管理全局智能体和仓库智能体，配置身份、能力与工作范围。">
    <RepositoryAgentsManager />
    <Collapse items={[
      { key: "groups", label: "智能体群组", children: <CollabGroupsHubSection /> },
      { key: "resources", label: "共享资源", children: <CollabResourcesHubSection /> },
    ]} />
  </AuthorPanelPageShell>;
}
