import type { ClaudeSession, EmployeeItem, ProjectItem, Repository } from "../types";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { PaneRuntimeOverride } from "../types/paneRuntimeOverride";
import type { WorkspaceFocus } from "./workspaceMode";
import { resolveChatContextRepository } from "./workspaceSelectionState";
import { resolveEngineForSessionSpawn, type SessionPaneSpawnContext } from "./sessionExecutionEngine";

interface Input {
  sessions: readonly ClaudeSession[];
  activeSessionId: string | null;
  repositories: readonly Repository[];
  employees: readonly EmployeeItem[];
  activeRepository: Repository | null;
  activeProject: ProjectItem | null;
  activeWorkspaceFocus: WorkspaceFocus;
  paneCount: number;
  focusedPaneIndex: number | null;
  primaryPaneRuntime: PaneRuntimeOverride | null;
  extraPanes: NonNullable<SessionPaneSpawnContext["extraPanes"]>;
  defaultEngine: SessionExecutionEngine;
}

/** 配置入口与 Composer / spawn 共用引擎解析，并跟随最近聚焦的窗格。 */
export function resolveExecutionToolsContext(input: Input): {
  engine: SessionExecutionEngine;
  repositoryPath: string;
} {
  const primarySession = input.sessions.find((item) => item.id === input.activeSessionId);
  const repository = primarySession
    ? resolveChatContextRepository({
        activeRepository: input.activeRepository,
        activeProject: input.activeProject,
        activeWorkspaceFocus: input.activeWorkspaceFocus,
        repositories: input.repositories,
        sessionRepositoryPath: primarySession.repositoryPath,
        sessionRepositoryName: primarySession.repositoryName,
      })
    : input.activeRepository;
  const extraPanes = input.paneCount > 1 ? input.extraPanes : [];
  const slot = input.focusedPaneIndex != null && input.focusedPaneIndex > 0
    ? extraPanes[input.focusedPaneIndex - 1]
    : undefined;
  const session = slot
    ? input.sessions.find((item) => item.id === slot.sessionId)
    : primarySession;
  const selectedRepository = slot?.repositoryId != null
    ? input.repositories.find((item) => item.id === slot.repositoryId) ?? repository
    : repository;
  const override = slot ?? (input.paneCount > 1 ? input.primaryPaneRuntime : null);
  return {
    engine: session
      ? resolveEngineForSessionSpawn(session, input.repositories, input.employees, {
          activeSessionId: input.activeSessionId,
          chatContextRepository: repository,
          primaryPaneRuntime: input.paneCount > 1 ? input.primaryPaneRuntime : null,
          extraPanes,
        })
      : override?.executionEngine ?? selectedRepository?.executionEngine ?? input.defaultEngine,
    repositoryPath: session?.repositoryPath?.trim()
      || selectedRepository?.path?.trim()
      || input.activeProject?.rootPath?.trim()
      || "",
  };
}
