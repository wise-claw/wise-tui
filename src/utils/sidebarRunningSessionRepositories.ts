import { isClaudeSessionRunningInHostOrUi } from "../services/claudeSessionState";
import { groupExecutionOwner } from "../stores/groupExecutionSessionsStore";
import type { ClaudeHostProcess, ClaudeSession, Repository } from "../types";
import type { MultiRepoWorkspace } from "../types/multiRepoWorkspace";
import { isClaudeSessionRunningByHostProcesses } from "./claudeHostRunningSessionIds";
import { isCodeReviewPromptHistorySession } from "./codeReviewPromptSession";
import { isConventionalCommitPromptHistorySession } from "./conventionalCommitMessage";
import { listMultiRepoWorkspaceSessions } from "./multiRepoWorkspace";
import {
  isProjectRootSessionDisplayName,
  normalizeRepositoryPathKey,
} from "./repositoryMainSessionBinding";
import { isSessionFeedbackLoopHistorySession } from "./sessionFeedbackLoopDispatch";

export type SidebarHostProcessLike = Pick<ClaudeHostProcess, "sessionId" | "pid" | "projectPath">;

/** 判断会话在侧栏语义下是否处于运行中（UI running/connecting、宿主注册表或本机 PID）。 */
export function isSidebarSessionConsideredRunning(
  session: ClaudeSession,
  claudeProcesses: ReadonlyArray<SidebarHostProcessLike> = [],
  registryRunningClaudeSessionIds?: ReadonlySet<string>,
): boolean {
  return (
    session.status === "running" ||
    session.status === "connecting" ||
    isClaudeSessionRunningInHostOrUi(session, registryRunningClaudeSessionIds) ||
    isClaudeSessionRunningByHostProcesses(session, claudeProcesses)
  );
}

/** 收集包含至少一个正在运行会话（或运行中主会话）的单仓库 ID 集合。 */
export function collectRunningSessionRepositoryIds(params: {
  repositories: ReadonlyArray<Pick<Repository, "id" | "path">>;
  sessions: readonly ClaudeSession[];
  runningMainSessionByRepositoryId?: Readonly<Record<number, boolean>>;
  claudeProcesses?: ReadonlyArray<SidebarHostProcessLike>;
  registryRunningClaudeSessionIds?: ReadonlySet<string>;
}): Set<number> {
  const {
    repositories,
    sessions,
    runningMainSessionByRepositoryId,
    claudeProcesses = [],
    registryRunningClaudeSessionIds,
  } = params;
  const result = new Set<number>();
  const repoIdsByPathKey = new Map<string, number[]>();

  for (const repo of repositories) {
    if (runningMainSessionByRepositoryId?.[repo.id] === true) {
      result.add(repo.id);
    }
    const key = normalizeRepositoryPathKey(repo.path);
    if (!key) continue;
    const existing = repoIdsByPathKey.get(key);
    if (existing) {
      existing.push(repo.id);
    } else {
      repoIdsByPathKey.set(key, [repo.id]);
    }
  }

  for (const session of sessions) {
    if (session.isSide) continue;
    if (session.multiRepoWorkspaceId?.trim()) continue;
    if (groupExecutionOwner(session)) continue;
    if (
      isConventionalCommitPromptHistorySession(session) ||
      isCodeReviewPromptHistorySession(session) ||
      isSessionFeedbackLoopHistorySession(session)
    ) {
      continue;
    }
    if (isProjectRootSessionDisplayName(session.repositoryName ?? "")) continue;
    if (!isSidebarSessionConsideredRunning(session, claudeProcesses, registryRunningClaudeSessionIds)) {
      continue;
    }
    const pathKey = normalizeRepositoryPathKey(session.repositoryPath ?? "");
    if (!pathKey) continue;
    const repoIds = repoIdsByPathKey.get(pathKey);
    if (!repoIds) continue;
    for (const id of repoIds) {
      result.add(id);
    }
  }

  return result;
}

/** 收集包含至少一个正在运行会话的多仓工作区 ID 集合。 */
export function collectRunningMultiRepoWorkspaceIds(params: {
  workspaces: ReadonlyArray<Pick<MultiRepoWorkspace, "id">>;
  sessions: readonly ClaudeSession[];
  claudeProcesses?: ReadonlyArray<SidebarHostProcessLike>;
  registryRunningClaudeSessionIds?: ReadonlySet<string>;
}): Set<string> {
  const {
    workspaces,
    sessions,
    claudeProcesses = [],
    registryRunningClaudeSessionIds,
  } = params;
  const result = new Set<string>();
  for (const workspace of workspaces) {
    const wsSessions = listMultiRepoWorkspaceSessions(sessions, workspace.id);
    if (
      wsSessions.some((session) =>
        isSidebarSessionConsideredRunning(session, claudeProcesses, registryRunningClaudeSessionIds),
      )
    ) {
      result.add(workspace.id);
    }
  }
  return result;
}
