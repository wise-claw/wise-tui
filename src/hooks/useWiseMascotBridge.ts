import { useCallback, useEffect, useRef } from "react";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ClaudeSession, Repository } from "../types";
import { isCurrentPrimaryMainWorkspaceWindowSync } from "../services/mainWindow";
import { wiseMascotIsVisible } from "../services/wiseMascot";
import {
  getClaudeSessionsSnapshot,
  subscribeClaudeSessionsBackgroundLive,
  subscribeClaudeSessionStatusChanges,
} from "../stores/claudeSessionsLiveStore";
import { notificationHub } from "../notifications";
import { hasActiveSessionTurn } from "../stores/sessionTurnStore";
import { enqueuePendingTaskExternally } from "../services/pendingTaskQueueExternalEnqueue";
import { PENDING_QUEUE_MAIN_EXECUTOR_LABEL } from "../utils/pendingQueueExecutor";
import { SESSION_NOTIFICATION_UI_EVENT_OPEN_PANEL } from "../constants/workflowUiEvents";
import { collectTauriListeners, safeUnlisten } from "../utils/safeTauriUnlisten";
import {
  MASCOT_RECENT_EVENT_TTL_MS,
  WISE_MASCOT_CANCEL_SESSION_EVENT,
  WISE_MASCOT_NEW_SESSION_EVENT,
  WISE_MASCOT_OPEN_NOTIFICATIONS_EVENT,
  WISE_MASCOT_REQUEST_STATE_EVENT,
  WISE_MASCOT_RESPOND_PERMISSION_EVENT,
  WISE_MASCOT_RESPOND_QUESTION_EVENT,
  WISE_MASCOT_SELECT_SESSION_EVENT,
  WISE_MASCOT_SESSION_STATE_EVENT,
  WISE_MASCOT_SUBMIT_PROMPT_EVENT,
  WISE_MASCOT_SUBMIT_RESULT_EVENT,
  WISE_MASCOT_VISIBILITY_EVENT,
  buildMascotRecentEventSummary,
  buildWiseMascotSessionSnapshot,
  parseWiseMascotCancelSessionPayload,
  parseWiseMascotRespondPermissionPayload,
  parseWiseMascotRespondQuestionPayload,
  parseWiseMascotSelectSessionPayload,
  parseWiseMascotSubmitPromptPayload,
  parseWiseMascotVisibilityPayload,
  type MascotSessionControlLookup,
  type WiseMascotPermissionResponse,
  type WiseMascotRecentEvent,
  type WiseMascotSessionSnapshot,
} from "../utils/wiseMascotSessionSnapshot";

export interface UseWiseMascotBridgeInput {
  sessions: readonly ClaudeSession[];
  activeSessionId: string | null;
  activeRepository?: Repository | null;
  selectSession: (sessionId: string) => void;
  cancelSession: (sessionId: string) => void;
  executeSession: (sessionId: string, prompt: string) => boolean | Promise<boolean>;
  createNewSession: (repository: Repository) => void | Promise<void>;
  respondToPermission: (sessionId: string, response: WiseMascotPermissionResponse) => void | Promise<void>;
  respondToQuestion: (sessionId: string, answers: string[], customAnswer?: string) => void | Promise<void>;
}

const LIVE_PUBLISH_THROTTLE_MS = 240;

function isPendingControlRequest(requestId: string | undefined): boolean {
  if (!requestId?.trim()) return false;
  const lc = notificationHub.getRequestLifecycle(requestId);
  return lc == null || lc.status === "pending";
}

function createNotificationHubControlLookup(): MascotSessionControlLookup {
  return {
    getPendingPermission(sessionId: string) {
      const pr = notificationHub.getDockSlice(sessionId).permissionRequest;
      if (!pr || !isPendingControlRequest(pr.id)) return null;
      return pr;
    },
    getPendingQuestion(sessionId: string) {
      const qr = notificationHub.getDockSlice(sessionId).questionRequest;
      if (!qr || !isPendingControlRequest(qr.id)) return null;
      return qr;
    },
  };
}

