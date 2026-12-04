import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ClaudeSession, EmployeeItem, Repository } from "../types";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { isCurrentPrimaryMainWorkspaceWindowSync } from "../services/mainWindow";
import { restoreComposerFocusAfterHudExit } from "../services/globalScreenshotHotkey";
import { wiseHudExit, wiseHudIsActive } from "../services/wiseHud";
import { getWiseHudModeActive, setWiseHudModeActive } from "../stores/wiseHudModeStore";
import { getAssistantsSnapshot } from "../stores/assistantsStore";
import {
  getClaudeSessionsSnapshot,
  subscribeClaudeSessionsLive,
} from "../stores/claudeSessionsLiveStore";
import type { AssistantEntry } from "../types/assistant";
import { resolveSessionExecutionEngine } from "../utils/sessionExecutionEngine";
import { collectTauriListeners, safeUnlisten } from "../utils/safeTauriUnlisten";
import {
  getRepositoryRunCommandState,
  subscribeRepositoryRunCommandRuntimeForRepository,
  toggleRepositoryRunCommand,
} from "../stores/repositoryRunCommandRuntimeStore";
import { openRepositoryRunCommandModal } from "../stores/repositoryRunCommandModalStore";
import { subscribeSessionCompletionNotifications } from "../services/sessionCompletionNotifications";
import { enqueuePendingTaskExternally } from "../services/pendingTaskQueueExternalEnqueue";
import { hasActiveSessionTurn } from "../stores/sessionTurnStore";
import { PENDING_QUEUE_MAIN_EXECUTOR_LABEL } from "../utils/pendingQueueExecutor";
import {
  buildWiseHudSessionSnapshot,
  countHudRunningSessions,
  parseWiseHudActiveChanged,
  parseWiseHudSubmitPayload,
  parseWiseHudSelectRepositoryPayload,
  parseWiseHudSelectSessionPayload,
  parseWiseHudSetEnginePayload,
  parseWiseHudSetModelPayload,
  parseWiseHudActivateAssistantPayload,
  parseWiseHudSetDetailsOpenPayload,
  parseWiseHudToggleRepositoryRunPayload,
  parseWiseHudAddRepositoryPayload,
  isHudSessionBusyStatus,
  WISE_HUD_ADD_REPOSITORY_RESULT_EVENT,
  resolveHudRunStatus,
  resolveHudSubmitSessionId,
  WISE_HUD_ACTIVE_EVENT,
  WISE_HUD_CANCEL_EVENT,
  WISE_HUD_NEW_SESSION_EVENT,
  WISE_HUD_REQUEST_STATE_EVENT,
  WISE_HUD_SELECT_REPOSITORY_EVENT,
  WISE_HUD_SELECT_SESSION_EVENT,
  WISE_HUD_ACTIVATE_ASSISTANT_EVENT,
  WISE_HUD_SET_DETAILS_OPEN_EVENT,
  WISE_HUD_SET_ENGINE_EVENT,
  WISE_HUD_SET_MODEL_EVENT,
  WISE_HUD_STATE_EVENT,
  WISE_HUD_SUBMIT_EVENT,
  WISE_HUD_SUBMIT_RESULT_EVENT,
  WISE_HUD_TOGGLE_REPOSITORY_RUN_EVENT,
  WISE_HUD_ADD_REPOSITORY_EVENT,
  type WiseHudSessionSnapshot,
} from "../utils/wiseHudSnapshot";

interface UseWiseHudBridgeInput {
  sessions: readonly ClaudeSession[];
  activeSessionId: string | null;
  repositories: readonly Repository[];
  employees: readonly EmployeeItem[];
  activeRepository?: Repository | null;
  executeSession: (sessionId: string, prompt: string) => boolean | Promise<boolean>;
  cancelSession: (sessionId: string) => void;
  selectRepository: (repositoryId: number) => void;
  selectSession: (sessionId: string) => void;
  createNewSession: (repository: Repository) => void | Promise<void>;
  setExecutionEngine: (sessionId: string, engine: SessionExecutionEngine) => void;
  setModel: (sessionId: string, model: string) => void;
  activateAssistant: (assistant: AssistantEntry) => void | Promise<void>;
  openBuiltinAssistant: (assistantId: string) => void;
  /** HUD 选择目录后登记为不归属工作区的单仓。 */
  addFloatingRepositoryFromPath: (folderPath: string) => void | Promise<void>;
}

function snapshotKey(snapshot: WiseHudSessionSnapshot): string {
  return JSON.stringify(snapshot);
}

