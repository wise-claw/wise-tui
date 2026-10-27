import { ApartmentOutlined } from "@ant-design/icons";
import { AuthorPanelPageShell } from "../../AuthorPanel/AuthorPanelPageShell";
import { CollabResourcesHubSection } from "../resources/CollabResourcesHubSection";
import { CollabAgentsHubSection } from "./CollabAgentsHubSection";

/** 配置中心「协作智能体」：创建/启用仓库智能体，并管理跨项目共享资源。 */
export function CollabAgentsAuthorPage() {
  return (
    <AuthorPanelPageShell
      id="collab-agents"
      icon={<ApartmentOutlined />}
      title="协作智能体"
      subtitle="为智能体绑定仓库、配置能力与共享资源，在会话中 @ 它规划和执行多仓库任务。"
    >
      <div className="collab-author-page">
        <CollabAgentsHubSection />
        <CollabResourcesHubSection />
      </div>
    </AuthorPanelPageShell>
  );
}
