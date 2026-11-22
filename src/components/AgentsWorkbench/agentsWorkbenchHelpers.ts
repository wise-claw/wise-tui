import type { Repository } from "../../types";
import type { CollabAgentSummary } from "../../types/collaboration";

export type AgentScopeFilter = "all" | "global" | "repository";
export type AgentStatusFilter = "all" | "enabled" | "disabled" | "archived";

export interface AgentsFilterInput {
  query: string;
  scope: AgentScopeFilter;
  status: AgentStatusFilter;
}

export interface AgentsSummaryStats {
  total: number;
  enabled: number;
  globalCount: number;
  repoCount: number;
  archived: number;
}

export function summarizeCollabAgents(agents: readonly CollabAgentSummary[]): AgentsSummaryStats {
  let enabled = 0;
  let globalCount = 0;
  let repoCount = 0;
  let archived = 0;

  for (const agent of agents) {
    if (agent.status === "enabled") enabled += 1;
    if (agent.status === "archived") archived += 1;
    if (agent.scope === "global") globalCount += 1;
    else repoCount += 1;
  }

  return {
    total: agents.length,
    enabled,
    globalCount,
    repoCount,
    archived,
  };
}

export function filterCollabAgents(
  agents: readonly CollabAgentSummary[],
  filters: AgentsFilterInput,
  repositories: readonly Repository[],
): CollabAgentSummary[] {
  const q = filters.query.trim().toLowerCase();
  const repoNameById = new Map(repositories.map((repo) => [repo.id, repo.name]));

  return agents.filter((agent) => {
    if (filters.scope !== "all" && agent.scope !== filters.scope) {
      return false;
    }
    if (filters.status === "all") {
      if (agent.status === "archived") return false;
    } else if (agent.status !== filters.status) {
      return false;
    }
    if (!q) return true;

    const boundNames = agent.bindings
      .filter((b) => b.status === "active")
      .map((b) => repoNameById.get(b.repositoryId) ?? "")
      .join(" ");

    return [agent.name, agent.description ?? "", agent.engineId, boundNames].some((val) =>
      val.toLowerCase().includes(q),
    );
  });
}
