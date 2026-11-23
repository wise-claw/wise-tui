import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import { App as AntdApp } from "antd";
import type { ClaudeSession, Repository } from "../types";
import type { MultiRepoWorkspace } from "../types/multiRepoWorkspace";
import {
  getMultiRepoWorkspaceById,
  hydrateMultiRepoWorkspaces,
  onMultiRepoWorkspaceScopeChanged,
  openEditMultiRepoWorkspaceModal,
  pruneDeletedRepositoriesFromMultiRepoWorkspaces,
  setActiveMultiRepoWorkspaceId,
} from "../stores/multiRepoWorkspaceStore";
import { markPaneActive } from "../stores/activePaneIndexStore";
import { requestPaneCenterView } from "../stores/paneCenterViewControlStore";
import { pickFolder } from "../services/repository";
import { normalizeRepositoryPathKey } from "../utils/repositoryMainSessionBinding";
import {
  buildMultiRepoSyncSystemPromptBlock,
  buildMultiRepoWorkspaceSessionDisplayName,
  listMultiRepoWorkspaceSessions,
  resolveMultiRepoSessionEffectiveCwd,
  resolveMultiRepoWorkspaceAddDirs,
  resolveMultiRepoWorkspaceMembers,
  resolveMultiRepoWorkspacePrimaryRepository,
} from "../utils/multiRepoWorkspace";

export interface MultiRepoExecutionScope {
  cwd: string;
  addDirs: string[];
  systemContext: string;
}

export interface UseMultiRepoWorkspaceControllerParams {
  repositories: Repository[];
  repositoriesLoading: boolean;
  repositoriesLatestRef: MutableRefObject<Repository[]>;
  sessionsLatestRef: MutableRefObject<ClaudeSession[]>;
  createSession: (
    repositoryPath: string,
    repositoryName: string,
    opts?: {
      immediateActivate?: boolean;
      multiRepoWorkspaceId?: string;
    },
  ) => Promise<string>;
  switchSession: (sessionId: string) => void;
  releaseSessionHostProcess: (sessionId: string) => Promise<void>;
  enterChatView: () => void;
  registerFolderAsRepository: (folderPath: string) => Promise<Repository | null>;
}

