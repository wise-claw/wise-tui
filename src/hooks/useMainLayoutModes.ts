import { queueSelectionForComposer } from "../services/messageSelectionActions";
import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { safeUnlisten } from "../utils/safeTauriUnlisten";
import { message } from "antd";
import type { ClaudeSession, ProjectItem, Repository } from "../types";
import type { PaneRuntimeOverride } from "../types/paneRuntimeOverride";
import {
  readMainWindowInnerSize,
  expandMainWindowOnPaneSwitch,
  restoreMainWindowInnerSnapshot,
  setMainWindowLogicalInnerSize,
  shrinkMainWindowToRemoveHorizontalSlack,
  waitLayoutFrames,
} from "../services/mainWindowLayout";
import {
  nextPaneCountInCycle,
  previousPaneCountInCycle,
  type PaneCount,
  type PaneSlot,
} from "../constants/mainLayoutWidths";
import { isWiseAppFocused, isWiseWindowFocusedAsync } from "../utils/isWiseAppFocused";
import {
  longestCommonRepositoryPathPrefix,
  resolveProjectMainSessionAnchor,
} from "../utils/projectSessionAnchor";
import { repositorySessionTabDisplayName } from "../utils/repositoryType";
import { usePersistedMainLayoutSiderWidths } from "./usePersistedMainLayoutSiderWidths";
import { useMainWindowMinLogicalSize } from "./useMainWindowMinLogicalSize";
import { listProjects } from "../services/projectState";
import {
  assignCompanionSessionToPaneSlot,
  assignSessionToNormalizedExtraPanes,
  extraPanesLayoutFingerprint,
  findFirstEmptyExtraPaneIndex,
  isPaneSlotEmpty,
  planNextPaneSlotPlacement,
  isSessionBoundInPanes,
  listEmptyExtraPaneIndices,
  normalizeExtraPanesToPaneCount,
  rebindPaneSlotPreservingRuntime,
} from "../utils/multiPaneSlots";
import { resolveWorkspaceRootPath } from "../utils/projectSessionAnchor";
import type { WorkspaceFocus } from "../utils/workspaceMode";
import {
  canEnterMultiPaneLayout,
  resolveChatContextRepository,
  WORKSPACE_SCOPED_VIRTUAL_REPOSITORY_ID,
} from "../utils/workspaceSelectionState";
import { getClaudeSessionSnapshot } from "../stores/claudeSessionsLiveStore";

/** 多屏切换 in-flight 超时：防止 Tauri resize 挂起导致后续操作永久无响应。 */
const PANE_CHANGE_IN_FLIGHT_TIMEOUT_MS = 8000;

type CreateSession = (
  repositoryPath: string,
  repositoryName: string,
  opts?: { skipActivate?: boolean; initialModel?: string },
) => Promise<string>;

interface UseMainLayoutModesOptions {
  activeRepository: Repository | undefined;
  activeProject: ProjectItem | null | undefined;
  activeWorkspaceFocus: WorkspaceFocus;
  activeSessionId: string | null;
  activeSessionRepositoryPath?: string | null;
  collapsed: boolean;
  createSession: CreateSession;
  paneCount: PaneCount;
  extraPanes: PaneSlot[];
  projects: ProjectItem[];
  repositories: Repository[];
  repositoryMainSessionBindings: Record<string, string>;
  sessions: ClaudeSession[];
  setActiveRepositoryId: (repositoryId: number | null) => void;
  setPaneCount: (count: PaneCount) => void;
  setExtraPanes: (panes: PaneSlot[] | ((prev: PaneSlot[]) => PaneSlot[])) => void;
  /** 主窗格（Pane 0）运行时覆盖；新建额外窗格会话时默认继承。 */
  primaryPaneRuntimeOverride?: PaneRuntimeOverride | null;
  /** 收起多屏时清除主窗格 override，避免单屏 spawn 仍命中旧引擎。 */
  setPrimaryPaneRuntimeOverride?: (value: PaneRuntimeOverride | null) => void;
  /** 新建额外窗格会话后同步主会话模型。 */
  updateSessionModel?: (sessionId: string, model: string) => void;
  /** AppImpl 多屏布局持久化 hydration 完成后为 true。 */
  paneLayoutHydrated?: boolean;
  /** AppImpl tabs 会话数据加载 hydration 完成后为 true。未完成时不清除槽位 sessionId。 */
  tabsHydrated?: boolean;
}

function sessionsIdSetFingerprint(sessions: readonly ClaudeSession[]): string {
  return [...sessions]
    .map((session) => session.id)
    .sort()
    .join(",");
}

let paneSlotCounter = 0;
function createPaneSlot(): PaneSlot {
  paneSlotCounter += 1;
  return {
    slotId: `pane-${Date.now()}-${paneSlotCounter}`,
    sessionId: null,
    repositoryId: null,
  };
}