function snapshotFingerprint(snapshot: WiseMascotSessionSnapshot): string {
  return JSON.stringify({
    petState: snapshot.petState,
    activeSessionId: snapshot.activeSessionId,
    activeRepositoryName: snapshot.activeRepositoryName,
    runningCount: snapshot.runningCount,
    pendingPermissionCount: snapshot.pendingPermissionCount,
    pendingQuestionCount: snapshot.pendingQuestionCount,
    errorCount: snapshot.errorCount,
    recentEvent: snapshot.recentEvent,
    sessions: snapshot.sessions.map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      repositoryName: s.repositoryName,
      status: s.status,
      phase: s.phase,
      activityLabel: s.activityLabel,
      previewText: s.previewText,
      toolCount: s.toolCount,
      isActive: s.isActive,
      permissionId: s.permission?.id ?? null,
      questionId: s.question?.id ?? null,
      questionOptionCount: s.question?.options.length ?? 0,
    })),
  });
}

function isBusyStatus(status: ClaudeSession["status"]): boolean {
  return status === "running" || status === "connecting";
}

/**
 * 主窗口 ↔ 萌宠窗口双向执行联动桥：
 * - 主窗 → 萌宠：实时聚合全部会话执行态（运行步骤/工具、正文预览、待确认权限、待回答问题选项、
 *   完成/出错瞬态事件），主窗口隐藏/最小化时依然通过后台轻量订阅节流推送 `wise-mascot-session-state`；
 *   萌宠隐藏时自动摘除 live 订阅，做到零后台开销。
 * - 萌宠 → 主窗：响应请求快照、跳转指定会话、停止运行中会话、快捷审批权限、直接作答单选/多选问题、
 *   快捷发送指令（占用中自动入待执行队列）、快捷新建会话与打开通知中心。
 */
