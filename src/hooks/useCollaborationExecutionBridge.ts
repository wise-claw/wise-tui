import { scheduleUnifiedTimer, cancelUnifiedTimer } from "../services/unifiedTimer";
import { useEffect, useRef, type MutableRefObject } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { materializeClaudeSpawnMcpConfig, listRunningClaudeSessions } from "../services/claude";
import {
  bindCollabSession,
  claimCollabTask,
  COLLAB_CLAIM_INTERVAL_MS,
  COLLAB_HEARTBEAT_INTERVAL_MS,
  collabClaimBurstLimit,
  collabLeaseOwner,
  collabManifestEngineId,
  collabSpawnNeedsMcpMaterialize,
  collabSpawnToCliExtras,
  collabOriginalReply,
  confirmCollabLaunch,
  decideCollabSessionOutcome,
  finishCollabAttempt,
  getCollabAutomationSettings,
  heartbeatCollabAttempt,
  hydrateCollabAutomationSettings,
  isCollabAttemptRevoked,
  listActiveCollabAttempts,
  markCollabStopPending,
  materializeCollabAttemptMcp,
  migrateCollabExecutionSession,
  normalizeCollabError,
  collabRecoveryObservation,
  onCollabChanged,
  reconcileCollabAttempt,
  restoreCollabAttemptSpawn,
  shouldClaimCollabTask,
  type CollabObservedSessionStatus,
} from "../services/collaboration";
import { isCurrentPrimaryMainWorkspaceWindowSync } from "../services/mainWindow";
import { hydrateAutomationPause, isGlobalAutomationPaused } from "../services/automationPauseStore";
import { isSessionExecutionEngine, type SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { getClaudeSessionsSnapshot } from "../stores/claudeSessionsLiveStore";
import {
  registerCollabSessionBinding,
  resolveCollabSessionId,
  releaseCollabSessionBinding,
} from "../stores/collabSessionSpawnStore";
import { registerCollabDiscussionHandler } from "../stores/collabUiStore";
import type { CollabClaimedTask, CollabFinishOutcome } from "../types/collaboration";

const WATCH_INTERVAL_MS = 2_000;
const LAUNCH_GRACE_MS = 120_000;
const STOP_CONFIRM_MS = 20_000;
const MCP_MATERIALIZE_TIMEOUT_MS = 8_000;
const SESSION_CREATE_TIMEOUT_MS = 20_000;

interface TrackedAttempt {
  attemptId: string;
  fencingToken: number;
  sessionId: string;
  requirementId: string;
  startedAt: number;
  sawRunning: boolean;
  lastHeartbeatAt: number;
  stopRequestedAt: number | null;
  stopPendingMarked: boolean;
  finishing: boolean;
  recoveryEngineId?: string;
  hasReportedResult?: boolean;
}

interface Params {
  tabsHydrated: boolean;
  createSessionRef: MutableRefObject<
    (
      repositoryPath: string,
      repositoryName: string,
      opts?: {
        skipActivate?: boolean;
        isSide?: boolean;
        groupExecution?: { groupId: string; agentId: string };
        connectionKind?: "oneshot" | "streaming";
        initialModel?: string;
        initialExecutionEngine?: SessionExecutionEngine;
      },
    ) => Promise<string>
  >;
  executeSessionRef: MutableRefObject<(sessionId: string, prompt: string) => boolean>;
  cancelSessionRef: MutableRefObject<(sessionId: string) => void>;
  closeSessionRef: MutableRefObject<(sessionId: string) => void | Promise<void>>;
}

function sessionStatus(sessionId: string): CollabObservedSessionStatus | null {
  const s = getClaudeSessionsSnapshot().find((x) => x.id === resolveCollabSessionId(sessionId));
  return s ? s.status : null;
}

function newInstanceId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function materializeMcp(claimed: CollabClaimedTask): Promise<string | null> {
  if (!collabSpawnNeedsMcpMaterialize(claimed.spawn)) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const path = await Promise.race([
      materializeCollabAttemptMcp(claimed.attempt.id, claimed.attempt.fencingToken),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), MCP_MATERIALIZE_TIMEOUT_MS); }),
    ]);
    if (!path) throw new Error("所选 MCP 配置生成失败或超时，请检查服务配置后重试");
    return path;
  } finally { if (timer != null) clearTimeout(timer); }
}

/**
 * 协作执行桥：从 Rust 调度领取任务 → 在目标仓库建会话并注入智能体 spawn 配置 → 心跳续约 →
 * 会话结束/停止/失联时回报。仅主窗口运行；启动时按 dispatchKey 核对遗留尝试。
 */
