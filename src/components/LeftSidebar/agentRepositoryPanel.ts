export interface AgentPanelContext {
  kind: "global" | "repository";
  path: string;
  name: string;
}

/** File and Git panels follow the selected agent's own directory. */
export function resolveAgentPanelContext(input: {
  agentId: string | null;
  repositoryId?: number | null;
  globalDirectory: { id: string; path: string; name: string } | null;
}): AgentPanelContext | null {
  if (!input.agentId) return null;
  const directory = input.globalDirectory?.id === input.agentId ? input.globalDirectory : null;
  return { kind: input.repositoryId != null ? "repository" : "global", path: directory?.path?.trim() ?? "", name: directory?.name?.trim() ?? "" };
}
