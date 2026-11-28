import type { ClaudeSession, Repository } from "../types";
import type { CollabAgentSummary } from "../types/collaboration";
import { normalizeRepositoryPathKey } from "./repositoryMainSessionBinding";
import { getSessionPreview } from "../components/ProgressMonitorPanel/historySessionDrawerChrome";
import { resolveSidebarSessionTitle, sidebarSessionPreferenceKey, type SidebarSessionPreference } from "../stores/sidebarSessionPreferencesStore";

export function normalizeWorkspaceSidebarFilterQuery(query: string): string {
  return query.trim().toLowerCase();
}

export function matchesWorkspaceSidebarAgent(
  agent: Pick<CollabAgentSummary, "name">,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  return agent.name.toLowerCase().includes(normalizedQuery);
}

export function matchesWorkspaceSidebarRepository(
  repository: Pick<Repository, "name" | "displayName" | "path">,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  const haystacks = [repository.displayName ?? "", repository.name, repository.path];
  return haystacks.some((item) => item.toLowerCase().includes(normalizedQuery));
}

export function matchesWorkspaceSidebarSession(
  session: ClaudeSession,
  repositoryPath: string,
  normalizedQuery: string,
  preferences: Record<string, Pick<SidebarSessionPreference, "title" | "autoTitle"> | undefined>,
): boolean {
  if (!normalizedQuery) return true;
  const key = sidebarSessionPreferenceKey(repositoryPath, session);
  const title = resolveSidebarSessionTitle(preferences[key], getSessionPreview(session) || "").toLowerCase();
  if (title.includes(normalizedQuery)) return true;
  return false;
}

export interface WorkspaceSidebarFilterResult {
  active: boolean;
  repositories: Repository[];
  autoExpandRepositoryIds: Set<number>;
  matchedSessionsByRepoPath: Map<string, ClaudeSession[]>;
  agents: CollabAgentSummary[];
}

export function filterWorkspaceSidebarItems(input: {
  query: string;
  repositories: readonly Repository[];
  sessions: readonly ClaudeSession[];
  agents: readonly CollabAgentSummary[];
  sessionPreferences: Record<string, Pick<SidebarSessionPreference, "title" | "autoTitle"> | undefined>;
}): WorkspaceSidebarFilterResult {
  const normalized = normalizeWorkspaceSidebarFilterQuery(input.query);
  if (!normalized) {
    return {
      active: false,
      repositories: [...input.repositories],
      autoExpandRepositoryIds: new Set<number>(),
      matchedSessionsByRepoPath: new Map<string, ClaudeSession[]>(),
      agents: [...input.agents],
    };
  }

  const sessionsByRepoPath = new Map<string, ClaudeSession[]>();
  for (const session of input.sessions) {
    const repoKey = normalizeRepositoryPathKey(session.repositoryPath ?? "");
    if (!repoKey) continue;
    const list = sessionsByRepoPath.get(repoKey);
    if (list) list.push(session);
    else sessionsByRepoPath.set(repoKey, [session]);
  }

  const filteredRepositories: Repository[] = [];
  const autoExpandRepositoryIds = new Set<number>();
  const matchedSessionsByRepoPath = new Map<string, ClaudeSession[]>();

  for (const repository of input.repositories) {
    const repoMatches = matchesWorkspaceSidebarRepository(repository, normalized);
    const repoKey = normalizeRepositoryPathKey(repository.path);
    const repoSessions = sessionsByRepoPath.get(repoKey) ?? [];
    const matchingSessions = repoSessions.filter((session) =>
      matchesWorkspaceSidebarSession(session, repository.path, normalized, input.sessionPreferences),
    );

    if (repoMatches || matchingSessions.length > 0) {
      filteredRepositories.push(repository);
      if (matchingSessions.length > 0) {
        autoExpandRepositoryIds.add(repository.id);
        matchedSessionsByRepoPath.set(repoKey, matchingSessions);
      } else if (repoMatches) {
        matchedSessionsByRepoPath.set(repoKey, repoSessions);
      }
    }
  }

  const filteredAgents = input.agents.filter((agent) =>
    matchesWorkspaceSidebarAgent(agent, normalized),
  );

  return {
    active: true,
    repositories: filteredRepositories,
    autoExpandRepositoryIds,
    matchedSessionsByRepoPath,
    agents: filteredAgents,
  };
}