export function useMainLayoutModes({
  activeRepository,
  activeProject,
  activeWorkspaceFocus,
  activeSessionId,
  activeSessionRepositoryPath,
  collapsed,
  createSession,
  paneCount,
  extraPanes,
  projects,
  repositories,
  repositoryMainSessionBindings: _repositoryMainSessionBindings,
  sessions,
  setActiveRepositoryId: _setActiveRepositoryId,
  setPaneCount,
  setExtraPanes,
  primaryPaneRuntimeOverride = null,
  setPrimaryPaneRuntimeOverride,
  updateSessionModel,
  paneLayoutHydrated = false,
  tabsHydrated = false,
}: UseMainLayoutModesOptions) {
  // Chat 右栏模块已删除：右侧栏现在只承载 Cockpit Mission 概览，无折叠交互。
  // 保留 `rightCollapsed` 与 `effectiveRightCollapsed` 以维持下游 Cockpit props 类型稳定。
  const rightCollapsed = false;
  const effectiveRightCollapsed = rightCollapsed;
  const {
    leftWidthPx: mainLayoutLeftWidthPx,
    rightWidthPx: mainLayoutRightWidthPx,
    setLeftWidthPx: setMainLayoutLeftWidthPx,
    setRightWidthPx: setMainLayoutRightWidthPx,
  } = usePersistedMainLayoutSiderWidths({
    leftCollapsed: collapsed,
    rightCollapsed: effectiveRightCollapsed,
  });

  useMainWindowMinLogicalSize({
    paneCount,
    leftCollapsed: collapsed,
    rightCollapsed: effectiveRightCollapsed,
    leftWidthPx: mainLayoutLeftWidthPx,
    rightWidthPx: mainLayoutRightWidthPx,
  });

  /** 进入多屏前（paneCount=1）的窗口快照，关闭多屏时恢复。 */
  const singlePaneWindowSnapshotRef = useRef<{ width: number; height: number } | null>(null);
  /** 累计从单屏基准扩展的逻辑像素增量，关闭多屏时按此值缩回。 */
  const multiPaneAccumulatedDeltaRef = useRef<number>(0);
  const paneChangeInFlightRef = useRef(false);
  const [paneChangeInFlight, setPaneChangeInFlight] = useState(false);
  const multiPaneRestoreExpandDoneRef = useRef(false);
  const paneCountRef = useRef(paneCount);
  paneCountRef.current = paneCount;
  const mainLayoutContentRef = useRef<HTMLElement | null>(null);

  const multiPaneLayoutReady = useCallback(
    () =>
      canEnterMultiPaneLayout({
        activeRepository,
        activeProject,
        activeWorkspaceFocus,
        repositories,
        sessionRepositoryPath: activeSessionRepositoryPath,
      }),
    [
      activeProject,
      activeRepository,
      activeSessionRepositoryPath,
      activeWorkspaceFocus,
      repositories,
    ],
  );

  const sessionsLatestRef = useRef(sessions);
  sessionsLatestRef.current = sessions;
  const sessionsIdFingerprint = sessionsIdSetFingerprint(sessions);
  const extraPanesLatestRef = useRef(extraPanes);
  extraPanesLatestRef.current = extraPanes;
  const activeSessionIdLatestRef = useRef(activeSessionId);
  activeSessionIdLatestRef.current = activeSessionId;
  const primaryPaneRuntimeOverrideLatestRef = useRef(primaryPaneRuntimeOverride);
  primaryPaneRuntimeOverrideLatestRef.current = primaryPaneRuntimeOverride;

  const inheritMainSessionModel = useCallback(
    (sessionId: string) => {
      if (!updateSessionModel) return;
      const mainId = activeSessionIdLatestRef.current?.trim();
      if (!mainId || mainId === sessionId.trim()) return;
      const mainSession = sessionsLatestRef.current.find((item) => item.id === mainId);
      const model = mainSession?.model?.trim();
      if (model) {
        updateSessionModel(sessionId, model);
      }
    },
    [updateSessionModel],
  );

  const bindCompanionSessionToSlot = useCallback(
    (slot: PaneSlot, sessionId: string, repositoryId: number | null): PaneSlot =>
      assignCompanionSessionToPaneSlot(
        slot,
        sessionId,
        repositoryId,
        primaryPaneRuntimeOverrideLatestRef.current,
      ),
    [],
  );

  /** 切换到指定屏数，增加列数时适度扩展窗口。成功返回 true。 */
  const handleChangePaneCount = useCallback(
    async (targetCount: PaneCount): Promise<boolean> => {
      if (paneChangeInFlightRef.current) {
        message.info("正在调整多屏布局，请稍候");
        return false;
      }
      if (targetCount === paneCountRef.current) return false;
      paneChangeInFlightRef.current = true;
      setPaneChangeInFlight(true);
      const currentPaneCount = paneCountRef.current;
      const timeoutId = window.setTimeout(() => {
        if (paneChangeInFlightRef.current) {
          paneChangeInFlightRef.current = false;
          setPaneChangeInFlight(false);
          message.warning("多屏切换超时，已恢复操作");
        }
      }, PANE_CHANGE_IN_FLIGHT_TIMEOUT_MS);

      try {
      // 关闭多屏 → 恢复到单屏快照
      if (targetCount === 1) {
        setPaneCount(1);
        extraPanesLatestRef.current = [];
        setExtraPanes([]);
        // 单屏 Composer 走仓库 executionEngine；清除窗格覆盖避免下次 spawn 仍命中旧 override。
        setPrimaryPaneRuntimeOverride?.(null);
        const accumulated = multiPaneAccumulatedDeltaRef.current;
        multiPaneAccumulatedDeltaRef.current = 0;
        await waitLayoutFrames(1);
        if (accumulated > 0 && typeof window !== "undefined") {
          try {
            await setMainWindowLogicalInnerSize(
              Math.max(320, window.innerWidth - accumulated),
              window.innerHeight,
            );
          } catch {
            /* 浏览器 dev / 非 Tauri */
          }
        } else if (singlePaneWindowSnapshotRef.current) {
          await restoreMainWindowInnerSnapshot(singlePaneWindowSnapshotRef.current);
        }
        singlePaneWindowSnapshotRef.current = null;
        await waitLayoutFrames(1);
        // 单次收敛即可：上方已按 accumulated delta / 快照恢复窗口尺寸，
        // shrink 内部会再等 2 帧测量并收窄。原先第二次 shrink 仅作保险，
        // 徒增 2 帧 + 2 次 IPC，是关闭多屏卡顿感的显性来源。
        await shrinkMainWindowToRemoveHorizontalSlack();
        return true;
      }

      // 从单屏进入多屏：先快照窗口尺寸，关闭多屏时恢复。
      if (currentPaneCount === 1) {
        if (!multiPaneLayoutReady()) {
          message.warning("请先选择工作区或仓库");
          return false;
        }
        multiPaneAccumulatedDeltaRef.current = 0;
        try {
          singlePaneWindowSnapshotRef.current = await readMainWindowInnerSize();
        } catch {
          singlePaneWindowSnapshotRef.current = null;
        }
      }

      // 对齐 extraPanes；扩屏时为空槽直接新建隔离执行会话，省去「新建执行会话」空态一步。
      let nextExtraPanes = normalizeExtraPanesToPaneCount(
        targetCount,
        extraPanesLatestRef.current,
        createPaneSlot,
      );
      if (targetCount > currentPaneCount) {
        const emptyIndices = listEmptyExtraPaneIndices(nextExtraPanes);
        if (emptyIndices.length > 0) {
          const defaultRepo = resolveChatContextRepository({
            activeRepository,
            activeProject,
            activeWorkspaceFocus,
            repositories,
            sessionRepositoryPath: activeSessionRepositoryPath,
          });
          const createPath = defaultRepo?.path?.trim() ?? "";
          if (createPath && defaultRepo) {
            const repoIdForSlot =
              defaultRepo.id === WORKSPACE_SCOPED_VIRTUAL_REPOSITORY_ID ||
              activeRepository?.id === defaultRepo.id
                ? null
                : defaultRepo.id;
            const displayName = repositorySessionTabDisplayName(defaultRepo);
            const created = await Promise.all(
              emptyIndices.map(async (slotIndex) => {
                try {
                  const sessionId = await createSession(createPath, displayName, {
                    skipActivate: true,
                  });
                  inheritMainSessionModel(sessionId);
                  return { slotIndex, sessionId } as const;
                } catch (error) {
                  console.error("Failed to auto-create pane session on expand:", error);
                  return { slotIndex, sessionId: null } as const;
                }
              }),
            );
            let failed = 0;
            const filled = nextExtraPanes.map((slot) => ({ ...slot }));
            for (const { slotIndex, sessionId } of created) {
              if (!sessionId) {
                failed += 1;
                continue;
              }
              const slot = filled[slotIndex];
              if (!slot || !isPaneSlotEmpty(slot)) continue;
              if (
                isSessionBoundInPanes(
                  sessionId,
                  activeSessionIdLatestRef.current,
                  filled,
                  slotIndex,
                )
              ) {
                failed += 1;
                continue;
              }
              filled[slotIndex] = bindCompanionSessionToSlot(slot, sessionId, repoIdForSlot);
            }
            nextExtraPanes = filled;
            if (failed > 0) {
              message.error(
                failed === emptyIndices.length
                  ? "新建窗格执行会话失败"
                  : "部分窗格执行会话创建失败",
              );
            }
          }
        }
      }
      extraPanesLatestRef.current = nextExtraPanes;
      setExtraPanes(nextExtraPanes);
      setPaneCount(targetCount);
      multiPaneAccumulatedDeltaRef.current += await expandMainWindowOnPaneSwitch(currentPaneCount, targetCount);
      return true;
      } finally {
        window.clearTimeout(timeoutId);
        paneChangeInFlightRef.current = false;
        setPaneChangeInFlight(false);
      }
    },
    [
      activeProject,
      activeRepository,
      activeSessionRepositoryPath,
      activeWorkspaceFocus,
      bindCompanionSessionToSlot,
      createSession,
      inheritMainSessionModel,
      multiPaneLayoutReady,
      repositories,
      setExtraPanes,
      setPaneCount,
      setPrimaryPaneRuntimeOverride,
    ],
  );

  /** 单屏下为首个额外窗格写入 session 并切到双屏（复用 handleChangePaneCount 与 in-flight 锁）。 */
  const promoteToDualPaneWithSession = useCallback(
    async (sessionId: string, repositoryId?: number | null): Promise<boolean> => {
      const next = [
        bindCompanionSessionToSlot(createPaneSlot(), sessionId, repositoryId ?? null),
      ];
      // 同步写 ref，避免紧接着的 handleChangePaneCount 读到旧空槽并再自动新建一份会话。
      extraPanesLatestRef.current = next;
      setExtraPanes(next);
      return handleChangePaneCount(2);
    },
    [bindCompanionSessionToSlot, handleChangePaneCount, setExtraPanes],
  );

  const handleChangePaneCountRef = useRef(handleChangePaneCount);
  handleChangePaneCountRef.current = handleChangePaneCount;

  /** Alt+K 循环切换屏数。 */
  const handleCyclePaneCount = useCallback(() => {
    const next = nextPaneCountInCycle(paneCount);
    void handleChangePaneCount(next);
  }, [handleChangePaneCount, paneCount]);

  const handleCyclePaneCountRef = useRef(handleCyclePaneCount);
  handleCyclePaneCountRef.current = handleCyclePaneCount;

  /** Alt+Shift+K 关闭多屏（回到 1 屏）。 */
  const handleCloseMultiPane = useCallback(() => {
    if (paneCountRef.current <= 1) return;
    void handleChangePaneCount(1);
  }, [handleChangePaneCount]);

  /** 关闭指定额外窗格：移除该槽位并把屏数收敛到上一档（2 屏时回到单屏）。 */
  const handleClosePaneSlot = useCallback(
    async (slotIndex: number): Promise<boolean> => {
      const current = paneCountRef.current;
      if (current <= 1) return false;
      const prev = extraPanesLatestRef.current;
      if (slotIndex < 0 || slotIndex >= prev.length) return false;
      if (paneChangeInFlightRef.current) {
        message.info("正在调整多屏布局，请稍候");
        return false;
      }
      // 先移除被关闭的槽位（handleChangePaneCount 会按目标屏数对齐并截断尾槽），
      // 避免其内部读到仍包含该槽位的旧快照。
      const withoutSlot = prev.filter((_, index) => index !== slotIndex);
      extraPanesLatestRef.current = withoutSlot;
      setExtraPanes(withoutSlot);
      return handleChangePaneCount(previousPaneCountInCycle(current));
    },
    [handleChangePaneCount, setExtraPanes],
  );

  const handleCloseMultiPaneRef = useRef(handleCloseMultiPane);
  handleCloseMultiPaneRef.current = handleCloseMultiPane;

  /** ⌥⇧K 与全局 ⌥K 同帧竞态时，关闭优先，短暂抑制循环切换。 */
  const suppressCycleUntilMsRef = useRef(0);
  const preferCloseMultiPane = useCallback(() => {
    suppressCycleUntilMsRef.current = performance.now() + 250;
    handleCloseMultiPaneRef.current();
  }, []);
  const preferCloseMultiPaneRef = useRef(preferCloseMultiPane);
  preferCloseMultiPaneRef.current = preferCloseMultiPane;

  /** 继续已有会话：只改当前槽位，不激活主屏或继承另一会话的执行环境。 */
  const handlePaneSessionSelect = useCallback((slotIndex: number, sessionId: string) => {
    const slots = extraPanesLatestRef.current;
    if (!slots[slotIndex] || slots[slotIndex].sessionId === sessionId) return;
    const session = sessionsLatestRef.current.find((item) => item.id === sessionId);
    if (!session) { message.warning("该会话已不可用，请刷新会话列表"); return; }
    if (isSessionBoundInPanes(sessionId, activeSessionIdLatestRef.current, slots, slotIndex)) {
      message.warning("该会话已在其他屏中打开");
      return;
    }
    const repo = repositories.find((item) => item.path.trim() === session.repositoryPath.trim());
    const next = [...slots];
    next[slotIndex] = assignCompanionSessionToPaneSlot(slots[slotIndex], sessionId, repo?.id ?? null);
    extraPanesLatestRef.current = next;
    setExtraPanes(next);
  }, [repositories, setExtraPanes]);

  /** 为指定窗格选择仓库：始终新建隔离执行会话（不复用主会话绑定）。 */
  const handlePaneRepositorySelect = useCallback(
    async (slotIndex: number, repositoryId: number) => {
      const repo = repositories.find((r) => r.id === repositoryId);
      if (!repo?.path?.trim()) {
        message.warning("未找到所选仓库");
        return;
      }
      // 仅切换该窗格的隔离会话仓库，不联动左栏全局选中（activeRepositoryId）。
      const leftId = activeSessionIdLatestRef.current?.trim() ?? "";
      try {
        // 已有会话的窗格切仓库时，保留该窗格执行环境与模型；空槽则继承主窗格。
        const currentSlot = extraPanesLatestRef.current[slotIndex];
        const previousSessionId = currentSlot?.sessionId?.trim() ?? "";
        const isReplace = previousSessionId.length > 0;
        let initialModel: string | undefined;
        if (isReplace) {
          const prevSession = sessionsLatestRef.current.find((item) => item.id === previousSessionId);
          initialModel = prevSession?.model?.trim() || undefined;
        }

        const nextSessionId = await createSession(
          repo.path,
          repositorySessionTabDisplayName(repo),
          { skipActivate: true, ...(initialModel ? { initialModel } : {}) },
        );
        if (!isReplace) {
          inheritMainSessionModel(nextSessionId);
        }
        if (isSessionBoundInPanes(nextSessionId, leftId, extraPanesLatestRef.current, slotIndex)) {
          message.warning("该会话已在其它窗格中打开");
          return;
        }
        setExtraPanes((prev) => {
          const next = [...prev];
          if (next[slotIndex]) {
            const repoIdForSlot = activeRepository?.id === repositoryId ? null : repositoryId;
            next[slotIndex] = isReplace
              ? rebindPaneSlotPreservingRuntime(next[slotIndex], nextSessionId, repoIdForSlot)
              : bindCompanionSessionToSlot(next[slotIndex], nextSessionId, repoIdForSlot);
          }
          return next;
        });
      } catch (error) {
        console.error("Failed to switch pane repository:", error);
        message.error("切换窗格仓库失败");
      }
    },
    [
      activeRepository?.id,
      bindCompanionSessionToSlot,
      createSession,
      inheritMainSessionModel,
      rebindPaneSlotPreservingRuntime,
      repositories,
      setExtraPanes,
    ],
  );

  /** 为指定窗格选择工作区：在该项目根目录直接新建会话（不绑定到具体仓库）。 */
  const handlePaneProjectNewSession = useCallback(
    async (
      slotIndex: number,
      projectId: string,
      projects: ProjectItem[],
      options?: { rootPath?: string | null; projectName?: string | null },
    ) => {
      const projectIdKey = projectId.trim();
      const project = projects.find((p) => p.id.trim() === projectIdKey);
      const explicitRootPath = options?.rootPath?.trim() ?? "";
      if (!project && !explicitRootPath) {
        message.warning("未找到所选工作区");
        return;
      }
      // 已有会话的窗格切工作区时，保留该窗格执行环境与模型；空槽则继承主窗格。
      const currentSlot = extraPanesLatestRef.current[slotIndex];
      const previousSessionId = currentSlot?.sessionId?.trim() ?? "";
      const isReplace = previousSessionId.length > 0;
      let initialModel: string | undefined;
      if (isReplace) {
        const prevSession = sessionsLatestRef.current.find((item) => item.id === previousSessionId);
        initialModel = prevSession?.model?.trim() || undefined;
      }
      if (!project && explicitRootPath) {
        try {
          const displayName = `Project: ${options?.projectName?.trim() || projectIdKey || "工作区"}`;
          const sessionId = await createSession(explicitRootPath, displayName, {
            skipActivate: true,
            ...(initialModel ? { initialModel } : {}),
          });
          if (!isReplace) {
            inheritMainSessionModel(sessionId);
          }
          setExtraPanes((prev) => {
            const next = [...prev];
            if (next[slotIndex]) {
              next[slotIndex] = isReplace
                ? rebindPaneSlotPreservingRuntime(next[slotIndex], sessionId, null)
                : bindCompanionSessionToSlot(next[slotIndex], sessionId, null);
            }
            return next;
          });
          return;
        } catch (error) {
          console.error("Failed to create pane project session via explicit root:", error);
          message.error("新建工作区执行会话失败");
          return;
        }
      }
      if (!project) return;
      const repoById = new Map(repositories.map((repo) => [repo.id, repo] as const));
      const memberRepos = project.repositoryIds
        .map((id) => repoById.get(id))
        .filter((repo): repo is Repository => Boolean(repo));
      const anchor = resolveProjectMainSessionAnchor(project, repositories);
      const commonParent = longestCommonRepositoryPathPrefix(memberRepos.map((repo) => repo.path)).trim();
      let preferredRootPath = explicitRootPath;
      if (!preferredRootPath) {
        const localRoot = (project.rootPath ?? "").trim();
        if (localRoot) {
          preferredRootPath = localRoot;
        } else {
          try {
            const latest = await listProjects();
            const dbProject = latest.find((p) => p.id.trim() === projectIdKey);
            const dbRoot = (dbProject?.rootPath ?? "").trim();
            if (dbRoot) {
              preferredRootPath = dbRoot;
            }
          } catch (error) {
            console.error("Failed to refresh projects for pane workspace root path:", error);
          }
        }
      }
      const projectRootAnchorPath = anchor.isProjectRooted ? anchor.path.trim() : "";
      const createPath = preferredRootPath || projectRootAnchorPath || commonParent;
      const createDisplayName = `Project: ${project.name}`;
      if (!createPath) {
        message.warning("该工作区未提供根目录，且无法推导公共父目录，无法新建工作区会话");
        return;
      }
      try {
        const sessionId = await createSession(createPath, createDisplayName, {
          skipActivate: true,
          ...(initialModel ? { initialModel } : {}),
        });
        if (!isReplace) {
          inheritMainSessionModel(sessionId);
        }
        setExtraPanes((prev) => {
          const next = [...prev];
          if (next[slotIndex]) {
            next[slotIndex] = isReplace
              ? rebindPaneSlotPreservingRuntime(next[slotIndex], sessionId, null)
              : bindCompanionSessionToSlot(next[slotIndex], sessionId, null);
          }
          return next;
        });
      } catch (error) {
        console.error("Failed to create pane project session:", error);
        message.error("新建工作区执行会话失败");
      }
    },
    [bindCompanionSessionToSlot, createSession, inheritMainSessionModel, rebindPaneSlotPreservingRuntime, repositories, setExtraPanes],
  );

  /** 为指定窗格创建新 session。 */
  const handleNewPaneSession = useCallback(
    async (slotIndex: number, repository: Repository) => {
      // 仅在该窗格创建隔离会话，不联动左栏全局选中（activeRepositoryId）。
      try {
        // 已有会话的窗格新建/替换会话时，保留该窗格执行环境与模型；空槽则继承主窗格。
        const currentSlot = extraPanesLatestRef.current[slotIndex];
        const previousSessionId = currentSlot?.sessionId?.trim() ?? "";
        const isReplace = previousSessionId.length > 0;
        let initialModel: string | undefined;
        if (isReplace) {
          const prevSession = sessionsLatestRef.current.find((item) => item.id === previousSessionId);
          initialModel = prevSession?.model?.trim() || undefined;
        }

        const id = await createSession(repository.path, repositorySessionTabDisplayName(repository), {
          skipActivate: true,
          ...(initialModel ? { initialModel } : {}),
        });
        if (!isReplace) {
          inheritMainSessionModel(id);
        }

        // 若当前是单屏，先切到双屏
        if (paneCountRef.current === 1) {
          await promoteToDualPaneWithSession(id, repository.id);
        } else {
          if (isSessionBoundInPanes(id, activeSessionIdLatestRef.current, extraPanesLatestRef.current, slotIndex)) {
            message.warning("该会话已在其它窗格中打开");
            return;
          }
          setExtraPanes((prev) => {
            const next = [...prev];
            if (next[slotIndex]) {
              const repoIdForSlot = activeRepository?.id === repository.id ? null : repository.id;
              next[slotIndex] = isReplace
                ? rebindPaneSlotPreservingRuntime(next[slotIndex], id, repoIdForSlot)
                : bindCompanionSessionToSlot(next[slotIndex], id, repoIdForSlot);
            }
            return next;
          });
        }
      } catch (error) {
        console.error("Failed to create pane session:", error);
        message.error("创建窗格执行会话失败");
      }
    },
    [
      activeRepository?.id,
      bindCompanionSessionToSlot,
      createSession,
      inheritMainSessionModel,
      promoteToDualPaneWithSession,
      rebindPaneSlotPreservingRuntime,
      setExtraPanes,
    ],
  );

  /** 侧栏「分屏打开会话」：新建隔离会话并占用下一空窗格；主屏与左栏当前仓库保持不变。 */
  const handleNewPaneSessionInNextSlot = useCallback(
    async (repository: Repository, sessionPath?: string, selectedQuote?: string) => {
      const path = (sessionPath ?? repository.path).trim();
      if (!path) {
        message.warning("仓库路径为空");
        return;
      }
      try {
        const sessionId = await createSession(path, repositorySessionTabDisplayName(repository), {
          skipActivate: true,
        });
        inheritMainSessionModel(sessionId);
        if (selectedQuote) queueSelectionForComposer(sessionId, selectedQuote);

        if (paneCountRef.current === 1) {
          await promoteToDualPaneWithSession(sessionId, repository.id);
          return;
        }

        if (isSessionBoundInPanes(sessionId, activeSessionIdLatestRef.current, extraPanesLatestRef.current)) {
          message.warning("该会话已在其它窗格中打开");
          return;
        }

        const plan = planNextPaneSlotPlacement({
          paneCount: paneCountRef.current,
          extraPanes: extraPanesLatestRef.current,
          createSlot: createPaneSlot,
        });
        if (plan.nextPaneCount !== paneCountRef.current) {
          const expanded = await handleChangePaneCount(plan.nextPaneCount);
          if (!expanded && plan.nextPaneCount !== paneCountRef.current) {
            message.warning("正在切换屏数，请稍后再试");
            return;
          }
        }
        setExtraPanes((prev) =>
          assignSessionToNormalizedExtraPanes(
            paneCountRef.current,
            prev,
            sessionId,
            createPaneSlot,
            plan.slotIndex,
            primaryPaneRuntimeOverrideLatestRef.current,
            repository.id,
          ),
        );
      } catch (error) {
        console.error("Failed to create pane session in next slot:", error);
        message.error("新开会话失败");
      }
    },
    [
      createSession,
      handleChangePaneCount,
      inheritMainSessionModel,
      promoteToDualPaneWithSession,
      setExtraPanes,
    ],
  );

  /** 工作区侧栏「分屏打开会话」：在工作区根目录创建会话并占用下一窗格；主屏仓库保持不变。 */
  const handleNewPaneProjectSessionInNextSlot = useCallback(
    async (project: ProjectItem) => {
      const plan = planNextPaneSlotPlacement({
        paneCount: paneCountRef.current,
        extraPanes: extraPanesLatestRef.current,
        createSlot: createPaneSlot,
      });
      if (plan.nextPaneCount !== paneCountRef.current) {
        if (paneCountRef.current === 1 && !multiPaneLayoutReady()) {
          message.warning("请先选择工作区或仓库");
          return;
        }
        const expanded = await handleChangePaneCount(plan.nextPaneCount);
        if (!expanded && plan.nextPaneCount !== paneCountRef.current) {
          message.warning("正在切换屏数，请稍后再试");
          return;
        }
      }
      const slotIndex =
        paneCountRef.current === 1
          ? 0
          : (findFirstEmptyExtraPaneIndex(extraPanesLatestRef.current) ?? plan.slotIndex);
      const rootPath = resolveWorkspaceRootPath({
        scope: "project",
        project,
        repositories,
        projects,
      });
      await handlePaneProjectNewSession(slotIndex, project.id, projects, {
        rootPath: rootPath ?? undefined,
        projectName: project.name,
      });
    },
    [
      handleChangePaneCount,
      handlePaneProjectNewSession,
      multiPaneLayoutReady,
      projects,
      repositories,
    ],
  );

  // 持久化恢复多屏：只记录当前窗口快照供关闭多屏时使用，不自动扩宽窗口。
  useEffect(() => {
    if (!paneLayoutHydrated) return;
    if (multiPaneRestoreExpandDoneRef.current) return;
    multiPaneRestoreExpandDoneRef.current = true;
    const restoredCount = paneCountRef.current;
    if (restoredCount <= 1) return;

    void (async () => {
      multiPaneAccumulatedDeltaRef.current = 0;
      try {
        singlePaneWindowSnapshotRef.current = await readMainWindowInnerSize();
      } catch {
        singlePaneWindowSnapshotRef.current = null;
      }
    })();
  }, [paneLayoutHydrated]);

  // session.id 迁移（临时 tab id → claudeSessionId）时同步更新 extraPanes 引用。
  // 必须同步写 extraPanesLatestRef：setSessions 通过 rAF 异步 publish structure 变更，
  // useSyncExternalStore 的 sync 更新可能先于 setExtraPanes(React setState) 渲染提交，
  // 下方“清理已不存在的 session 引用”effect 若只读 React state 会看到旧 sessionId 而误清
  // companion slot —— handleSessionTabIdMigrated 的 setExtraPanes 此时还未提交，其 updater
  // 检查 slot.sessionId===fromTabId 不成立而跳过，slot.sessionId 被永久置 null，刷新后第二屏无法恢复。
  // 同步写 ref 让该 effect 立即读到迁移后的新 id。
  const markSessionTabMigrated = useCallback(
    (fromTabId: string, toClaudeSessionId: string) => {
      const prev = extraPanesLatestRef.current;
      let changed = false;
      const next = prev.map((slot) => {
        if (slot.sessionId === fromTabId) {
          changed = true;
          return { ...slot, sessionId: toClaudeSessionId };
        }
        return slot;
      });
      if (changed) {
        extraPanesLatestRef.current = next;
        setExtraPanes(next);
      }
    },
    [setExtraPanes],
  );

  // 清理已不存在的 session 引用（勿依赖 sessions 数组引用，流式时每帧是新对象）。
  // 若 slot.sessionId 不在 sessions 但 ref 已有迁移写入（markSessionTabMigrated 同步更新），
  // 用 ref 的新 sessionId 校验：迁移后的 id 在 sessions 则保留，避免迁移瞬态误清 companion slot。
  useEffect(() => {
    // tabs 未加载完成时不清理，避免启动阶段 companion sessionId（已从布局持久化恢复但
    // tabs 会话数据尚未加载）因不在 sessions 中被误清。AppImpl 的 orphaned recovery effect
    // 在 tabsHydrated 后负责此处遗留的清理。
    if (!tabsHydrated) return;
    const sessionIds = new Set(sessionsLatestRef.current.map((s) => s.id));
    const refSlots = extraPanesLatestRef.current;
    setExtraPanes((prev) => {
      let changed = false;
      const cleaned = prev.map((slot, i) => {
        if (slot.sessionId && !sessionIds.has(slot.sessionId)) {
          const refSessionId = refSlots[i]?.sessionId;
          if (refSessionId && refSessionId !== slot.sessionId && sessionIds.has(refSessionId)) {
            return { ...slot, sessionId: refSessionId };
          }
          // skipActivate 伴生会话可能已在 live store，但 React sessions 仍在 startTransition 中：
          // 此时切焦点触发 fingerprint 更新不应误清槽位，否则第二屏会空白回空态。
          if (getClaudeSessionSnapshot(slot.sessionId)) {
            return slot;
          }
          changed = true;
          return { ...slot, sessionId: null };
        }
        return slot;
      });
      return changed ? cleaned : prev;
    });
  }, [sessionsIdFingerprint, setExtraPanes, tabsHydrated]);

  // 持久化恢复或异常状态下，将 extraPanes 长度与 paneCount 对齐
  useEffect(() => {
    if (!paneLayoutHydrated) return;
    setExtraPanes((prev) => {
      const next = normalizeExtraPanesToPaneCount(paneCount, prev, createPaneSlot);
      if (next === prev) return prev;
      if (extraPanesLayoutFingerprint(next) === extraPanesLayoutFingerprint(prev)) {
        return prev;
      }
      return next;
    });
  }, [paneCount, paneLayoutHydrated, setExtraPanes]);

  useEffect(() => {
    let unlistenMultiPane: (() => void) | undefined;
    let unlistenLegacyDualPane: (() => void) | undefined;
    let unlistenCloseMultiPane: (() => void) | undefined;
    let cancelled = false;
    const onCycleMultiPane = () => {
      void (async () => {
        // 多开主窗时仅当前聚焦窗口响应（与搜索/新建会话快捷键一致）。
        if (!(await isWiseWindowFocusedAsync())) return;
        if (performance.now() < suppressCycleUntilMsRef.current) return;
        handleCyclePaneCountRef.current();
      })();
    };
    const onCloseMultiPane = () => {
      void (async () => {
        if (!(await isWiseWindowFocusedAsync())) return;
        preferCloseMultiPaneRef.current();
      })();
    };
    void listen("global-cycle-multi-pane", onCycleMultiPane)
      .then((fn) => {
        if (!cancelled) unlistenMultiPane = fn;
        else safeUnlisten(fn);
      })
      .catch(() => {
        /* non-Tauri / event unavailable */
      });
    // 兼容旧事件名（与 global-cycle-multi-pane 语义相同，各自独立监听）
    void listen("global-toggle-dual-pane", onCycleMultiPane)
      .then((fn) => {
        if (!cancelled) unlistenLegacyDualPane = fn;
        else safeUnlisten(fn);
      })
      .catch(() => {
        /* non-Tauri / event unavailable */
      });
    void listen("global-close-multi-pane", onCloseMultiPane)
      .then((fn) => {
        if (!cancelled) unlistenCloseMultiPane = fn;
        else safeUnlisten(fn);
      })
      .catch(() => {
        /* non-Tauri / event unavailable */
      });
    return () => {
      cancelled = true;
      safeUnlisten(unlistenMultiPane);
      safeUnlisten(unlistenLegacyDualPane);
      safeUnlisten(unlistenCloseMultiPane);
    };
  }, []);

  // 窗口内 ⌥⇧K：精确修饰键关闭多屏（不依赖全局快捷键是否误匹配 ⌥K）。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (!isWiseAppFocused()) return;
      if (!(e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey)) return;
      if (e.code !== "KeyK" && e.key !== "K" && e.key !== "k") return;
      e.preventDefault();
      e.stopPropagation();
      preferCloseMultiPaneRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  return {
    effectiveRightCollapsed,
    handlePaneRepositorySelect,
    handlePaneSessionSelect,
    handlePaneProjectNewSession,
    handleNewPaneSession,
    handleNewPaneSessionInNextSlot,
    handleNewPaneProjectSessionInNextSlot,
    handleChangePaneCount,
    handleClosePaneSlot,
    paneChangeInFlight,
    handleCyclePaneCount,
    handleCloseMultiPane,
    mainLayoutContentRef,
    mainLayoutLeftWidthPx,
    mainLayoutRightWidthPx,
    setMainLayoutLeftWidthPx,
    setMainLayoutRightWidthPx,
    markSessionTabMigrated,
  };
}