export function useMultiRepoWorkspaceController({
  repositories,
  repositoriesLoading,
  repositoriesLatestRef,
  sessionsLatestRef,
  createSession,
  switchSession,
  releaseSessionHostProcess,
  enterChatView,
  registerFolderAsRepository,
}: UseMultiRepoWorkspaceControllerParams) {
  const { message } = AntdApp.useApp();
  const releaseSessionHostProcessRef = useRef(releaseSessionHostProcess);
  releaseSessionHostProcessRef.current = releaseSessionHostProcess;

  // 启动时从 SQLite app_settings 水合多仓工作区配置。
  useEffect(() => {
    void hydrateMultiRepoWorkspaces();
  }, []);

  // 当全局仓库列表变化（如用户删除了某个仓库）时，自动清理多仓工作区中的失效仓库 ID。
  useEffect(() => {
    if (repositoriesLoading) return;
    const validIds = new Set(repositories.map((repo) => repo.id));
    pruneDeletedRepositoriesFromMultiRepoWorkspaces(validIds);
  }, [repositories, repositoriesLoading]);

  // 当多仓成员仓库发生变化时，回收该工作区下空闲会话的长驻宿主进程，
  // 确保下一回合立即使用最新的 --add-dir 和范围约束提示词（并通过 --resume 保留历史上下文）。
  useEffect(() => {
    return onMultiRepoWorkspaceScopeChanged((event) => {
      const affected = sessionsLatestRef.current.filter(
        (session) =>
          session.multiRepoWorkspaceId?.trim() === event.workspaceId &&
          session.status !== "running" &&
          session.status !== "connecting",
      );
      for (const session of affected) {
        void releaseSessionHostProcessRef.current(session.id).catch(() => undefined);
      }
    });
  }, [sessionsLatestRef]);

  const resolveMultiRepoScope = useCallback(
    (session: ClaudeSession): MultiRepoExecutionScope | null => {
      const workspaceId = session.multiRepoWorkspaceId?.trim();
      if (!workspaceId) return null;
      const workspace = getMultiRepoWorkspaceById(workspaceId);
      if (!workspace) return null;
      const currentRepos = repositoriesLatestRef.current;
      const members = resolveMultiRepoWorkspaceMembers(workspace, currentRepos);
      if (members.length === 0) return null;
      const cwd = resolveMultiRepoSessionEffectiveCwd(
        workspace,
        currentRepos,
        session.repositoryPath,
      );
      const addDirs = resolveMultiRepoWorkspaceAddDirs(workspace, currentRepos, cwd);
      const systemContext = buildMultiRepoSyncSystemPromptBlock(workspace, members, cwd);
      return { cwd, addDirs, systemContext };
    },
    [repositoriesLatestRef],
  );

  const openMultiRepoWorkspaceSession = useCallback(
    async (workspace: MultiRepoWorkspace, forceNew: boolean) => {
      setActiveMultiRepoWorkspaceId(workspace.id);
      markPaneActive(0);
      requestPaneCenterView(0, "messages");
      enterChatView();

      const liveWorkspace = getMultiRepoWorkspaceById(workspace.id) ?? workspace;
      const currentRepos = repositoriesLatestRef.current;
      const primaryRepo = resolveMultiRepoWorkspacePrimaryRepository(liveWorkspace, currentRepos);

      if (!forceNew) {
        const existingSessions = listMultiRepoWorkspaceSessions(
          sessionsLatestRef.current,
          liveWorkspace.id,
        );
        if (existingSessions[0]) {
          switchSession(existingSessions[0].id);
          return;
        }
      }

      if (!primaryRepo) {
        message.warning("该多仓工作区尚未添加仓库，请先选择成员仓库");
        openEditMultiRepoWorkspaceModal(liveWorkspace.id);
        return;
      }

      await createSession(
        primaryRepo.path,
        buildMultiRepoWorkspaceSessionDisplayName(liveWorkspace),
        {
          immediateActivate: true,
          multiRepoWorkspaceId: liveWorkspace.id,
        },
      );
    },
    [createSession, enterChatView, message, repositoriesLatestRef, sessionsLatestRef, switchSession],
  );

  const handleSelectMultiRepoWorkspace = useCallback(
    (workspace: MultiRepoWorkspace) => {
      void openMultiRepoWorkspaceSession(workspace, false);
    },
    [openMultiRepoWorkspaceSession],
  );

  const handleNewSessionForMultiRepoWorkspace = useCallback(
    (workspace: MultiRepoWorkspace) => {
      void openMultiRepoWorkspaceSession(workspace, true);
    },
    [openMultiRepoWorkspaceSession],
  );

  const handleMultiRepoWorkspaceSaved = useCallback(
    (workspace: MultiRepoWorkspace, mode: "create" | "edit") => {
      if (mode === "create") {
        void openMultiRepoWorkspaceSession(workspace, false);
      }
    },
    [openMultiRepoWorkspaceSession],
  );

  const handlePickAndRegisterFolderForModal = useCallback(async (): Promise<Repository | null> => {
    const picked = await pickFolder();
    if (!picked) return null;
    const registered = await registerFolderAsRepository(picked);
    if (registered) return registered;
    const key = normalizeRepositoryPathKey(picked);
    return (
      repositoriesLatestRef.current.find(
        (repo) => normalizeRepositoryPathKey(repo.path) === key,
      ) ?? null
    );
  }, [registerFolderAsRepository, repositoriesLatestRef]);

  return {
    resolveMultiRepoScope,
    handleSelectMultiRepoWorkspace,
    handleNewSessionForMultiRepoWorkspace,
    handleMultiRepoWorkspaceSaved,
    handlePickAndRegisterFolderForModal,
  };
}