export function useWiseMascotBridge({
  sessions,
  activeSessionId,
  activeRepository = null,
  selectSession,
  cancelSession,
  executeSession,
  createNewSession,
  respondToPermission,
  respondToQuestion,
}: UseWiseMascotBridgeInput): void {
  const sessionsRef = useRef(sessions);
  const activeSessionIdRef = useRef(activeSessionId);
  const activeRepositoryRef = useRef(activeRepository);
  const selectSessionRef = useRef(selectSession);
  const cancelSessionRef = useRef(cancelSession);
  const executeSessionRef = useRef(executeSession);
  const createNewSessionRef = useRef(createNewSession);
  const respondToPermissionRef = useRef(respondToPermission);
  const respondToQuestionRef = useRef(respondToQuestion);

  const mascotVisibleRef = useRef(false);
  const bgLiveUnsubRef = useRef<(() => void) | null>(null);
  const recentEventRef = useRef<WiseMascotRecentEvent | null>(null);
  const recentEventClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFingerprintRef = useRef("");

  sessionsRef.current = sessions;
  activeSessionIdRef.current = activeSessionId;
  activeRepositoryRef.current = activeRepository;
  selectSessionRef.current = selectSession;
  cancelSessionRef.current = cancelSession;
  executeSessionRef.current = executeSession;
  createNewSessionRef.current = createNewSession;
  respondToPermissionRef.current = respondToPermission;
  respondToQuestionRef.current = respondToQuestion;

  const getAllSessions = useCallback((): readonly ClaudeSession[] => {
    const liveSessions = getClaudeSessionsSnapshot();
    return liveSessions.length > 0 ? liveSessions : sessionsRef.current;
  }, []);

  const buildSnapshot = useCallback((): WiseMascotSessionSnapshot => {
    const allSessions = getAllSessions();
    return buildWiseMascotSessionSnapshot({
      sessions: allSessions,
      activeSessionId: activeSessionIdRef.current,
      activeRepositoryName: activeRepositoryRef.current?.name ?? null,
      control: createNotificationHubControlLookup(),
      recentEvent: recentEventRef.current,
    });
  }, [getAllSessions]);

  const publishNow = useCallback(
    (force = false) => {
      if (!isCurrentPrimaryMainWorkspaceWindowSync()) return;
      if (!force && !mascotVisibleRef.current) return;
      const snapshot = buildSnapshot();
      const fp = snapshotFingerprint(snapshot);
      if (!force && fp === lastFingerprintRef.current) return;
      lastFingerprintRef.current = fp;
      void emit(WISE_MASCOT_SESSION_STATE_EVENT, snapshot).catch(() => {
        /* 萌宠窗口未打开时忽略 */
      });
    },
    [buildSnapshot],
  );

  const scheduleLivePublish = useCallback(() => {
    if (!isCurrentPrimaryMainWorkspaceWindowSync() || !mascotVisibleRef.current) return;
    if (liveThrottleTimerRef.current !== null) return;
    liveThrottleTimerRef.current = setTimeout(() => {
      liveThrottleTimerRef.current = null;
      publishNow(false);
    }, LIVE_PUBLISH_THROTTLE_MS);
  }, [publishNow]);

  const syncBackgroundLiveSubscription = useCallback(
    (visible: boolean) => {
      mascotVisibleRef.current = visible;
      if (!visible) {
        bgLiveUnsubRef.current?.();
        bgLiveUnsubRef.current = null;
        if (liveThrottleTimerRef.current !== null) {
          clearTimeout(liveThrottleTimerRef.current);
          liveThrottleTimerRef.current = null;
        }
        return;
      }
      if (!bgLiveUnsubRef.current) {
        bgLiveUnsubRef.current = subscribeClaudeSessionsBackgroundLive(() => {
          const live = getClaudeSessionsSnapshot();
          if (!live.some((s) => isBusyStatus(s.status))) return;
          scheduleLivePublish();
        });
      }
    },
    [scheduleLivePublish],
  );

  const scheduleRecentEventExpiry = useCallback(() => {
    if (recentEventClearTimerRef.current) {
      clearTimeout(recentEventClearTimerRef.current);
      recentEventClearTimerRef.current = null;
    }
    recentEventClearTimerRef.current = setTimeout(() => {
      recentEventClearTimerRef.current = null;
      recentEventRef.current = null;
      publishNow(false);
    }, MASCOT_RECENT_EVENT_TTL_MS + 120);
  }, [publishNow]);

  const submitMascotPrompt = useCallback(
    async (hintedSessionId: string | undefined, text: string) => {
      const pool = getAllSessions();
      const targetId =
        (hintedSessionId && pool.some((s) => s.id === hintedSessionId) ? hintedSessionId : null) ??
        (activeSessionIdRef.current && pool.some((s) => s.id === activeSessionIdRef.current)
          ? activeSessionIdRef.current
          : null) ??
        pool[0]?.id ??
        null;

      if (!targetId) {
        await emit(WISE_MASCOT_SUBMIT_RESULT_EVENT, {
          sessionId: hintedSessionId ?? "",
          ok: false,
          queued: false,
          error: "当前没有可发送的会话，请先新建会话",
        }).catch(() => {});
        return;
      }

      const targetSession = pool.find((s) => s.id === targetId) ?? null;
      const isBusy =
        hasActiveSessionTurn(targetId) || (targetSession ? isBusyStatus(targetSession.status) : false);

      try {
        if (isBusy) {
          const queued = await enqueuePendingTaskExternally({
            sessionId: targetId,
            repositoryPath: targetSession?.repositoryPath ?? "",
            task: {
              promptText: text,
              executorLabel: PENDING_QUEUE_MAIN_EXECUTOR_LABEL,
              targetType: "main",
            },
          });
          await emit(WISE_MASCOT_SUBMIT_RESULT_EVENT, {
            sessionId: targetId,
            ok: queued != null,
            queued: queued != null,
            error: queued == null ? "加入队列失败" : undefined,
          }).catch(() => {});
          publishNow(false);
          return;
        }

        const accepted = await executeSessionRef.current(targetId, text);
        if (accepted === false) {
          const nowBusy =
            hasActiveSessionTurn(targetId) ||
            Boolean(getAllSessions().find((s) => s.id === targetId && isBusyStatus(s.status)));
          if (nowBusy) {
            const queued = await enqueuePendingTaskExternally({
              sessionId: targetId,
              repositoryPath: targetSession?.repositoryPath ?? "",
              task: {
                promptText: text,
                executorLabel: PENDING_QUEUE_MAIN_EXECUTOR_LABEL,
                targetType: "main",
              },
            });
            await emit(WISE_MASCOT_SUBMIT_RESULT_EVENT, {
              sessionId: targetId,
              ok: queued != null,
              queued: queued != null,
              error: queued == null ? "加入队列失败" : undefined,
            }).catch(() => {});
            publishNow(false);
            return;
          }
          await emit(WISE_MASCOT_SUBMIT_RESULT_EVENT, {
            sessionId: targetId,
            ok: false,
            queued: false,
            error: "发送未受理，请在主窗口查看",
          }).catch(() => {});
          return;
        }

        await emit(WISE_MASCOT_SUBMIT_RESULT_EVENT, {
          sessionId: targetId,
          ok: true,
          queued: false,
        }).catch(() => {});
        publishNow(false);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await emit(WISE_MASCOT_SUBMIT_RESULT_EVENT, {
          sessionId: targetId,
          ok: false,
          queued: false,
          error: detail || "发送失败",
        }).catch(() => {});
      }
    },
    [getAllSessions, publishNow],
  );

  // 启动时查询一次萌宠是否处于可见状态，恢复后台轻量订阅
  useEffect(() => {
    if (!isCurrentPrimaryMainWorkspaceWindowSync()) return undefined;
    let cancelled = false;
    void wiseMascotIsVisible().then((visible) => {
      if (cancelled) return;
      syncBackgroundLiveSubscription(visible);
      if (visible) publishNow(true);
    });
    return () => {
      cancelled = true;
      syncBackgroundLiveSubscription(false);
    };
  }, [publishNow, syncBackgroundLiveSubscription]);

  // 1. 监听会话状态跃迁（同步、零延迟，不受隐藏窗口或流式合帧影响）
  useEffect(() => {
    if (!isCurrentPrimaryMainWorkspaceWindowSync()) return undefined;
    return subscribeClaudeSessionStatusChanges((previous, next) => {
      const now = Date.now();
      let detectedRecent: WiseMascotRecentEvent | null = null;
      for (const session of next) {
        const prev = previous.get(session.id);
        if (!prev || prev.status === session.status) continue;
        if (isBusyStatus(prev.status)) {
          if (session.status === "error") {
            detectedRecent = buildMascotRecentEventSummary(session, "error", now);
            break;
          }
          if (session.status === "completed") {
            detectedRecent = buildMascotRecentEventSummary(session, "completed", now);
          } else if (session.status === "cancelled" && !detectedRecent) {
            detectedRecent = buildMascotRecentEventSummary(session, "cancelled", now);
          }
        }
      }
      if (detectedRecent) {
        recentEventRef.current = detectedRecent;
        scheduleRecentEventExpiry();
      }
      publishNow(false);
    });
  }, [publishNow, scheduleRecentEventExpiry]);

  // 2. 监听权限请求 / AskUserQuestion 变化（主窗口聚焦与否都立刻联动萌宠）
  useEffect(() => {
    if (!isCurrentPrimaryMainWorkspaceWindowSync()) return undefined;
    return notificationHub.subscribe(() => {
      publishNow(false);
    });
  }, [publishNow]);

  // 3. 活动会话、当前仓库或结构变更时同步
  useEffect(() => {
    publishNow(false);
  }, [sessions, activeSessionId, activeRepository, publishNow]);

  // 4. 监听来自萌宠窗口的交互控制事件
  useEffect(() => {
    if (!isCurrentPrimaryMainWorkspaceWindowSync()) return undefined;
    let cancelled = false;
    const unsubs: Array<() => void> = [];

    void (async () => {
      const pending: Array<Promise<UnlistenFn>> = [
        listen(WISE_MASCOT_REQUEST_STATE_EVENT, () => {
          syncBackgroundLiveSubscription(true);
          publishNow(true);
        }),
        listen<unknown>(WISE_MASCOT_VISIBILITY_EVENT, (event) => {
          const payload = parseWiseMascotVisibilityPayload(event.payload);
          if (!payload) return;
          syncBackgroundLiveSubscription(payload.visible);
          if (payload.visible) publishNow(true);
        }),
        listen<unknown>(WISE_MASCOT_SELECT_SESSION_EVENT, (event) => {
          const payload = parseWiseMascotSelectSessionPayload(event.payload);
          if (!payload) return;
          const pool = getAllSessions();
          if (!pool.some((s) => s.id === payload.sessionId)) return;
          selectSessionRef.current(payload.sessionId);
        }),
        listen<unknown>(WISE_MASCOT_CANCEL_SESSION_EVENT, (event) => {
          const payload = parseWiseMascotCancelSessionPayload(event.payload);
          if (!payload) return;
          cancelSessionRef.current(payload.sessionId);
        }),
        listen<unknown>(WISE_MASCOT_RESPOND_PERMISSION_EVENT, (event) => {
          const payload = parseWiseMascotRespondPermissionPayload(event.payload);
          if (!payload) return;
          void Promise.resolve(respondToPermissionRef.current(payload.sessionId, payload.response)).finally(() => {
            publishNow(false);
          });
        }),
        listen<unknown>(WISE_MASCOT_RESPOND_QUESTION_EVENT, (event) => {
          const payload = parseWiseMascotRespondQuestionPayload(event.payload);
          if (!payload) return;
          void Promise.resolve(
            respondToQuestionRef.current(payload.sessionId, payload.answers, payload.customAnswer),
          ).finally(() => {
            publishNow(false);
          });
        }),
        listen<unknown>(WISE_MASCOT_SUBMIT_PROMPT_EVENT, (event) => {
          const payload = parseWiseMascotSubmitPromptPayload(event.payload);
          if (!payload) return;
          void submitMascotPrompt(payload.sessionId, payload.text);
        }),
        listen(WISE_MASCOT_NEW_SESSION_EVENT, () => {
          const repo = activeRepositoryRef.current;
          if (!repo) return;
          void createNewSessionRef.current(repo);
        }),
        listen(WISE_MASCOT_OPEN_NOTIFICATIONS_EVENT, () => {
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent(SESSION_NOTIFICATION_UI_EVENT_OPEN_PANEL, {
                detail: { any: true },
              }),
            );
          }
        }),
      ];
      const registered = await collectTauriListeners(pending);
      if (cancelled) {
        registered.forEach(safeUnlisten);
        return;
      }
      unsubs.push(...registered.map((u) => () => safeUnlisten(u)));
    })().catch((error) => {
      if (!cancelled) console.error("Failed to register Wise Mascot bridge listeners:", error);
    });

    return () => {
      cancelled = true;
      if (liveThrottleTimerRef.current) {
        clearTimeout(liveThrottleTimerRef.current);
        liveThrottleTimerRef.current = null;
      }
      if (recentEventClearTimerRef.current) {
        clearTimeout(recentEventClearTimerRef.current);
        recentEventClearTimerRef.current = null;
      }
      for (const unsub of unsubs) unsub();
    };
  }, [getAllSessions, publishNow, submitMascotPrompt, syncBackgroundLiveSubscription]);
}