export function useCollaborationExecutionBridge({
  tabsHydrated,
  createSessionRef,
  executeSessionRef,
  cancelSessionRef,
  closeSessionRef,
}: Params): void {
  const trackedRef = useRef(new Map<string, TrackedAttempt>());
  const claimInFlightRef = useRef(false);

  useEffect(() => {
    if (!tabsHydrated || !isCurrentPrimaryMainWorkspaceWindowSync()) return;
    let disposed = false;
    let initialized = false;
    let watchInFlight = false;
    let reconciling = false;
    const launching = new Set<string>();
    const leaseOwner = collabLeaseOwner(newInstanceId());
    const tracked = trackedRef.current;
    void hydrateCollabAutomationSettings();
    void hydrateAutomationPause();

    const finish = async (t: TrackedAttempt, outcome: CollabFinishOutcome, message?: string) => {
      if (t.finishing) return;
      t.finishing = true;
      try {
        await finishCollabAttempt({
          attemptId: t.attemptId,
          fencingToken: t.fencingToken,
          outcome,
          reply: collabOriginalReply(getClaudeSessionsSnapshot().find((s) => s.id === resolveCollabSessionId(t.sessionId))?.messages ?? []),
          message: message ?? null,
          durationMs: Date.now() - t.startedAt,
        });
      } catch (e) {
        const err = normalizeCollabError(e);
        if (!isCollabAttemptRevoked(err.code)) {
          t.finishing = false;
          return;
        }
      }
      tracked.delete(t.attemptId);
      releaseCollabSessionBinding(t.sessionId);
      scheduleClaim();
    };

    const launch = async (claimed: CollabClaimedTask) => {
      const { attempt } = claimed;
      const check = await confirmCollabLaunch(attempt.id, attempt.fencingToken);
      if (!check.proceed) return;
      const failBeforeSession = async (message: string, outcome: "error" | "stopped" = "error") => {
        await finishCollabAttempt({
          attemptId: attempt.id,
          fencingToken: attempt.fencingToken,
          outcome,
          message,
        }).catch(() => undefined);
      };
      const repoPath = claimed.workingDirectory?.trim() || claimed.repository?.path?.trim();
      if (!repoPath) {
        await failBeforeSession("任务没有可执行的工作目录");
        return;
      }
      let extras;
      try {
        const mcpPath = await materializeMcp(claimed);
        extras = collabSpawnToCliExtras(claimed.spawn, mcpPath);
      } catch (e) {
        await failBeforeSession(e instanceof Error ? e.message : String(e));
        return;
      }
      const engine = claimed.spawn.engineId;
      if (!isSessionExecutionEngine(engine)) { await failBeforeSession(`不支持的执行引擎：${engine}`); return; }
      if (disposed) { await failBeforeSession("执行桥已关闭，等待恢复", "stopped"); return; }
      const launchCheck = await confirmCollabLaunch(attempt.id, attempt.fencingToken);
      if (!launchCheck.proceed) return;
      let sessionId: string;
      try {
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const createPromise = createSessionRef.current(repoPath, claimed.sessionName, {
          skipActivate: true,
          ...(typeof claimed.task.spec?.groupId === "string" ? { isSide: true, groupExecution: { groupId: claimed.task.spec.groupId, agentId: claimed.task.executorAgentId ?? "" } } : {}),
          connectionKind: "streaming",
          initialModel: claimed.spawn.model?.trim() || undefined,
          initialExecutionEngine: isSessionExecutionEngine(engine) ? engine : undefined,
        });
        // If session creation resolves after timeout, immediately close the orphan session.
        void createPromise.then((lateId) => {
          if (timedOut && lateId) void closeSessionRef.current(lateId);
        }).catch(() => undefined);
        try {
          sessionId = await Promise.race([
            createPromise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                reject(new Error(`创建会话超时（>${SESSION_CREATE_TIMEOUT_MS / 1000}s）`));
              }, SESSION_CREATE_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (timer != null) clearTimeout(timer);
        }
      } catch (e) {
        await failBeforeSession(`创建会话失败：${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      if (disposed) { await closeSessionRef.current(sessionId); await failBeforeSession("执行桥已关闭，等待恢复", "stopped"); return; }
      const finalCheck = await confirmCollabLaunch(attempt.id, attempt.fencingToken);
      if (!finalCheck.proceed) { await closeSessionRef.current(sessionId); return; }
      registerCollabSessionBinding(sessionId, {
        kind: "attempt",
        attemptId: attempt.id,
        fencingToken: attempt.fencingToken,
        requirementId: claimed.requirementId,
        taskId: claimed.task.id,
        groupId: typeof claimed.task.spec?.groupId === "string" ? claimed.task.spec.groupId : undefined,
        extras,
      });
      const t: TrackedAttempt = {
        attemptId: attempt.id,
        fencingToken: attempt.fencingToken,
        sessionId,
        requirementId: claimed.requirementId,
        startedAt: Date.now(),
        sawRunning: false,
        lastHeartbeatAt: Date.now(),
        stopRequestedAt: null,
        stopPendingMarked: false,
        finishing: false,
      };
      try {
        await bindCollabSession(attempt.id, attempt.fencingToken, sessionId);
      } catch (e) {
        releaseCollabSessionBinding(sessionId);
        void closeSessionRef.current(sessionId);
        const err = normalizeCollabError(e);
        if (!isCollabAttemptRevoked(err.code)) await failBeforeSession(`绑定会话失败：${err.message}`);
        return;
      }
      tracked.set(attempt.id, t);
      const prompt = engine === "claude" || engine === "codex" || engine === "codex-rpc" || claimed.task.spec?.groupId ? claimed.prompt : `${claimed.spawn.appendSystemPrompt}\n\n${claimed.prompt}`;
      const ok = executeSessionRef.current(sessionId, prompt);
      // Fast turns can finish between the two-second watch ticks; remember accepted startup immediately.
      const startedStatus = sessionStatus(sessionId);
      t.sawRunning = startedStatus === "running" || startedStatus === "connecting";
      if (!ok) { await finish(t, "error", "会话繁忙，未能发送任务"); await closeSessionRef.current(sessionId); }
    };

    const claimTick = async () => {
      if (disposed || !initialized) return;
      const settings = getCollabAutomationSettings();
      // Reserve up to +4 burst slots for Rust-authorized inbound A2A tasks so blocking local
      // `a2a-send` chains cannot deadlock when normal slots are occupied by waiting callers.
      const burstLimit = collabClaimBurstLimit(settings.globalLimit);
      const gate = {
        enabled: !settings.paused && !isGlobalAutomationPaused(),
        inFlight: claimInFlightRef.current,
        activeLocal: tracked.size,
        globalLimit: burstLimit,
      };
      if (!shouldClaimCollabTask(gate)) return;
      claimInFlightRef.current = true;
      try {
        const maxClaims = Math.max(1, burstLimit - tracked.size);
        for (let i = 0; i < maxClaims && !disposed; i += 1) {
          const outcome = await claimCollabTask({ leaseOwner, globalLimit: settings.globalLimit, knownMcpServerIds: null });
          if (!outcome.claimed) break;
          const claimed = outcome.claimed;
          launching.add(claimed.attempt.id);
          try { await launch(claimed); }
          catch (e) {
            console.warn("[collab] launch failed", e);
            if (!tracked.has(claimed.attempt.id)) {
              await finishCollabAttempt({ attemptId: claimed.attempt.id, fencingToken: claimed.attempt.fencingToken,
                outcome: "error", message: `启动失败：${normalizeCollabError(e).message}` }).catch(() => undefined);
            }
          } finally { launching.delete(claimed.attempt.id); }
          if (tracked.size >= burstLimit) break;
        }
      } catch (e) {
        console.warn("[collab] claim failed", e);
      } finally {
        claimInFlightRef.current = false;
      }
    };

    const watchTick = async () => {
      if (disposed || watchInFlight) return;
      watchInFlight = true;
      try {
      const now = Date.now();
      let nativeRecovery: Awaited<ReturnType<typeof listRunningClaudeSessions>> | null = null;
      if ([...tracked.values()].some((t) => t.recoveryEngineId === "claude")) {
        try { nativeRecovery = await listRunningClaudeSessions(); } catch { /* Keep the attempt until an authoritative host read succeeds. */ }
      }
      for (const t of [...tracked.values()]) {
        if (t.finishing) continue;
        const canonical = resolveCollabSessionId(t.sessionId);
        if (canonical !== t.sessionId) {
          try { await migrateCollabExecutionSession(t.sessionId, canonical); t.sessionId = canonical; }
          catch { /* The old id still resolves locally; retry durable migration on the next watch. */ }
        }
        const status = sessionStatus(t.sessionId);
        const liveSession = getClaudeSessionsSnapshot().find((s) => s.id === resolveCollabSessionId(t.sessionId));
        const completedAt = liveSession?.turnTiming?.completedAt;
        if (status === "running" || status === "connecting" || (completedAt != null && completedAt >= t.startedAt)) t.sawRunning = true;
        let outcome = decideCollabSessionOutcome(status, t.sawRunning);
        if (t.recoveryEngineId) {
          const tab = getClaudeSessionsSnapshot().find((s) => s.id === resolveCollabSessionId(t.sessionId));
          const observed = collabRecoveryObservation({ engineId: t.recoveryEngineId, status,
            nativeChecked: nativeRecovery != null, nativeStatus: nativeRecovery?.find((s) => s.session_id === (tab?.claudeSessionId ?? t.sessionId))?.status,
            hasReportedResult: t.hasReportedResult ?? false });
          outcome = observed === "idle" ? "completed" : observed === "missing" ? "session_lost" : null;
          if (status === "running" || status === "connecting") t.recoveryEngineId = undefined;
        }
        if (outcome) {
          const session = getClaudeSessionsSnapshot().find((s) => s.id === resolveCollabSessionId(t.sessionId));
          const error = outcome === "error" ? [...(session?.messages ?? [])].reverse().find((m) => m.role === "system" && m.content.trim())?.content.slice(0, 2000) : undefined;
          await finish(t, t.stopRequestedAt != null && outcome !== "session_lost" ? "stopped" : outcome, error);
          continue;
        }
        if (!t.sawRunning && now - t.startedAt > LAUNCH_GRACE_MS) {
          await finish(t, "error", "会话未能启动");
          continue;
        }
        if (t.stopRequestedAt != null && !t.stopPendingMarked && now - t.stopRequestedAt > STOP_CONFIRM_MS) {
          t.stopPendingMarked = true;
          await markCollabStopPending(t.attemptId).catch(() => undefined);
        }
        if (now - t.lastHeartbeatAt >= COLLAB_HEARTBEAT_INTERVAL_MS) {
          t.lastHeartbeatAt = now;
          try {
            const ack = await heartbeatCollabAttempt(t.attemptId, t.fencingToken);
            if (ack.stopRequested && t.stopRequestedAt == null) {
              t.stopRequestedAt = now;
              cancelSessionRef.current(t.sessionId);
            }
          } catch (e) {
            const err = normalizeCollabError(e);
            if (isCollabAttemptRevoked(err.code)) {
              cancelSessionRef.current(t.sessionId);
              tracked.delete(t.attemptId);
              releaseCollabSessionBinding(t.sessionId);
            } else {
              // Retry transient heartbeat failures quickly (5s) instead of waiting a full interval
              // and risking false lease expiry.
              t.lastHeartbeatAt = now - COLLAB_HEARTBEAT_INTERVAL_MS + 5_000;
            }
          }
        }
      }
      } finally { watchInFlight = false; }
    };

    const reconcileOnStart = async () => {
      if (reconciling || disposed) return;
      reconciling = true;
      try {
      let active;
      try {
        active = await listActiveCollabAttempts();
      } catch {
        return;
      }
      let native: Awaited<ReturnType<typeof listRunningClaudeSessions>> = [];
      let nativeChecked = false;
      if (active.some((a) => collabManifestEngineId(a.effectiveConfigManifest) === "claude")) {
        try { native = await listRunningClaudeSessions(); nativeChecked = true; }
        catch { /* A failed registry read is not evidence that a live process disappeared. */ }
      }
      for (const att of active) {
        if (disposed) return;
        if (tracked.has(att.id) || launching.has(att.id)) continue;
        if (!att.sessionId && Date.now() - att.createdAt < LAUNCH_GRACE_MS) continue;
        const tab = getClaudeSessionsSnapshot().find((s) => s.id === att.sessionId);
        const nativeId = tab?.claudeSessionId ?? att.sessionId;
        const observed = !att.sessionId ? "missing" : collabRecoveryObservation({
          engineId: collabManifestEngineId(att.effectiveConfigManifest),
          status: sessionStatus(att.sessionId), nativeChecked,
          nativeStatus: native.find((s) => s.session_id === nativeId)?.status,
          hasReportedResult: att.reported != null,
          attemptState: att.state,
        });
        if (observed == null) continue;
        try {
          const row = await reconcileCollabAttempt({
            dispatchKey: att.dispatchKey,
            observed,
            sessionId: att.sessionId,
          });
          if (row && row.state !== "finished" && observed === "running" && att.sessionId) {
            if (!["stop_requested", "stop_pending"].includes(row.state)) {
              try {
                const spawn = await restoreCollabAttemptSpawn(row.id, row.fencingToken);
                const mcpPath = collabSpawnNeedsMcpMaterialize(spawn) ? await materializeCollabAttemptMcp(row.id, row.fencingToken) : null;
                if (collabSpawnNeedsMcpMaterialize(spawn) && !mcpPath) throw new Error("恢复 MCP 配置失败");
                registerCollabSessionBinding(att.sessionId, { kind: "attempt", attemptId: row.id, fencingToken: row.fencingToken,
                  requirementId: row.requirementId, taskId: row.taskId, extras: collabSpawnToCliExtras(spawn, mcpPath) });
              } catch (error) { console.warn("[collab] restore spawn config failed", row.id, error); }
            }
            tracked.set(row.id, {
              attemptId: row.id,
              fencingToken: row.fencingToken,
              sessionId: att.sessionId,
              requirementId: row.requirementId,
              startedAt: row.startedAt ?? Date.now(),
              sawRunning: true,
              lastHeartbeatAt: 0,
              stopRequestedAt: null,
              stopPendingMarked: false,
              finishing: false,
              recoveryEngineId: collabManifestEngineId(row.effectiveConfigManifest),
              hasReportedResult: row.reported != null,
            });
          }
        } catch (e) {
          console.warn("[collab] reconcile failed", att.id, e);
        }
      }
      } finally { reconciling = false; }
    };

    let unlisten: UnlistenFn | null = null;
    let claimSoon: number | null = null;
    let watchSoon: number | null = null;
    const scheduleClaim = () => {
      if (claimSoon != null) return;
      claimSoon = window.setTimeout(() => {
        claimSoon = null;
        void claimTick();
      }, 80);
    };
    const scheduleWatch = () => {
      if (watchSoon != null) return;
      watchSoon = window.setTimeout(() => {
        watchSoon = null;
        void watchTick();
      }, 30);
    };

    registerCollabDiscussionHandler(async (req) => {
      const mcpPath = collabSpawnNeedsMcpMaterialize(req.spawn)
        ? await materializeClaudeSpawnMcpConfig({
            repositoryPath: req.repositoryPath,
            serverKeys: req.spawn.mcpServerKeys,
            extraConfigPaths: req.spawn.mcpExtraConfigPaths,
          }).catch(() => null)
        : null;
      const engine = req.spawn.engineId;
      const sessionId = await createSessionRef.current(req.repositoryPath, `讨论·${req.agentName}`, {
        skipActivate: false,
        connectionKind: "streaming",
        initialModel: req.spawn.model?.trim() || undefined,
        initialExecutionEngine: isSessionExecutionEngine(engine) ? engine : undefined,
      });
      registerCollabSessionBinding(sessionId, {
        kind: "discussion",
        agentId: req.agentId,
        originSessionId: req.originSessionId,
        extras: collabSpawnToCliExtras(req.spawn, mcpPath),
      });
      if (!executeSessionRef.current(sessionId, req.prompt)) {
        releaseCollabSessionBinding(sessionId);
        throw new Error("讨论会话繁忙，未能发送");
      }
      return sessionId;
    });

    const reconcileTimer = scheduleUnifiedTimer(() => { if (initialized && !disposed) void reconcileOnStart(); }, 30_000, true);
    const watchTimer = scheduleUnifiedTimer(() => void watchTick(), WATCH_INTERVAL_MS, true);
    const claimTimer = scheduleUnifiedTimer(() => void claimTick(), COLLAB_CLAIM_INTERVAL_MS, true);
    void Promise.all([hydrateCollabAutomationSettings(), hydrateAutomationPause()]).then(async () => {
      if (disposed) return;
      await reconcileOnStart();
      initialized = true;
      if (!disposed) void claimTick();
    });
    void onCollabChanged((rid) => {
      let touchedTracked = false;
      for (const t of tracked.values()) {
        if (rid == null || rid === t.requirementId) {
          t.lastHeartbeatAt = 0;
          touchedTracked = true;
        }
      }
      if (touchedTracked) scheduleWatch();
      scheduleClaim();
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      registerCollabDiscussionHandler(null);
      cancelUnifiedTimer(reconcileTimer);
      cancelUnifiedTimer(watchTimer);
      cancelUnifiedTimer(claimTimer);
      if (claimSoon != null) window.clearTimeout(claimSoon);
      if (watchSoon != null) window.clearTimeout(watchSoon);
      unlisten?.();
    };
  }, [cancelSessionRef, closeSessionRef, createSessionRef, executeSessionRef, tabsHydrated]);
}
