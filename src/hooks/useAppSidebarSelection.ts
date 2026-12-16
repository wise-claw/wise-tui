import { startTransition, useCallback, useEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { message } from "antd";
import type { ClaudeSession, ProjectItem, Repository } from "../types";
import { prefetchRepositoryFiles } from "../services/repositoryWorkspacePrefetch";
import { migratePromptContextSessionKey } from "../components/ClaudeChatInput/prompt-context";
import {
  releaseClaudeHostProcessesForProjectScope,
  releaseClaudeHostProcessesForRepositoryScope,
  type ReleaseWiseTabSessionContext,
} from "../services/releaseClaudeHostProcessesForWorkspaceScope";
import { resolveProjectMainSessionAnchor } from "../utils/projectSessionAnchor";
import { resolveSidebarSelectionTarget } from "../utils/sidebarSelectionTarget";
import {
  findOwnerProjectForRepositoryId,
  isMultiRepoProject,
  shouldSidebarRepositorySelectOnlyUpdateFocus,
  type WorkspaceFocus,
} from "../utils/workspaceMode";
import {
  findSessionByTabOrClaudeId,
  pickProjectMainSessionForSidebarSelect,
  pickSessionForRepositorySidebarSelect,
} from "../utils/claudeSessionSelection";
import {
  pickFirstRepositoryOwnedSidebarHistorySession,
  pickPreferredRepositoryOwnedSidebarSession,
} from "../utils/repositoryWorkspaceTree";
import { shouldKeepRestoredActiveSessionOnStartup } from "../utils/startupRepoSelection";
import {
  isProjectRootSessionDisplayName,
  isSessionBoundAsRepositoryMain,
  findReusableEmptyMainSession,
  projectMainSessionBindingKey,
  repositoryPathsMatch,
  resolveBoundMainSessionId,
  resolveMainOwnerAgentNameForRepositoryPath,
} from "../utils/repositoryMainSessionBinding";
import { loadSessionOwnerHints, WISE_SESSION_OWNER_HINTS_CHANGED_EVENT } from "../utils/sessionOwnerHints";
import { resolveFocusedPaneTargetSlot } from "../utils/multiPaneSlots";
import { getActivePaneIndex, markPaneActive } from "../stores/activePaneIndexStore";
import type { UseViewModeApi } from "./useViewMode";
import { requestPaneCenterView } from "../stores/paneCenterViewControlStore";
import {
  getClaudeSessionsSnapshot,
  publishClaudeSessions,
} from "../stores/claudeSessionsLiveStore";
import type { PaneCount, PaneSlot } from "../constants/mainLayoutWidths";
import { loadExecutionEngineModelDefaults } from "../services/executionEngineModelDefaults";
import { loadExecutionEngineReasoningDefaults } from "../services/executionEngineReasoningDefaults";
import { setCodexRpcReasoningEffort } from "../stores/codexRpcReasoningEffortStore";
import {
  persistNewSessionComposerDefaults,
  resolveNewSessionComposerDefaults,
  type NewSessionComposerPatch,
} from "../utils/newSessionComposerDefaults";
import type { UseClaudeSessionsReturn } from "./useClaudeSessions.types";

function promoteReusableEmptyMainSession(
  sessionId: string,
  sessionsLatestRef: RefObject<ClaudeSession[]>,
  patch?: NewSessionComposerPatch,
): void {
  const id = sessionId.trim();
  if (!id) return;
  const now = Date.now();
  const prev = getClaudeSessionsSnapshot();
  let changed = false;
  const next = prev.map((session) => {
    if (session.id !== id) return session;
    const executionEngine = patch?.executionEngine;
    const model = patch?.model?.trim() || "";
    const codexReasoningEffort = patch?.codexReasoningEffort?.trim() || "";
    const claudeReasoningEffort = patch?.claudeReasoningEffort?.trim() || "";
    const sameCreated = session.createdAt === now;
    const sameEngine = !executionEngine || session.executionEngine === executionEngine;
    const sameModel = !model || (session.model?.trim() || "") === model;
    const sameCodexEffort =
      !codexReasoningEffort || (session.codexReasoningEffort ?? "") === codexReasoningEffort;
    const sameClaudeEffort =
      !claudeReasoningEffort || (session.claudeReasoningEffort ?? "") === claudeReasoningEffort;
    if (sameCreated && sameEngine && sameModel && sameCodexEffort && sameClaudeEffort) return session;
    changed = true;
    if (codexReasoningEffort) {
      setCodexRpcReasoningEffort(id, codexReasoningEffort);
    }
    return {
      ...session,
      createdAt: now,
      ...(executionEngine ? { executionEngine } : {}),
      ...(model ? { model } : {}),
      ...(codexReasoningEffort ? { codexReasoningEffort } : {}),
      ...(claudeReasoningEffort ? { claudeReasoningEffort } : {}),
    };
  });
  if (!changed) return;
  sessionsLatestRef.current = next;
  publishClaudeSessions(next);
}

async function resolveReusableEmptySessionComposerPatch(
  priorActiveId: string | null | undefined,
  sessions: readonly ClaudeSession[],
  repoEngine?: string | null,
  options?: { inheritEngine?: boolean; persist?: boolean },
): Promise<NewSessionComposerPatch> {
  await Promise.all([loadExecutionEngineModelDefaults(), loadExecutionEngineReasoningDefaults()]);
  const prior = priorActiveId
    ? sessions.find((item) => item.id === priorActiveId)
    : undefined;
  const patch = resolveNewSessionComposerDefaults({
    repoEngine,
    prior,
    inheritEngine: options?.inheritEngine,
  });
  if (options?.persist !== false) {
    persistNewSessionComposerDefaults(patch);
  }
  return patch;
}

interface UseAppSidebarSelectionOptions {
  repositories: Repository[];
  projects: ProjectItem[];
  activeProjectId: string | null;
  activeRepositoryId: number | null;
  activeWorkspaceFocus: WorkspaceFocus;
  repositoryListLoading: boolean;
  tabsHydrated: boolean;
  sessionsStructureKey: string;
  repositoryMainSessionBindings: Record<string, string>;
  sessionsLatestRef: RefObject<ClaudeSession[]>;
  repositoryMainBindingsLatestRef: RefObject<Record<string, string>>;
  repositoriesLatestRef: RefObject<Repository[]>;
  activeSessionIdLatestRef: RefObject<string | null>;
  releaseSessionHostProcessRef: RefObject<
    (
      sessionId: string,
      ctx?: ReleaseWiseTabSessionContext,
    ) => Promise<void>
  >;
  bindRepositoryMainSession: (
    repositoryPath: string,
    sessionId: string,
    opts?: { deferHostRelease?: boolean },
  ) => Promise<void>;
  bindRepositoryMainSessionRef: MutableRefObject<
    (
      repositoryPath: string,
      sessionId: string,
      opts?: { deferHostRelease?: boolean },
    ) => Promise<void>
  >;
  jumpToSessionWithRepository: (sessionId: string) => void;
  jumpToSessionWithRepositoryRef: MutableRefObject<(sessionId: string) => void>;
  createSession: UseClaudeSessionsReturn["createSession"];
  switchSession: (sessionId: string) => void;
  cancelSession: (sessionId: string) => void;
  reloadFullDiskTranscript: (sessionId: string) => Promise<void>;
  setActiveRepositoryId: (repositoryId: number | null) => void;
  setActiveProjectId: (projectId: string) => void;
  setActiveRepositoryWithOwner: (repositoryId: number) => void;
  viewMode: UseViewModeApi;
  paneCountRef: RefObject<PaneCount>;
  extraPanes: PaneSlot[];
  handlePaneRepositorySelect: (slotIndex: number, repositoryId: number) => void | Promise<void>;
  suppressProjectSelectToChatRef: RefObject<boolean>;
  onRestoreHistorySessionAsMainComplete?: () => void;
}

export function useAppSidebarSelection({
  repositories,
  projects,
  activeProjectId,
  activeRepositoryId,
  activeWorkspaceFocus,
  repositoryListLoading,
  tabsHydrated,
  sessionsStructureKey,
  repositoryMainSessionBindings,
  sessionsLatestRef,
  repositoryMainBindingsLatestRef,
  repositoriesLatestRef,
  activeSessionIdLatestRef,
  releaseSessionHostProcessRef,
  bindRepositoryMainSession,
  bindRepositoryMainSessionRef,
  jumpToSessionWithRepository,
  jumpToSessionWithRepositoryRef,
  createSession,
  switchSession,
  cancelSession,
  reloadFullDiskTranscript,
  setActiveRepositoryId,
  setActiveProjectId,
  setActiveRepositoryWithOwner,
  viewMode,
  paneCountRef,
  extraPanes,
  handlePaneRepositorySelect,
  suppressProjectSelectToChatRef,
  onRestoreHistorySessionAsMainComplete,
}: UseAppSidebarSelectionOptions) {
  const [initialOwnerHints] = useState(loadSessionOwnerHints);
  const sessionOwnerHintsRef = useRef(initialOwnerHints);
  const tabsHydratedRef = useRef(tabsHydrated);
  tabsHydratedRef.current = tabsHydrated;
  const pendingEnsureAfterHydrationRef = useRef<
    { kind: "repository"; repositoryId: number } | { kind: "project"; projectId: string } | null
  >(null);

  useEffect(() => {
    const onHintsUpdated = () => {
      sessionOwnerHintsRef.current = loadSessionOwnerHints();
    };
    window.addEventListener(WISE_SESSION_OWNER_HINTS_CHANGED_EVENT, onHintsUpdated);
    return () => {
      window.removeEventListener(WISE_SESSION_OWNER_HINTS_CHANGED_EVENT, onHintsUpdated);
    };
  }, []);

  const switchSessionIfNeeded = useCallback(
    (sessionId: string) => {
      const nextId = sessionId.trim();
      if (!nextId) {
        return;
      }
      if (activeSessionIdLatestRef.current?.trim() === nextId) {
        return;
      }
      switchSession(nextId);
    },
    [activeSessionIdLatestRef, switchSession],
  );

  function switchRepositoryDisplaySession(repository: Repository): string | null {
    const sessionsNow = sessionsLatestRef.current;
    const target = resolveSidebarSelectionTarget({ repository });
    // 成员仓不得优先激活嵌套 scope 带入的 Project 根会话，否则会跨仓共享绑定。
    const first = pickFirstRepositoryOwnedSidebarHistorySession(sessionsNow, target.path);
    if (first?.messages.length) {
      switchSessionIfNeeded(first.id);
      return first.id;
    }
    const mainOwnerPick = resolveMainOwnerAgentNameForRepositoryPath(repositories, target.path);
    const boundId = resolveBoundMainSessionId(
      target.path,
      repositoryMainBindingsLatestRef.current,
      sessionsNow,
      mainOwnerPick,
    );
    const bound = boundId ? (sessionsNow.find((item) => item.id === boundId) ?? null) : null;
    if (bound?.messages.length) {
      switchSessionIfNeeded(bound.id);
      return bound.id;
    }
    const latestForRepo = pickSessionForRepositorySidebarSelect(
      sessionsNow,
      target.path,
      sessionOwnerHintsRef.current,
      { mainOwnerAgentName: mainOwnerPick },
    );
    // 优先已有正文的会话，避免切到空磁盘占位后再等 1–2s hydrate。
    const preferred = pickPreferredRepositoryOwnedSidebarSession(
      [first, bound, latestForRepo],
      target.path,
    );
    if (preferred) {
      switchSessionIfNeeded(preferred.id);
      return preferred.id;
    }
    return null;
  }

  function bindRepositoryMainSessionTarget(repository: Repository): string | null {
    const target = resolveSidebarSelectionTarget({ repository });
    const sessionId = switchRepositoryDisplaySession(repository);
    if (sessionId) {
      const session = sessionsLatestRef.current.find((item) => item.id === sessionId);
      // 仅当会话真正属于该成员仓时写入绑定，避免 Project 根会话污染多个成员路径。
      if (
        session &&
        !isProjectRootSessionDisplayName(session.repositoryName ?? "") &&
        repositoryPathsMatch(session.repositoryPath, target.path)
      ) {
        void bindRepositoryMainSession(target.path, sessionId);
      }
    }
    return sessionId;
  }

  // 同一路径重复点击共享一次创建；A → B → A 也必须能区分两次 A。
  const ensureSessionInFlightRef = useRef<{ key: string } | null>(null);
  const cancelPendingSelection = useCallback(() => {
    ensureSessionInFlightRef.current = null;
    pendingEnsureAfterHydrationRef.current = null;
  }, []);
  useEffect(() => cancelPendingSelection, [cancelPendingSelection]);

  async function createAndBindRepositoryMainSession(
    repository: Repository,
    priorActiveId: string | null | undefined,
    opts?: { carryDraft?: boolean; reuseComposer?: boolean },
  ): Promise<string | null> {
    const target = resolveSidebarSelectionTarget({ repository });
    const ownerName = resolveMainOwnerAgentNameForRepositoryPath(repositories, target.path);
    const flight = ensureSessionInFlightRef.current;
    const isCurrent = () => ensureSessionInFlightRef.current === flight;
    const composerOpts = opts?.reuseComposer
      ? { inheritEngine: true, persist: true }
      : { inheritEngine: false, persist: false };
    const reusable = findReusableEmptyMainSession(
      sessionsLatestRef.current,
      target.path,
      ownerName,
    );
    if (reusable) {
      const carryDraftFromId = opts?.carryDraft ? priorActiveId ?? undefined : undefined;
      if (carryDraftFromId && carryDraftFromId !== reusable.id) {
        await migratePromptContextSessionKey(carryDraftFromId, reusable.id);
      }
      const patch = await resolveReusableEmptySessionComposerPatch(
        priorActiveId,
        sessionsLatestRef.current,
        repository.executionEngine,
        composerOpts,
      );
      // 复用旧空白标签时仍应顶到侧栏（与真正 createSession 的 Date.now() 一致）。
      if (!isCurrent()) return null;
      promoteReusableEmptyMainSession(reusable.id, sessionsLatestRef, patch);
      switchSessionIfNeeded(reusable.id);
      // 与真正新建一致：延后清理僵尸宿主，勿在换绑时打断仍在执行的上一主会话。
      void bindRepositoryMainSession(target.path, reusable.id, { deferHostRelease: true });
      scheduleReleaseScopedClaudeHostsBeforeNewMain({
        kind: "repository",
        repositoryPath: target.path,
        newSessionId: reusable.id,
        priorActiveId,
      });
      return reusable.id;
    }
    const carryDraftFromId = opts?.carryDraft ? priorActiveId ?? undefined : undefined;
    const patch = await resolveReusableEmptySessionComposerPatch(
      priorActiveId,
      sessionsLatestRef.current,
      repository.executionEngine,
      composerOpts,
    );
    if (!isCurrent()) return null;
    const id = await createSession(target.path, target.displayName, {
      immediateActivate: true,
      shouldActivate: isCurrent,
      initialExecutionEngine: patch.executionEngine,
      ...(patch.model.trim() ? { initialModel: patch.model } : {}),
      onBeforeActivate: carryDraftFromId
        ? (newId) => migratePromptContextSessionKey(carryDraftFromId, newId)
        : undefined,
    });
    if (!isCurrent()) return null;
    void bindRepositoryMainSession(target.path, id, { deferHostRelease: true });
    scheduleReleaseScopedClaudeHostsBeforeNewMain({
      kind: "repository",
      repositoryPath: target.path,
      newSessionId: id,
      priorActiveId,
    });
    return id;
  }

  async function createAndBindProjectMainSession(
    project: ProjectItem,
    priorActiveId: string | null | undefined,
    opts?: { carryDraft?: boolean; reuseComposer?: boolean },
  ): Promise<string | null> {
    const anchor = resolveProjectMainSessionAnchor(project, repositories);
    if (!anchor.path) {
      message.warning("该 Workspace 缺少根目录，请先配置 rootPath");
      return null;
    }
    const flight = ensureSessionInFlightRef.current;
    const isCurrent = () => ensureSessionInFlightRef.current === flight;
    const composerOpts = opts?.reuseComposer
      ? { inheritEngine: true, persist: true }
      : { inheritEngine: false, persist: false };
    const reusable = findReusableEmptyMainSession(sessionsLatestRef.current, anchor.path, null);
    if (reusable) {
      const carryDraftFromId = opts?.carryDraft ? priorActiveId ?? undefined : undefined;
      if (carryDraftFromId && carryDraftFromId !== reusable.id) {
        await migratePromptContextSessionKey(carryDraftFromId, reusable.id);
      }
      const patch = await resolveReusableEmptySessionComposerPatch(
        priorActiveId,
        sessionsLatestRef.current,
        null,
        composerOpts,
      );
      if (!isCurrent()) return null;
      promoteReusableEmptyMainSession(reusable.id, sessionsLatestRef, patch);
      switchSessionIfNeeded(reusable.id);
      void bindRepositoryMainSession(projectMainSessionBindingKey(project.id), reusable.id, {
        deferHostRelease: true,
      });
      scheduleReleaseScopedClaudeHostsBeforeNewMain({
        kind: "project",
        project,
        newSessionId: reusable.id,
        priorActiveId,
      });
      return reusable.id;
    }
    const carryDraftFromId = opts?.carryDraft ? priorActiveId ?? undefined : undefined;
    const patch = await resolveReusableEmptySessionComposerPatch(
      priorActiveId,
      sessionsLatestRef.current,
      null,
      composerOpts,
    );
    if (!isCurrent()) return null;
    const id = await createSession(anchor.path, anchor.displayName, {
      immediateActivate: true,
      shouldActivate: isCurrent,
      initialExecutionEngine: patch.executionEngine,
      ...(patch.model.trim() ? { initialModel: patch.model } : {}),
      onBeforeActivate: carryDraftFromId
        ? (newId) => migratePromptContextSessionKey(carryDraftFromId, newId)
        : undefined,
    });
    if (!isCurrent()) return null;
    void bindRepositoryMainSession(projectMainSessionBindingKey(project.id), id, {
      deferHostRelease: true,
    });
    scheduleReleaseScopedClaudeHostsBeforeNewMain({
      kind: "project",
      project,
      newSessionId: id,
      priorActiveId,
    });
    return id;
  }

  const bindProjectMainSessionTarget = useCallback(
    (project: ProjectItem): string | null => {
      const sessionsNow = sessionsLatestRef.current;
      const anchor = resolveProjectMainSessionAnchor(project, repositories);
      if (!anchor.path) {
        message.warning("该 Workspace 缺少根目录，请先配置 rootPath");
        return null;
      }
      const projectBindingKey = projectMainSessionBindingKey(project.id);
      const boundId = resolveBoundMainSessionId(
        projectBindingKey,
        repositoryMainBindingsLatestRef.current,
        sessionsNow,
        null,
      );
      if (boundId) {
        switchSessionIfNeeded(boundId);
        return boundId;
      }
      const latestForProject = pickProjectMainSessionForSidebarSelect(
        sessionsNow,
        anchor.path,
        sessionOwnerHintsRef.current,
      );
      if (latestForProject) {
        switchSessionIfNeeded(latestForProject.id);
        void bindRepositoryMainSession(projectBindingKey, latestForProject.id);
        return latestForProject.id;
      }
      return null;
    },
    [
      bindRepositoryMainSession,
      repositories,
      repositoryMainSessionBindings,
      sessionsLatestRef,
      sessionsStructureKey,
      switchSessionIfNeeded,
    ],
  );

  async function ensureRepositoryMainSession(repository: Repository): Promise<string | null> {
    const target = resolveSidebarSelectionTarget({ repository });
    const flightKey = `repo:${target.path}`;
    if (ensureSessionInFlightRef.current?.key === flightKey) {
      return null;
    }
    ensureSessionInFlightRef.current = null;
    const existing = bindRepositoryMainSessionTarget(repository);
    if (existing) {
      return existing;
    }
    // 刷新窗口后 tabs.json 尚未完成水合时，sessions 仍为空；禁止在此空窗内新建空白「新会话」，
    // 等待水合完成后再复用已有会话或按需创建。
    if (!tabsHydratedRef.current) {
      return null;
    }
    const flight = { key: flightKey };
    ensureSessionInFlightRef.current = flight;
    try {
      return await createAndBindRepositoryMainSession(
        repository,
        activeSessionIdLatestRef.current,
      );
    } finally {
      if (ensureSessionInFlightRef.current === flight) {
        ensureSessionInFlightRef.current = null;
      }
    }
  }

  async function ensureProjectMainSession(project: ProjectItem): Promise<string | null> {
    const anchor = resolveProjectMainSessionAnchor(project, repositories);
    const flightKey = `project:${project.id}:${anchor.path ?? ""}`;
    if (!anchor.path) {
      message.warning("该 Workspace 缺少根目录，请先配置 rootPath");
      return null;
    }
    if (ensureSessionInFlightRef.current?.key === flightKey) {
      return null;
    }
    ensureSessionInFlightRef.current = null;
    const existing = bindProjectMainSessionTarget(project);
    if (existing) {
      return existing;
    }
    if (!tabsHydratedRef.current) {
      return null;
    }
    const flight = { key: flightKey };
    ensureSessionInFlightRef.current = flight;
    try {
      return await createAndBindProjectMainSession(project, activeSessionIdLatestRef.current);
    } finally {
      if (ensureSessionInFlightRef.current === flight) {
        ensureSessionInFlightRef.current = null;
      }
    }
  }

  async function openRepositoryMainSession(
    repository: Repository,
    options?: { enterChat?: boolean },
  ): Promise<string | null> {
    setActiveRepositoryWithOwner(repository.id);
    if (options?.enterChat ?? true) {
      startTransition(() => {
        viewMode.enter({ kind: "chat" });
      });
    }
    if (shouldSidebarRepositorySelectOnlyUpdateFocus(repository, projects)) {
      cancelPendingSelection();
      return switchRepositoryDisplaySession(repository);
    }
    return ensureRepositoryMainSession(repository);
  }

  async function releasePriorActiveSessionHostBeforeNewMain(
    priorActiveId: string | null | undefined,
    newSessionId: string,
    alreadyReleasedTabIds?: ReadonlySet<string>,
  ): Promise<void> {
    const priorId = priorActiveId?.trim();
    const nextId = newSessionId.trim();
    if (!priorId || priorId === nextId) {
      return;
    }
    if (alreadyReleasedTabIds?.has(priorId)) {
      return;
    }
    const prior = sessionsLatestRef.current.find((s) => s.id === priorId);
    if (!prior) {
      return;
    }
    // 正在执行的前一会话（含 Codex RPC）应继续后台跑，新建主会话不得打断。
    if (prior.status === "running" || prior.status === "connecting") {
      return;
    }
    await releaseSessionHostProcessRef.current(prior.id);
  }

  async function releaseScopedClaudeHostsBeforeNewMain(
    params:
      | {
          kind: "repository";
          repositoryPath: string;
          newSessionId: string;
          priorActiveId?: string | null;
        }
      | {
          kind: "project";
          project: ProjectItem;
          newSessionId: string;
          priorActiveId?: string | null;
        },
  ): Promise<void> {
    const releaseOpts = {
      sessions: sessionsLatestRef.current,
      excludeSessionId: params.newSessionId,
      releaseWiseTabSession: (sessionId: string, ctx?: ReleaseWiseTabSessionContext) =>
        releaseSessionHostProcessRef.current(sessionId, ctx),
      onCancelTabSession: (sessionId: string) => cancelSession(sessionId),
    };
    const releasedTabIds =
      params.kind === "repository"
        ? await releaseClaudeHostProcessesForRepositoryScope({
            repositoryPath: params.repositoryPath,
            ...releaseOpts,
          })
        : await releaseClaudeHostProcessesForProjectScope({
            project: params.project,
            repositories: repositoriesLatestRef.current,
            ...releaseOpts,
          });
    await releasePriorActiveSessionHostBeforeNewMain(
      params.priorActiveId,
      params.newSessionId,
      releasedTabIds,
    );
  }

  function scheduleReleaseScopedClaudeHostsBeforeNewMain(
    params: Parameters<typeof releaseScopedClaudeHostsBeforeNewMain>[0],
  ): void {
    const run = () => {
      void releaseScopedClaudeHostsBeforeNewMain(params);
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        requestAnimationFrame(run);
      });
      return;
    }
    window.setTimeout(run, 0);
  }

  async function handleManualNewRepositorySession(repository: Repository): Promise<void> {
    const target = resolveSidebarSelectionTarget({ repository });
    const flightKey = `manual-new-repo:${target.path}`;
    if (ensureSessionInFlightRef.current?.key === flightKey) {
      return;
    }
    const flight = { key: flightKey };
    ensureSessionInFlightRef.current = flight;
    try {
      startTransition(() => {
        viewMode.enter({ kind: "chat" });
      });
      const id = await createAndBindRepositoryMainSession(
        repository,
        activeSessionIdLatestRef.current,
        { carryDraft: true, reuseComposer: true },
      );
      if (id && ensureSessionInFlightRef.current === flight) jumpToSessionWithRepository(id);
    } finally {
      if (ensureSessionInFlightRef.current === flight) {
        ensureSessionInFlightRef.current = null;
      }
    }
  }

  async function handleManualNewProjectSession(project: ProjectItem): Promise<void> {
    const byId = new Map(repositories.map((repo) => [repo.id, repo]));
    const repos = project.repositoryIds
      .map((id) => byId.get(id))
      .filter((repo): repo is Repository => Boolean(repo));
    const anchor = resolveProjectMainSessionAnchor(project, repositories);
    if (!anchor.path) {
      message.warning("该 Workspace 缺少根目录，请先配置 rootPath");
      return;
    }
    const flightKey = `manual-new-project:${project.id}:${anchor.path}`;
    if (ensureSessionInFlightRef.current?.key === flightKey) {
      return;
    }
    const flight = { key: flightKey };
    ensureSessionInFlightRef.current = flight;
    try {
      const isStandaloneTrellisProject = project.id.startsWith("repo:");
      startTransition(() => {
        viewMode.enter({ kind: "chat" });
        if (repos[0]) {
          if (isStandaloneTrellisProject) {
            setActiveRepositoryWithOwner(repos[0].id);
          } else {
            setActiveProjectId(project.id);
            setActiveRepositoryId(repos[0].id);
          }
        } else if (!isStandaloneTrellisProject) {
          setActiveProjectId(project.id);
        }
      });
      const id = await createAndBindProjectMainSession(project, activeSessionIdLatestRef.current, {
        carryDraft: true,
        reuseComposer: true,
      });
      if (id && ensureSessionInFlightRef.current === flight) {
        jumpToSessionWithRepository(id);
      }
    } finally {
      if (ensureSessionInFlightRef.current === flight) {
        ensureSessionInFlightRef.current = null;
      }
    }
  }

  const handleSidebarRepositorySelect = useCallback(
    (repositoryId: number | null) => {
      if (repositoryId == null) {
        cancelPendingSelection();
        setActiveRepositoryId(null);
        return;
      }
      const repository = repositories.find((item) => item.id === repositoryId);
      if (!repository) {
        return;
      }
      void openRepositoryMainSession(repository, { enterChat: false });
    },
    [cancelPendingSelection, projects, repositories, setActiveRepositoryId, setActiveRepositoryWithOwner],
  );

  const startupFirstProjectRepoSessionAppliedRef = useRef(false);

  const handlePickedActiveRepositoryForCurrentPane = useCallback(
    (repositoryId: number) => {
      const target = resolveFocusedPaneTargetSlot(
        paneCountRef.current ?? 1,
        getActivePaneIndex(),
        extraPanes,
      );
      if (target.kind === "extra") {
        void handlePaneRepositorySelect(target.slotIndex, repositoryId);
        return;
      }
      setActiveRepositoryId(repositoryId);
    },
    [extraPanes, handlePaneRepositorySelect, paneCountRef, setActiveRepositoryId],
  );

  const handleSidebarRepositorySelectLeavingMcpHub = useCallback(
    (repositoryId: number | null) => {
      if (repositoryId == null) {
        startTransition(() => {
          if (viewMode.isCockpit || viewMode.isAuthor || viewMode.isInspect) {
            viewMode.back();
          }
        });
        handleSidebarRepositorySelect(repositoryId);
        return;
      }
      const repository = repositories.find((item) => item.id === repositoryId);
      if (!repository) {
        return;
      }
      // 左侧工作区只驱动第一屏，各分屏自己的仓库选择器仍按当前屏处理。
      markPaneActive(0);
      requestPaneCenterView(0, "messages");
      const leavingOverlay = viewMode.isCockpit || viewMode.isAuthor || viewMode.isInspect;
      prefetchRepositoryFiles(repository.path);
      if (leavingOverlay || !viewMode.isChat || activeRepositoryId !== repositoryId || activeWorkspaceFocus === "project") {
        setActiveRepositoryWithOwner(repository.id);
        if (leavingOverlay) {
          viewMode.back();
        } else if (!viewMode.isChat) {
          viewMode.enter({ kind: "chat" });
        }
      }
      if (shouldSidebarRepositorySelectOnlyUpdateFocus(repository, projects)) {
        cancelPendingSelection();
        switchRepositoryDisplaySession(repository);
        return;
      }
      if (!tabsHydratedRef.current) {
        pendingEnsureAfterHydrationRef.current = { kind: "repository", repositoryId: repository.id };
      }
      // 已有会话与仓库选中在同一次点击中更新，避免 transition 继续展示上一仓库。
      void ensureRepositoryMainSession(repository);
    },
    [
      activeRepositoryId,
      activeWorkspaceFocus,
      cancelPendingSelection,
      handleSidebarRepositorySelect,
      projects,
      repositories,
      setActiveRepositoryWithOwner,
      viewMode,
    ],
  );

  useEffect(() => {
    if (repositoryListLoading || !tabsHydrated) return;

    // 若用户在 tabs 水合完成前已显式点选了侧栏仓库/工作区，水合后立即按真实会话列表补齐绑定，
    // 既响应点击又不提前新建空白「新会话」。
    const pending = pendingEnsureAfterHydrationRef.current;
    if (pending) {
      pendingEnsureAfterHydrationRef.current = null;
      startupFirstProjectRepoSessionAppliedRef.current = true;
      if (pending.kind === "repository") {
        const pendingRepo = repositories.find((r) => r.id === pending.repositoryId) ?? null;
        if (pendingRepo) {
          void ensureRepositoryMainSession(pendingRepo);
        }
      } else {
        const pendingProject = projects.find((p) => p.id === pending.projectId) ?? null;
        if (pendingProject) {
          void ensureProjectMainSession(pendingProject);
        }
      }
      return;
    }

    if (startupFirstProjectRepoSessionAppliedRef.current) return;

    // tabs.json 已恢复有效活跃会话时保留；ensure* 会按侧栏「第一项」重选，覆盖关闭前选中。
    const keepRestoredActive = shouldKeepRestoredActiveSessionOnStartup(
      activeSessionIdLatestRef.current,
      sessionsLatestRef.current,
    );

    if (activeWorkspaceFocus === "project" && activeProjectId) {
      const startupProject = projects.find((p) => p.id === activeProjectId) ?? null;
      if (!startupProject) return;
      startupFirstProjectRepoSessionAppliedRef.current = true;
      if (!keepRestoredActive) {
        void ensureProjectMainSession(startupProject);
      }
      if (!viewMode.isChat) {
        viewMode.enter({ kind: "chat" });
      }
      return;
    }

    if (activeRepositoryId == null) return;
    if (!repositories.some((r) => r.id === activeRepositoryId)) return;
    startupFirstProjectRepoSessionAppliedRef.current = true;
    const startupRepo = repositories.find((r) => r.id === activeRepositoryId) ?? null;
    const ownerProject = startupRepo
      ? findOwnerProjectForRepositoryId(startupRepo.id, projects)
      : null;
    if (startupRepo && isMultiRepoProject(ownerProject, projects) && ownerProject) {
      setActiveRepositoryWithOwner(startupRepo.id);
      if (!keepRestoredActive) {
        void ensureProjectMainSession(ownerProject);
      }
    } else if (startupRepo && !keepRestoredActive) {
      void ensureRepositoryMainSession(startupRepo);
    }
    if (!ownerProject) {
      viewMode.enter({ kind: "chat" });
    }
  }, [
    activeProjectId,
    activeRepositoryId,
    activeWorkspaceFocus,
    projects,
    repositories,
    repositoryListLoading,
    setActiveRepositoryWithOwner,
    tabsHydrated,
    viewMode,
  ]);

  const handleProjectSelectLeavingMcpHub = useCallback(
    (projectId: string) => {
      if (suppressProjectSelectToChatRef.current) {
        return;
      }
      const project = projects.find((p) => p.id === projectId) ?? null;
      if (!project) {
        setActiveProjectId(projectId);
        return;
      }
      markPaneActive(0);
      requestPaneCenterView(0, "messages");
      const leavingOverlay = viewMode.isAuthor || viewMode.isInspect || viewMode.isCockpit;
      const anchor = resolveProjectMainSessionAnchor(project, repositories);
      if (anchor.path) {
        prefetchRepositoryFiles(anchor.path);
      }
      if (
        !leavingOverlay &&
        viewMode.isChat &&
        activeProjectId === projectId &&
        activeWorkspaceFocus === "project"
      ) {
        return;
      }
      setActiveProjectId(projectId);
      if (leavingOverlay) {
        startTransition(() => viewMode.back());
      } else if (!viewMode.isChat) {
        startTransition(() => {
          viewMode.enter({ kind: "chat" });
        });
      }
      if (!tabsHydratedRef.current) {
        pendingEnsureAfterHydrationRef.current = { kind: "project", projectId: project.id };
      }
      void ensureProjectMainSession(project);
    },
    [
      activeProjectId,
      activeWorkspaceFocus,
      projects,
      repositories,
      setActiveProjectId,
      suppressProjectSelectToChatRef,
      viewMode,
    ],
  );

  const jumpToSessionLeavingMcpHub = useCallback(
    (sessionId: string) => {
      cancelPendingSelection();
      if (!viewMode.isChat) viewMode.enter({ kind: "chat" });
      markPaneActive(0);
      requestPaneCenterView(0, "messages");
      jumpToSessionWithRepository(sessionId);
    },
    [cancelPendingSelection, jumpToSessionWithRepository, viewMode],
  );

  async function openProjectMainSession(project: ProjectItem): Promise<string | null> {
    const byId = new Map(repositories.map((repo) => [repo.id, repo]));
    const repos = project.repositoryIds
      .map((id) => byId.get(id))
      .filter((repo): repo is Repository => Boolean(repo));
    const anchor = resolveProjectMainSessionAnchor(project, repositories);
    if (!anchor.path) {
      message.warning("该 Workspace 缺少根目录，请先配置 rootPath");
      return null;
    }
    const isStandaloneTrellisProject = project.id.startsWith("repo:");
    if (repos[0]) {
      if (isStandaloneTrellisProject) {
        setActiveRepositoryWithOwner(repos[0].id);
      } else {
        setActiveProjectId(project.id);
        setActiveRepositoryId(repos[0].id);
      }
    } else if (!isStandaloneTrellisProject) {
      setActiveProjectId(project.id);
    }
    startTransition(() => {
      viewMode.enter({ kind: "chat" });
    });

    return ensureProjectMainSession(project);
  }

  const canRestoreHistorySessionForDrawer = useCallback(
    (sessionId: string) => {
      const session = sessionsLatestRef.current.find((item) => item.id === sessionId);
      if (!session) return false;
      return !isSessionBoundAsRepositoryMain(
        session,
        repositoryMainBindingsLatestRef.current,
        sessionsLatestRef.current,
        repositories,
      );
    },
    [repositories, repositoryMainBindingsLatestRef, sessionsLatestRef],
  );

  const handleRestoreHistorySessionAsMain = useCallback(
    async (sessionId: string) => {
      const sid = sessionId.trim();
      if (!sid) return;
      const target = findSessionByTabOrClaudeId(sessionsLatestRef.current, sid);
      if (!target) {
        message.warning("未找到该会话");
        return;
      }
      if (!target.repositoryPath?.trim()) {
        message.warning("无法恢复：会话缺少仓库路径");
        return;
      }
      cancelPendingSelection();
      viewMode.enter({ kind: "chat" });
      const binding = bindRepositoryMainSessionRef.current(target.repositoryPath, target.id);
      jumpToSessionWithRepositoryRef.current(target.id);
      onRestoreHistorySessionAsMainComplete?.();
      // 抽屉立即关闭，完整历史在后台对齐，保留调用方可等待的完成语义。
      await Promise.all([binding, reloadFullDiskTranscript(target.id).catch(() => {})]);
    },
    [
      bindRepositoryMainSessionRef,
      cancelPendingSelection,
      jumpToSessionWithRepositoryRef,
      onRestoreHistorySessionAsMainComplete,
      reloadFullDiskTranscript,
      viewMode,
    ],
  );

  return {
    ensureRepositoryMainSession,
    ensureProjectMainSession,
    openRepositoryMainSession,
    openProjectMainSession,
    handleManualNewRepositorySession,
    handleManualNewProjectSession,
    handleSidebarRepositorySelect,
    handleSidebarRepositorySelectLeavingMcpHub,
    handleProjectSelectLeavingMcpHub,
    handlePickedActiveRepositoryForCurrentPane,
    jumpToSessionLeavingMcpHub,
    canRestoreHistorySessionForDrawer,
    handleRestoreHistorySessionAsMain,
    switchRepositoryDisplaySession,
  };
}

export type AppSidebarSelectionApi = ReturnType<typeof useAppSidebarSelection>;
