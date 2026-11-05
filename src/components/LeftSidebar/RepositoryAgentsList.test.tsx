import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { CollabAgentBinding, CollabAgentSummary } from "../../types/collaboration";
import { agentsForRepository, RepositoryAgentsList } from "./RepositoryAgentsList";

const agent = (id: string, scope: "global" | "repository", status: CollabAgentSummary["status"], repositoryId: number, bindingStatus: "active" | "unbound" = "active"): CollabAgentSummary => ({
  id, name: id, scope, status, bindings: [{ repositoryId, status: bindingStatus } as CollabAgentBinding],
} as CollabAgentSummary);

describe("repository agents in sidebar", () => {
  const agents = [agent("前端", "repository", "enabled", 1), agent("草稿", "repository", "draft", 1), agent("已停用", "repository", "disabled", 1), agent("已解绑", "repository", "enabled", 1, "unbound"), agent("其他仓库", "repository", "enabled", 2), agent("全局", "global", "enabled", 1)];
  test("shows active bindings for the selected repository, excluding disabled and global agents", () => {
    expect(agentsForRepository(agents, 1).map(item => item.name)).toEqual(["前端", "草稿"]);
    expect(agentsForRepository(agents, 2).map(item => item.name)).toEqual(["其他仓库"]);
  });
  test("renders bound agents as configurable rows under the repository", () => {
    const html = renderToStaticMarkup(<RepositoryAgentsList agents={agents} repositoryId={1} onActivate={() => {}} />);
    expect(html).toContain('aria-label="仓库智能体"');
    expect(html).toContain('title="打开 前端"');
    expect(html).not.toContain("其他仓库");
  });
});