/**
 * 详情展开时主窗 `sessions` 走结构订阅，流式 token 只进 live store；
 * HUD 快照必须自行订阅 live 才能看到实时正文。节流窗口取 80ms，
 * 与结构快照的去抖一致，且不会因持续 token 把定时器不断重置而饿死。
 */
const HUD_LIVE_PUBLISH_MIN_MS = 80;

export function useWiseHudBridge({
  sessions,
  activeSessionId,
  repositories,
  employees,
  activeRepository = null,
  executeSession,
  cancelSession,
  selectRepository,
  selectSession,
  createNewSession,
  setExecutionEngine,
  setModel,
  activateAssistant,
  openBuiltinAssistant,
  addFloatingRepositoryFromPath,
}: UseWiseHudBridgeInput): void {
  const activeRepositoryId = activeRepository?.id ?? null;
  const subscribeRepositoryRunStatus = useCallback(
    (listener: () => void) => {
      if (activeRepositoryId == null) return () => {};
      return subscribeRepositoryRunCommandRuntimeForRepository(activeRepositoryId, listener);
    },
    [activeRepositoryId],
  );
  const getRepositoryRunStatus = useCallback(
    () =>
      activeRepositoryId == null
        ? ("idle" as const)
        : getRepositoryRunCommandState(activeRepositoryId).status,
    [activeRepositoryId],
  );
  const repositoryRunStatus = useSyncExternalStore(
    subscribeRepositoryRunStatus,
    getRepositoryRunStatus,
    getRepositoryRunStatus,
  );
  const sessionsRef = useRef(sessions);
  const activeSessionIdRef = useRef(activeSessionId);
  const repositoriesRef = useRef(repositories);
  const employeesRef = useRef(employees);
  const activeRepositoryRef = useRef(activeRepository);
  const executeSessionRef = useRef(executeSession);
  const cancelSessionRef = useRef(cancelSession);
  const selectRepositoryRef = useRef(selectRepository);
  const selectSessionRef = useRef(selectSession);
  const createNewSessionRef = useRef(createNewSession);
  const setExecutionEngineRef = useRef(setExecutionEngine);
  const setModelRef = useRef(setModel);
  const activateAssistantRef = useRef(activateAssistant);
  const openBuiltinAssistantRef = useRef(openBuiltinAssistant);
  const addFloatingRepositoryFromPathRef = useRef(addFloatingRepositoryFromPath);
  const lastKeyRef = useRef("");
  const publishTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const livePublishTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveUnsubscribeRef = useRef<(() => void) | null>(null);
  const lastLiveSessionRef = useRef<ClaudeSession | null>(null);
  const hadRunningInHudRef = useRef(false);
  const detailsOpenRef = useRef(false);
  const repositoryRunStatusRef = useRef(repositoryRunStatus);

  sessionsRef.current = sessions;
  activeSessionIdRef.current = activeSessionId;
  repositoriesRef.current = repositories;
  employeesRef.current = employees;
  activeRepositoryRef.current = activeRepository;
  executeSessionRef.current = executeSession;
  cancelSessionRef.current = cancelSession;
  selectRepositoryRef.current = selectRepository;
  selectSessionRef.current = selectSession;
  createNewSessionRef.current = createNewSession;
  setExecutionEngineRef.current = setExecutionEngine;
  setModelRef.current = setModel;
  activateAssistantRef.current = activateAssistant;
  openBuiltinAssistantRef.current = openBuiltinAssistant;
  addFloatingRepositoryFromPathRef.current = addFloatingRepositoryFromPath;
  repositoryRunStatusRef.current = repositoryRunStatus;

  const buildSnapshot = useCallback((): WiseHudSessionSnapshot => {
    // live store 持有流式最新正文；App 壳的 `sessions` 只在结构变化时推进。
    const liveSessions = getClaudeSessionsSnapshot();
    const allSessions = liveSessions.length > 0 ? liveSessions : sessionsRef.current;
    const session =
      allSessions.find((item) => item.id === activeSessionIdRef.current) ??
      sessionsRef.current.find((item) => item.id === activeSessionIdRef.current) ??
      null;
    const engine = session
      ? resolveSessionExecutionEngine(
          session,
          repositoriesRef.current,
          employeesRef.current,
          activeRepositoryRef.current,
        )
      : "claude";
    const runningCount = countHudRunningSessions(allSessions);
    if (runningCount > 0) hadRunningInHudRef.current = true;
    return buildWiseHudSessionSnapshot(session, engine, {
      repositories: repositoriesRef.current,
      activeRepositoryId: activeRepositoryRef.current?.id ?? null,
      runningCount,
      runStatus: resolveHudRunStatus(runningCount, hadRunningInHudRef.current),
      repositoryRunStatus: repositoryRunStatusRef.current,
      // 常驻详情是“显示但未展开”，不能只按 detailsOpenRef 判断；否则 HUD
      // 会拿到空 messages 并错误显示“暂无消息”。HUD 激活期间详情可能可见，
      // 退出后仍保持轻量快照，避免主窗口后台持续传输完整会话记录。
      includeMessages: detailsOpenRef.current || getWiseHudModeActive(),
      sessions: allSessions,
    });
  }, []);

  const publishNow = useCallback(() => {
    if (!isCurrentPrimaryMainWorkspaceWindowSync()) return;
    const snapshot = buildSnapshot();
    const key = snapshotKey(snapshot);
    if (key === lastKeyRef.current) return;
    lastKeyRef.current = key;
    void emit(WISE_HUD_STATE_EVENT, snapshot);
  }, [buildSnapshot]);

  const publishSoon = useCallback(() => {
    // HUD 未激活时不构建/序列化快照，避免后台空转 JSON.stringify 与跨 WebView IPC。
    // HUD 打开时会通过 WISE_HUD_ACTIVE_EVENT / WISE_HUD_REQUEST_STATE_EVENT 立即触发 publishNow。
    if (!getWiseHudModeActive()) {
      if (publishTimer.current) {
        clearTimeout(publishTimer.current);
        publishTimer.current = null;
      }
      return;
    }
    if (publishTimer.current) clearTimeout(publishTimer.current);
    publishTimer.current = setTimeout(() => {
      publishTimer.current = null;
      publishNow();
    }, 80);
  }, [publishNow]);

  const publishLiveNow = useCallback(() => {
    if (!isCurrentPrimaryMainWorkspaceWindowSync()) return;
    const liveSessions = getClaudeSessionsSnapshot();
    const activeSession =
      liveSessions.find((item) => item.id === activeSessionIdRef.current) ?? null;
    if (activeSession === lastLiveSessionRef.current) return;
    lastLiveSessionRef.current = activeSession;
    // live 通知已保证当前会话对象变化；跳过全量 JSON 去重，避免长会话每帧序列化。
    lastKeyRef.current = "";
    void emit(WISE_HUD_STATE_EVENT, buildSnapshot());
  }, [buildSnapshot]);

  const scheduleLivePublish = useCallback(() => {
    if (livePublishTimer.current !== null) return;
    livePublishTimer.current = setTimeout(() => {
      livePublishTimer.current = null;
      publishLiveNow();
    }, HUD_LIVE_PUBLISH_MIN_MS);
  }, [publishLiveNow]);

  const stopLiveSnapshotSubscription = useCallback(() => {
    liveUnsubscribeRef.current?.();
    liveUnsubscribeRef.current = null;
    if (livePublishTimer.current !== null) {
      clearTimeout(livePublishTimer.current);
      livePublishTimer.current = null;
    }
  }, []);

  /** 仅在 HUD 详情可见时订阅 live，避免后台常驻时持续为完整正文做快照。 */
  const syncLiveSnapshotSubscription = useCallback(() => {
    const wanted = detailsOpenRef.current && getWiseHudModeActive();
    if (!wanted) {
      stopLiveSnapshotSubscription();
      return;
    }
    if (liveUnsubscribeRef.current) return;
    lastLiveSessionRef.current = null;
    liveUnsubscribeRef.current = subscribeClaudeSessionsLive(scheduleLivePublish);
  }, [scheduleLivePublish, stopLiveSnapshotSubscription]);

  useEffect(() => {
    if (!isCurrentPrimaryMainWorkspaceWindowSync()) return;
    return subscribeSessionCompletionNotifications();
  }, []);

  useEffect(() => {
    publishSoon();
    return () => {
      if (publishTimer.current) clearTimeout(publishTimer.current);
    };
  }, [sessions, activeSessionId, repositories, employees, activeRepository, repositoryRunStatus]);

  useEffect(() => {
    lastLiveSessionRef.current = null;
  }, [activeSessionId]);

  useEffect(() => {
    if (!isCurrentPrimaryMainWorkspaceWindowSync()) return;
    void wiseHudIsActive()
      .then((active) => {
        setWiseHudModeActive(active);
        // 主窗重载时 HUD 可能仍在显示：立即补发快照，避免停在旧的空态。
        if (active) {
          lastKeyRef.current = "";
          publishNow();
        }
        syncLiveSnapshotSubscription();
      })
      .catch(() => {
        setWiseHudModeActive(false);
        syncLiveSnapshotSubscription();
      });
  }, [publishNow, syncLiveSnapshotSubscription]);

  useEffect(
    () => () => stopLiveSnapshotSubscription(),
    [stopLiveSnapshotSubscription],
  );

  const resolveHudSubmitSession = useCallback((sessionId: string): ClaudeSession | null => {
    const liveSessions = getClaudeSessionsSnapshot();
    return (
      liveSessions.find((item) => item.id === sessionId) ??
      sessionsRef.current.find((item) => item.id === sessionId) ??
      null
    );
  }, []);

  const isHudSubmitTargetBusy = useCallback(
    (sessionId: string): boolean => {
      if (hasActiveSessionTurn(sessionId)) return true;
      const session = resolveHudSubmitSession(sessionId);
      return session ? isHudSessionBusyStatus(session.status) : false;
    },
    [resolveHudSubmitSession],
  );

  const enqueueHudSubmit = useCallback(
    async (sessionId: string, text: string): Promise<void> => {
      const session = resolveHudSubmitSession(sessionId);
      const queued = await enqueuePendingTaskExternally({
        sessionId,
        repositoryPath: session?.repositoryPath ?? "",
        task: {
          promptText: text,
          executorLabel: PENDING_QUEUE_MAIN_EXECUTOR_LABEL,
          targetType: "main",
        },
      });
      await emit(WISE_HUD_SUBMIT_RESULT_EVENT, { sessionId, queued: queued != null });
    },
    [resolveHudSubmitSession],
  );

  /** HUD 无队列 UI：占用中必须入队，否则 executeSession 返回 false 会静默丢消息。 */
  const submitHudPrompt = useCallback(
    async (sessionId: string, text: string): Promise<void> => {
      if (isHudSubmitTargetBusy(sessionId)) {
        await enqueueHudSubmit(sessionId, text);
        return;
      }
      const accepted = await executeSessionRef.current(sessionId, text);
      if (accepted === false && isHudSubmitTargetBusy(sessionId)) {
        await enqueueHudSubmit(sessionId, text);
      }
    },
    [enqueueHudSubmit, isHudSubmitTargetBusy],
  );

  useEffect(() => {
    if (!isCurrentPrimaryMainWorkspaceWindowSync()) return undefined;
    let cancelled = false;
    const unsubs: Array<() => void> = [];
    void (async () => {
      const pending: Array<Promise<UnlistenFn>> = [];
      pending.push(listen<unknown>(WISE_HUD_REQUEST_STATE_EVENT, () => {
        lastKeyRef.current = "";
        publishNow();
      }));
      pending.push(listen<unknown>(WISE_HUD_SUBMIT_EVENT, (event) => {
        const payload = parseWiseHudSubmitPayload(event.payload);
        if (!payload) return;
        const sessionId = resolveHudSubmitSessionId(
          payload.sessionId,
          activeSessionIdRef.current,
          sessionsRef.current.map((item) => item.id),
        );
        if (!sessionId) return;
        void submitHudPrompt(sessionId, payload.text);
      }));
      pending.push(listen(WISE_HUD_CANCEL_EVENT, () => {
        const sessionId = activeSessionIdRef.current;
        if (!sessionId) return;
        cancelSessionRef.current(sessionId);
      }));
      pending.push(listen<unknown>(WISE_HUD_ACTIVE_EVENT, (event) => {
        const active = parseWiseHudActiveChanged(event.payload);
        if (active == null) return;
        setWiseHudModeActive(active);
        if (active) {
          const liveSessions = getClaudeSessionsSnapshot();
          hadRunningInHudRef.current =
            countHudRunningSessions(
              liveSessions.length > 0 ? liveSessions : sessionsRef.current,
            ) > 0;
          lastKeyRef.current = "";
          publishNow();
        } else {
          detailsOpenRef.current = false;
          restoreComposerFocusAfterHudExit(activeSessionIdRef.current);
        }
        syncLiveSnapshotSubscription();
      }));
      pending.push(listen<unknown>(WISE_HUD_SELECT_REPOSITORY_EVENT, (event) => {
        const payload = parseWiseHudSelectRepositoryPayload(event.payload);
        if (!payload) return;
        selectRepositoryRef.current(payload.repositoryId);
      }));
      pending.push(listen(WISE_HUD_NEW_SESSION_EVENT, () => {
        const repo = activeRepositoryRef.current;
        if (!repo) return;
        void createNewSessionRef.current(repo);
      }));
      const resolveTargetSessionId = (hinted?: string) =>
        resolveHudSubmitSessionId(
          hinted,
          activeSessionIdRef.current,
          sessionsRef.current.map((item) => item.id),
        );
      pending.push(listen<unknown>(WISE_HUD_SET_ENGINE_EVENT, (event) => {
        const payload = parseWiseHudSetEnginePayload(event.payload);
        if (!payload) return;
        const sessionId = resolveTargetSessionId(payload.sessionId);
        if (!sessionId) return;
        setExecutionEngineRef.current(sessionId, payload.engine);
      }));
      pending.push(listen<unknown>(WISE_HUD_SET_MODEL_EVENT, (event) => {
        const payload = parseWiseHudSetModelPayload(event.payload);
        if (!payload) return;
        const sessionId = resolveTargetSessionId(payload.sessionId);
        if (!sessionId) return;
        setModelRef.current(sessionId, payload.model);
      }));
      pending.push(listen<unknown>(WISE_HUD_SET_DETAILS_OPEN_EVENT, (event) => {
        const payload = parseWiseHudSetDetailsOpenPayload(event.payload);
        if (!payload) return;
        detailsOpenRef.current = payload.open;
        lastKeyRef.current = "";
        syncLiveSnapshotSubscription();
        publishNow();
      }));
      pending.push(listen<unknown>(WISE_HUD_ACTIVATE_ASSISTANT_EVENT, (event) => {
        const payload = parseWiseHudActivateAssistantPayload(event.payload);
        if (!payload) return;
        const assistant = getAssistantsSnapshot().find((item) => item.id === payload.assistantId);
        if (assistant) {
          void activateAssistantRef.current(assistant);
          return;
        }
        openBuiltinAssistantRef.current(payload.assistantId);
      }));
      pending.push(listen<unknown>(WISE_HUD_TOGGLE_REPOSITORY_RUN_EVENT, (event) => {
        const payload = parseWiseHudToggleRepositoryRunPayload(event.payload);
        if (!payload) return;
        const repository = repositoriesRef.current.find((item) => item.id === payload.repositoryId);
        if (!repository?.path?.trim()) return;
        void (async () => {
          await toggleRepositoryRunCommand({
            repository: { id: repository.id, path: repository.path },
            onRequestConfigure: () => {
              openRepositoryRunCommandModal({
                repositoryId: repository.id,
                repositoryPath: repository.path,
              });
              void wiseHudExit();
            },
          });
          repositoryRunStatusRef.current = getRepositoryRunCommandState(repository.id).status;
          lastKeyRef.current = "";
          publishNow();
        })();
      }));
      pending.push(listen<unknown>(WISE_HUD_ADD_REPOSITORY_EVENT, (event) => {
        const payload = parseWiseHudAddRepositoryPayload(event.payload);
        if (!payload) return;
        void Promise.resolve(addFloatingRepositoryFromPathRef.current(payload.folderPath)).then(
          () => emit(WISE_HUD_ADD_REPOSITORY_RESULT_EVENT, { folderPath: payload.folderPath, ok: true }),
          (error: unknown) => {
            console.error("Failed to add repository from HUD:", error);
            const detail = error instanceof Error ? error.message : String(error);
            return emit(WISE_HUD_ADD_REPOSITORY_RESULT_EVENT, {
              folderPath: payload.folderPath,
              ok: false,
              error: detail,
            });
          },
        );
      }));
      pending.push(listen<unknown>(WISE_HUD_SELECT_SESSION_EVENT, (event) => {
        const payload = parseWiseHudSelectSessionPayload(event.payload);
        if (!payload) return;
        if (!sessionsRef.current.some((item) => item.id === payload.sessionId)) return;
        selectSessionRef.current(payload.sessionId);
      }));
      // 并发注册：串行 await 13 次 listen 即 13 次串行 IPC；任一失败时已注册的统一释放。
      const registered = await collectTauriListeners(pending);
      if (cancelled) {
        registered.forEach(safeUnlisten);
        return;
      }
      unsubs.push(...registered.map((u) => () => safeUnlisten(u)));
    })().catch((error) => {
      if (!cancelled) console.error("Failed to register Wise HUD listeners:", error);
    });
    return () => {
      cancelled = true;
      for (const unsub of unsubs) unsub();
    };
  }, []);
}
