import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { MutableRefObject } from "react";
import type { ClaudeDiskSessionItem, ClaudeHostProcess, ClaudeSession } from "../types";
import type { ClaudeSessionConnectionKind } from "../constants/claudeConnection";
import { sessionUsesStreamingConnection } from "../constants/claudeConnection";
import { MAX_REPO_DISK_INDEX_SESSIONS } from "../constants/claudeMessageListWindow";
import {
  claudeInvocationStreamEvent,
  claudeSessionStreamEvent,
} from "../constants/claudeStreamEvents";
import { getClaudeConfigModel } from "../services/claude";
import { setAppSetting } from "../services/appSettingsStore";
import { isTerminalWorkerWiseTab } from "../services/terminalDispatch";
import { preservesWorkerWiseTabId } from "../utils/sessionExecuteResolve";
import { isExecutionEnvironmentWorkerRepositoryName } from "../utils/executionEnvironmentDispatch";
import { latestTurnHasVisibleAssistantContent } from "./useClaudeSessions.transcript";
import { createClaudeStreamRuntime } from "../services/claudeStreamRuntime";
import { getSessionUpdatedAt } from "../components/ClaudeSessions/sessionGrouping";
import { isClaudeSessionRunningByHostProcesses } from "../utils/claudeHostRunningSessionIds";
import { isProjectRootSessionDisplayName, normalizeRepositoryPathKey, repositoryPathsMatch } from "../utils/repositoryMainSessionBinding";
import { collectTauriListeners, safeUnlisten } from "../utils/safeTauriUnlisten";
import { normalizeSessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { usesWiseTabIdForDiskTranscript } from "../utils/sessionExecutionEngine";

export type ClaudeStreamRuntimeHandlers = ReturnType<typeof createClaudeStreamRuntime>;

export function isClaudeConversationMissingError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  if (!text) return false;
  return /no conversation found with session id/i.test(text);
}

export function hydrateStreamingProcessRegistryFromHost(
  sessions: ClaudeSession[],
  claudeProcesses: ReadonlyArray<Pick<ClaudeHostProcess, "sessionId" | "pid" | "projectPath">>,
  streamingProcessByTab: Map<string, { claudeSessionId: string | null }>,
  defaultConnectionKind: ClaudeSessionConnectionKind,
  activityByTab?: Map<string, { lastActivityAtMs: number; spawnedAtMs: number; pinned?: boolean }>,
): void {
  const now = Date.now();
  for (const session of sessions) {
    if (!sessionUsesStreamingConnection(session, defaultConnectionKind)) continue;
    if (!isClaudeSessionRunningByHostProcesses(session, claudeProcesses)) continue;
    const sid =
      session.claudeSessionId?.trim() ??
      streamingProcessByTab.get(session.id)?.claudeSessionId ??
      null;
    streamingProcessByTab.set(session.id, { claudeSessionId: sid });
    if (activityByTab && !activityByTab.has(session.id)) {
      activityByTab.set(session.id, { lastActivityAtMs: now, spawnedAtMs: now });
    } else if (activityByTab) {
      const prev = activityByTab.get(session.id)!;
      activityByTab.set(session.id, { ...prev, lastActivityAtMs: now });
    }
  }
}

/** @internal Exported for unit tests. */
export function collectClaudeSessionSidecarIds(
  closedId: string,
  sessionIdMap: ReadonlyMap<string, string>,
  claudeSessionId?: string | null,
): Set<string> {
  const ids = new Set<string>([closedId]);
  const mapped = sessionIdMap.get(closedId);
  if (mapped) ids.add(mapped);
  for (const [temp, real] of sessionIdMap.entries()) {
    if (real === closedId || temp === closedId) {
      ids.add(temp);
      ids.add(real);
    }
  }
  const sid = claudeSessionId?.trim();
  if (sid) ids.add(sid);
  return ids;
}

interface ClaudeSessionStreamSidecarRefs {
  sessionIdMap: Map<string, string>;
  expectedTurnNonceByTabId: Map<string, number>;
  assistantStreamTextByTab: Map<string, string>;
  lastStreamLineBySession: Map<string, { line: string; at: number }>;
  lastStreamTextBySession: Map<string, { text: string; at: number }>;
  registryBootstrapDeadlineByClaudeSid: Map<string, number>;
}

/** @internal Exported for unit tests. */
export function purgeClaudeSessionStreamSidecarRefs(
  sessionId: string,
  refs: ClaudeSessionStreamSidecarRefs,
  streamingTargetIdRef: MutableRefObject<string | null>,
  claudeSessionId?: string | null,
): Set<string> {
  const sidecarIds = collectClaudeSessionSidecarIds(sessionId, refs.sessionIdMap, claudeSessionId);
  for (const id of sidecarIds) {
    refs.expectedTurnNonceByTabId.delete(id);
    refs.assistantStreamTextByTab.delete(id);
    refs.lastStreamLineBySession.delete(id);
    refs.lastStreamTextBySession.delete(id);
    refs.registryBootstrapDeadlineByClaudeSid.delete(id);
  }
  for (const [temp, real] of [...refs.sessionIdMap.entries()]) {
    if (sidecarIds.has(temp) || sidecarIds.has(real)) {
      refs.sessionIdMap.delete(temp);
    }
  }
  const refT = streamingTargetIdRef.current;
  if (refT !== null && sidecarIds.has(refT)) {
    streamingTargetIdRef.current = null;
  }
  return sidecarIds;
}

/** oneshot invocation 在 `type:result` complete 后子进程仍可能继续写 stdout，须保持监听至下一轮发送。 */
export function shouldKeepClaudeInvocationStreamAfterTurnComplete(input: {
  tabId: string;
  sessions: readonly ClaudeSession[];
  streamingProcessByTab: ReadonlyMap<string, unknown>;
  claudeInvocationInflight: ReadonlyMap<string, { tabId: string }>;
  defaultConnectionKind: ClaudeSessionConnectionKind;
}): boolean {
  const session = input.sessions.find((s) => s.id === input.tabId);
  if (
    input.streamingProcessByTab.has(input.tabId) &&
    session &&
    sessionUsesStreamingConnection(session, input.defaultConnectionKind)
  ) {
    return true;
  }
  return [...input.claudeInvocationInflight.values()].some((meta) => meta.tabId === input.tabId);
}

export async function attachClaudeInvocationStream(
  inv: string,
  stableTabId: string,
  rt: ClaudeStreamRuntimeHandlers,
  turnNonce: number,
  onCleaned?: () => void,
  resolveTurnNonce?: (stableTabId: string, boundNonce: number) => number,
  shouldKeepListeningAfterTurnComplete?: (stableTabId: string) => boolean,
): Promise<() => void> {
  let cleaned = false;
  let unlisteners: UnlistenFn[] = [];
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const unlisten of unlisteners) {
      safeUnlisten(unlisten);
    }
    unlisteners = [];
    onCleaned?.();
  };
  const attach = (event: string, handler: (payload: unknown) => void) =>
    listen(event, (e) => {
      if (!cleaned) handler(e.payload);
    });
  const pending = await collectTauriListeners([
    attach(claudeInvocationStreamEvent("output", inv), (payload) => {
      rt.handleOutputForSendTab(stableTabId, payload);
    }),
    attach(claudeInvocationStreamEvent("error", inv), (payload) => {
      rt.handleErrorForSendTab(stableTabId, payload);
    }),
    attach(claudeInvocationStreamEvent("complete", inv), (payload) => {
      const nonce = resolveTurnNonce?.(stableTabId, turnNonce) ?? turnNonce;
      const applied = rt.handleCompleteForSendTab(stableTabId, payload, nonce);
      if (applied && !shouldKeepListeningAfterTurnComplete?.(stableTabId)) {
        cleanup();
      }
    }),
    attach(claudeSessionStreamEvent("output", stableTabId), (payload) => {
      rt.handleOutputForSendTab(stableTabId, payload);
    }),
    attach(claudeSessionStreamEvent("error", stableTabId), (payload) => {
      rt.handleErrorForSendTab(stableTabId, payload);
    }),
    attach(claudeSessionStreamEvent("complete", stableTabId), (payload) => {
      const nonce = resolveTurnNonce?.(stableTabId, turnNonce) ?? turnNonce;
      const applied = rt.handleCompleteForSendTab(stableTabId, payload, nonce);
      if (applied && !shouldKeepListeningAfterTurnComplete?.(stableTabId)) {
        cleanup();
      }
    }),
  ]).catch((error) => {
    cleanup();
    throw error;
  });
  if (cleaned) {
    for (const unlisten of pending) {
      safeUnlisten(unlisten);
    }
  } else {
    unlisteners = pending;
  }
  return cleanup;
}

export async function attachClaudeSessionStreamForTurn(
  claudeSessionId: string,
  stableTabId: string,
  rt: ClaudeStreamRuntimeHandlers,
  turnNonce: number,
  onCleaned?: () => void,
  resolveTurnNonce?: (stableTabId: string, boundNonce: number) => number,
  shouldKeepListeningAfterTurnComplete?: (stableTabId: string) => boolean,
): Promise<() => void> {
  const sid = claudeSessionId.trim();
  if (!sid) {
    return () => {};
  }
  let cleaned = false;
  let uo: UnlistenFn = () => {};
  let ue: UnlistenFn = () => {};
  let uc: UnlistenFn = () => {};
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    safeUnlisten(uo);
    safeUnlisten(ue);
    safeUnlisten(uc);
    onCleaned?.();
  };
  const [uo0, ue0, uc0] = await collectTauriListeners([
    listen(claudeSessionStreamEvent("output", sid), (e) => {
      if (!cleaned) rt.handleOutputForSendTab(stableTabId, e.payload);
    }),
    listen(claudeSessionStreamEvent("error", sid), (e) => {
      if (!cleaned) rt.handleErrorForSendTab(stableTabId, e.payload);
    }),
    listen(claudeSessionStreamEvent("complete", sid), (e) => {
      if (cleaned) return;
      const nonce = resolveTurnNonce?.(stableTabId, turnNonce) ?? turnNonce;
      const applied = rt.handleCompleteForSendTab(stableTabId, e.payload, nonce);
      if (applied && !shouldKeepListeningAfterTurnComplete?.(stableTabId)) {
        cleanup();
      }
    }),
  ]).catch((error) => {
    cleanup();
    throw error;
  });
  if (cleaned) {
    safeUnlisten(uo0);
    safeUnlisten(ue0);
    safeUnlisten(uc0);
  } else {
    uo = uo0;
    ue = ue0;
    uc = uc0;
  }
  return cleanup;
}

export function generateId() {
  return `session_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export const WORKFLOW_BINDING_STORAGE_KEY = "wise.workflow.sessionRunBindings.v1";
export const CONTROL_REQUEST_EXPIRE_MS = 60 * 60 * 1000;
export const CLAUDE_REGISTRY_BOOTSTRAP_WARMUP_MS = 60_000;
export const CLAUDE_STREAM_RUNTIME_READY_WAIT_MS = 12_000;
export const CLAUDE_STREAM_RUNTIME_READY_POLL_MS = 40;
export const CLAUDE_STREAM_STALL_MS = 45_000;
export const CODEX_STREAM_STALL_MS = 120_000;
export const CURSOR_STREAM_STALL_MS = 120_000;
export const CLAUDE_STREAM_STALL_HOOK_EXTEND_MS = 75_000;

export function sessionHasVisibleStreamProgress(session: ClaudeSession): boolean {
  if (session.status === "running" || session.status === "connecting") {
    return latestTurnHasVisibleAssistantContent(session.messages);
  }
  return session.messages.some((m) => {
    if (m.role === "assistant") {
      return m.content.trim().length > 0 || (m.parts?.length ?? 0) > 0;
    }
    if (m.role === "system" && m.content.trim().length > 0) {
      if (
        m.content.trim() === "Cursor CLI 执行中…" ||
        m.content.trim() === "Cursor Agent 执行中…" ||
        m.content.trim() === "Cursor 执行中…" ||
        m.content.trim() === "Cursor SDK 执行中…"
      ) {
        return false;
      }
      return true;
    }
    return false;
  });
}

export function sessionHasHookSystemActivity(
  session: ClaudeSession,
  recentHookAtByTabId?: ReadonlyMap<string, number>,
): boolean {
  const fromMessages = session.messages.some(
    (m) => m.role === "system" && /Hook|hook|启动中/.test(m.content),
  );
  if (fromMessages) return true;
  if (!recentHookAtByTabId || recentHookAtByTabId.size === 0) return false;
  const now = Date.now();
  const keys = [session.id, session.claudeSessionId ?? ""].filter(Boolean);
  return keys.some((key) => {
    const at = recentHookAtByTabId.get(key);
    return at != null && now - at < CLAUDE_STREAM_STALL_HOOK_EXTEND_MS + CLAUDE_STREAM_STALL_MS;
  });
}

export function persistWorkflowBindings(map: Map<string, string>): void {
  const payload = Object.fromEntries(Array.from(map.entries()));
  void setAppSetting(WORKFLOW_BINDING_STORAGE_KEY, JSON.stringify(payload));
}

export function markClaudeRegistryBootstrapWarmup(
  mapRef: MutableRefObject<Map<string, number>>,
  claudeSessionId: string | null | undefined,
) {
  const sid = claudeSessionId?.trim();
  if (!sid) return;
  mapRef.current.set(sid, Date.now() + CLAUDE_REGISTRY_BOOTSTRAP_WARMUP_MS);
}

export function pruneClaudeRegistryBootstrapWarmup(
  mapRef: MutableRefObject<Map<string, number>>,
  runningIds: ReadonlySet<string>,
) {
  const m = mapRef.current;
  const now = Date.now();
  for (const [k, until] of m) {
    if (until <= now || runningIds.has(k)) {
      m.delete(k);
    }
  }
}

function findSessionExactOrClaudeId(
  sessions: ClaudeSession[],
  key: string,
): ClaudeSession | undefined {
  return (
    sessions.find((s) => s.id === key) ??
    sessions.find((s) => s.claudeSessionId === key)
  );
}

function findSessionForRefTid(
  sessions: ClaudeSession[],
  refTid: string,
  sessionIdMap?: Map<string, string>,
): ClaudeSession | undefined {
  const direct = findSessionExactOrClaudeId(sessions, refTid);
  if (direct) return direct;
  if (sessionIdMap) {
    const mapped = sessionIdMap.get(refTid);
    if (mapped) {
      const byMapped = findSessionExactOrClaudeId(sessions, mapped);
      if (byMapped) return byMapped;
    }
    for (const s of sessions) {
      if (sessionIdMap.get(s.id) === refTid) return s;
    }
  }
  return undefined;
}

export function resolveTabIdForClaudeStream(
  sessions: ClaudeSession[],
  lineSid: string | null,
  refTid: string | null,
  sessionIdMap?: Map<string, string>,
): string | null {
  if (lineSid) {
    const bySid = findSessionExactOrClaudeId(sessions, lineSid);
    if (bySid) return bySid.id;
    if (sessionIdMap) {
      for (const s of sessions) {
        if (sessionIdMap.get(s.id) === lineSid) return s.id;
      }
    }
    // lineSid 明确携带但未命中任何会话：仅当 refTid 指向「尚未绑定 claudeSessionId 的新会话」
    // （首次 init 绑定窗口）时才允许回落；若 refTid 已绑定其它 claudeSessionId，则属于外来会话流，
    // 必须丢弃，防止跨会话串消息或覆盖目标会话的 claudeSessionId。
    if (refTid) {
      const byRef = findSessionForRefTid(sessions, refTid, sessionIdMap);
      if (!byRef) return null;
      const boundSid = byRef.claudeSessionId?.trim() || sessionIdMap?.get(byRef.id)?.trim() || "";
      if (boundSid && boundSid !== lineSid) {
        return null;
      }
      return byRef.id;
    }
    return null;
  }
  if (refTid) {
    const byRef = findSessionForRefTid(sessions, refTid, sessionIdMap);
    if (byRef) return byRef.id;
    return refTid;
  }
  return null;
}

export function resolveTabIdFromCompletePayload(
  payload: unknown,
  sessions: ClaudeSession[],
  refTid: string | null,
  sessionIdMap?: Map<string, string>,
): string | null {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    const o = payload as Record<string, unknown>;
    const raw = o.sessionId ?? o.session_id;
    const sid = typeof raw === "string" ? raw.trim() : "";
    if (sid && sid !== "unknown") {
      const match = findSessionExactOrClaudeId(sessions, sid);
      if (match) return match.id;
      if (sessionIdMap) {
        for (const s of sessions) {
          if (sessionIdMap.get(s.id) === sid) return s.id;
        }
      }
      return sid;
    }
  }
  if (typeof payload === "boolean") {
    return refTid ? resolveTabIdForClaudeStream(sessions, null, refTid, sessionIdMap) : null;
  }
  return refTid ? resolveTabIdForClaudeStream(sessions, null, refTid, sessionIdMap) : null;
}

function sessionMatchesDiskId(s: ClaudeSession, diskSessionId: string): boolean {
  return s.claudeSessionId === diskSessionId || s.id === diskSessionId;
}

function shouldPreserveRepositoryDisplayName(previous: string): boolean {
  if (isProjectRootSessionDisplayName(previous)) return true;
  if (isExecutionEnvironmentWorkerRepositoryName(previous)) return true;
  const marker = "员工:";
  const idx = previous.lastIndexOf(marker);
  if (idx < 0) {
    return false;
  }
  return previous.slice(idx + marker.length).trim().length > 0;
}

export async function modelsForRepositoryPaths(paths: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(paths.map((p) => p.trim()).filter(Boolean))];
  const map = new Map<string, string>();
  await Promise.all(
    unique.map(async (p) => {
      try {
        const m = await getClaudeConfigModel(p);
        if (m?.trim()) map.set(p, m.trim());
      } catch {
        /* ignore */
      }
    }),
  );
  return map;
}

/**
 * 启动 hydrate 时会话模型的取值：tabs.json 里已有模型说明用户在 Composer 选择过
 *（可能属于 Codex / Cursor / OpenCode 等非 Claude 环境），必须原样复用；
 * Claude settings.json 的模型只用来补空缺。
 */
export function resolveHydratedSessionModel(
  persistedModel: string | undefined | null,
  claudeConfigModel: string | undefined | null,
): string {
  const persisted = persistedModel?.trim() || "";
  if (persisted) return persisted;
  return claudeConfigModel?.trim() || "";
}

export function pruneGhostRepositorySessions(
  sessions: ClaudeSession[],
  repositoryPath: string,
  disk: ClaudeDiskSessionItem[],
  companionSessionIds?: ReadonlySet<string>,
): ClaudeSession[] {
  if (disk.length === 0) {
    return sessions;
  }
  const diskIds = new Set(disk.map((d) => d.sessionId));
  const filtered = sessions.filter((s) => {
    if (!repositoryPathsMatch(s.repositoryPath, repositoryPath)) return true;
    if (isTerminalWorkerWiseTab(s)) return true;
    // 外部 CLI 原生索引行由 `mergeNativeCliDiskSessions` 单独维护：
    // 它们的 claudeSessionId 是 Codex / dsh 的会话 id，不会出现在 ~/.claude/projects 索引里，
    // 不能按 Claude 幽灵行删掉。
    if (s.nativeCliSource) return true;
    // Wise 内 Codex RPC / Cursor / DeepSeek 等：transcript 在 ~/.wise/*-runs，
    // claudeSessionId 是引擎 thread id，同样不在 Claude 磁盘索引里。
    const boundEngine = s.executionEngine?.trim();
    if (
      boundEngine &&
      usesWiseTabIdForDiskTranscript(normalizeSessionExecutionEngine(boundEngine))
    ) {
      return true;
    }
    if (s.status === "running" || s.status === "connecting") return true;
    const claudeId = s.claudeSessionId?.trim();
    if (!claudeId) return true;
    if (diskIds.has(claudeId) || diskIds.has(s.id)) return true;
    if (s.messages.length > 0) return true;
    // Wise 标签 id ≠ 外部 agent/thread id：transcript 落在 cursor-runs / codex-runs 等，
    // 不在 ~/.claude/projects 索引里。内存回收后 messages 为空时绝不能当 Claude 幽灵删掉，
    // 否则刷新后标签消失、磁盘 jsonl 也无法再 hydrate。
    if (s.id.trim() !== claudeId) return true;
    // 多屏额外窗格正在引用的 companion 会话：即使消息尚未到达内存、磁盘索引也未收录，
    // 也必须保留。否则 stream 刚设置 claudeSessionId 的窗口期会被误删，
    // 进而触发 extraPanes slot 失效、刷新后第二屏无法恢复。
    if (companionSessionIds && (companionSessionIds.has(s.id) || companionSessionIds.has(claudeId))) {
      return true;
    }
    return false;
  });
  return filtered.length === sessions.length ? sessions : filtered;
}

export function pruneRepoDiskIndexSessions(
  sessions: ClaudeSession[],
  repositoryPath: string,
  maxDiskIndexSessions: number = MAX_REPO_DISK_INDEX_SESSIONS,
): ClaudeSession[] {
  const canonicalPath = normalizeRepositoryPathKey(repositoryPath) || repositoryPath.trim();
  const indexed: ClaudeSession[] = [];
  const rest: ClaudeSession[] = [];
  for (const session of sessions) {
    if (!repositoryPathsMatch(session.repositoryPath, canonicalPath)) {
      rest.push(session);
      continue;
    }
    const cid = session.claudeSessionId?.trim();
    const isWiseBoundTab = Boolean(cid && session.id !== cid);
    const isDiskIndexOnly =
      !isWiseBoundTab &&
      session.messages.length === 0 &&
      session.status !== "running" &&
      session.status !== "connecting" &&
      Boolean(cid || session.diskPreview?.trim());
    if (isDiskIndexOnly) {
      indexed.push(session);
    } else {
      rest.push(session);
    }
  }
  if (indexed.length <= maxDiskIndexSessions) return sessions;
  indexed.sort((a, b) => getSessionUpdatedAt(b) - getSessionUpdatedAt(a));
  const keptIndexed = indexed.slice(0, maxDiskIndexSessions);
  const keptIds = new Set(keptIndexed.map((s) => s.id));
  const droppedIds = new Set(indexed.filter((s) => !keptIds.has(s.id)).map((s) => s.id));
  if (droppedIds.size === 0) return sessions;
  return sessions.filter((s) => !droppedIds.has(s.id));
}

export function mergeRepositoryDiskSessions(
  prev: ClaudeSession[],
  repositoryPath: string,
  repositoryName: string,
  disk: ClaudeDiskSessionItem[],
  configFallbackModel: string,
  companionSessionIds?: ReadonlySet<string>,
): ClaudeSession[] {
  const canonicalPath = normalizeRepositoryPathKey(repositoryPath) || repositoryPath.trim();
  const pruned = pruneGhostRepositorySessions(prev, canonicalPath, disk, companionSessionIds);
  let changed = pruned !== prev;
  const copy: ClaudeSession[] = new Array(pruned.length);

  for (let i = 0; i < pruned.length; i++) {
    const s = pruned[i]!;
    if (!repositoryPathsMatch(s.repositoryPath, canonicalPath)) {
      copy[i] = s;
      continue;
    }
    const item = disk.find((d) => sessionMatchesDiskId(s, d.sessionId));
    if (item) {
      const preserveWiseTabId =
        isTerminalWorkerWiseTab(s) ||
        preservesWorkerWiseTabId(s) ||
        s.messages.length > 0 ||
        s.status === "running" ||
        s.status === "connecting";
      const nextId = preserveWiseTabId ? s.id : item.sessionId;
      const nextClaudeSessionId = item.sessionId;
      const nextRepositoryName = shouldPreserveRepositoryDisplayName(s.repositoryName)
        ? s.repositoryName
        : repositoryName;
      const nextModel = item.modelHint ?? s.model;
      const nextDiskPreview = item.preview || s.diskPreview;
      const nextDiskUpdatedAtMs = item.updatedAtMs;
      // 内存有消息：取较早时间，让 createdAt 不晚于首次出现时刻（历史正确语义）。
      // 内存无消息（磁盘索引占位）：磁盘 mtime 才是「上次活跃」真值，
      // 用 max 让 createdAt 与磁盘 updatedAtMs 对齐，左栏 groupSessionsByDay
      // 才能把它分到「今天/昨天」；否则可能被 Math.min 压回「更早日期」并随机错位。
      const nextCreatedAt = s.messages.length > 0
        ? Math.min(s.createdAt, item.updatedAtMs)
        : Math.max(s.createdAt, item.updatedAtMs);
      if (
        s.id === nextId &&
        s.claudeSessionId === nextClaudeSessionId &&
        s.repositoryPath === canonicalPath &&
        s.repositoryName === nextRepositoryName &&
        s.model === nextModel &&
        s.diskPreview === nextDiskPreview &&
        s.diskUpdatedAtMs === nextDiskUpdatedAtMs &&
        s.createdAt === nextCreatedAt
      ) {
        copy[i] = s;
      } else {
        changed = true;
        copy[i] = {
          ...s,
          id: nextId,
          claudeSessionId: nextClaudeSessionId,
          repositoryPath: canonicalPath,
          repositoryName: nextRepositoryName,
          model: nextModel,
          diskPreview: nextDiskPreview,
          diskUpdatedAtMs: nextDiskUpdatedAtMs,
          createdAt: nextCreatedAt,
        };
      }
    } else if (s.repositoryPath !== canonicalPath) {
      changed = true;
      copy[i] = { ...s, repositoryPath: canonicalPath };
    } else {
      copy[i] = s;
    }
  }

  const toAdd = disk
    .filter(
      (d) => !copy.some((s) => repositoryPathsMatch(s.repositoryPath, canonicalPath) && sessionMatchesDiskId(s, d.sessionId)),
    )
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .slice(0, MAX_REPO_DISK_INDEX_SESSIONS);
  if (toAdd.length === 0) {
    return pruneRepoDiskIndexSessions(changed ? copy : prev, canonicalPath);
  }

  const newRows: ClaudeSession[] = toAdd.map((item) => ({
    id: item.sessionId,
    claudeSessionId: item.sessionId,
    repositoryPath: canonicalPath,
    repositoryName,
    model: item.modelHint ?? configFallbackModel,
    status: "completed" as const,
    messages: [],
    createdAt: item.updatedAtMs,
    diskUpdatedAtMs: item.updatedAtMs,
    pendingPrompt: "",
    diskPreview: item.preview,
  }));

  let lastIdx = -1;
  for (let i = 0; i < copy.length; i++) {
    if (repositoryPathsMatch(copy[i].repositoryPath, canonicalPath)) lastIdx = i;
  }
  if (lastIdx === -1) {
    return pruneRepoDiskIndexSessions([...copy, ...newRows], canonicalPath);
  }
  return pruneRepoDiskIndexSessions(
    [...copy.slice(0, lastIdx + 1), ...newRows, ...copy.slice(lastIdx + 1)],
    canonicalPath,
  );
}

/** 磁盘索引合并后 Wise tab id → Claude session id 的迁移对（仅同仓库 scope 内）。 */
export function collectDiskMergeTabIdMigrations(
  prev: ReadonlyArray<ClaudeSession>,
  next: ReadonlyArray<ClaudeSession>,
  repositoryPath: string,
): Array<{ fromTabId: string; toClaudeSessionId: string }> {
  const migrations: Array<{ fromTabId: string; toClaudeSessionId: string }> = [];
  const seen = new Set<string>();
  for (const before of prev) {
    if (!repositoryPathsMatch(before.repositoryPath, repositoryPath)) continue;
    const beforeClaudeId = before.claudeSessionId?.trim() || before.id;
    const after =
      next.find((row) => row.id === before.id) ??
      next.find(
        (row) =>
          repositoryPathsMatch(row.repositoryPath, repositoryPath) &&
          (row.claudeSessionId === beforeClaudeId || row.id === beforeClaudeId),
      );
    if (!after || after.id === before.id) continue;
    const key = `${before.id}→${after.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    migrations.push({ fromTabId: before.id, toClaudeSessionId: after.id });
  }
  return migrations;
}

/**
 * 合并 `tabs.json` 与 beforeunload 写入的 localStorage 备份。
 * 同 id 会话优先保留消息更多的一侧，避免刷新时空 tabs 覆盖掉备份里的正文。
 */
export function mergePersistedTabsWithLocalBackup(
  primarySessions: readonly ClaudeSession[],
  backupSessions: readonly ClaudeSession[],
  backupActiveSessionId?: string | null,
): { sessions: ClaudeSession[]; activeSessionId: string | null | undefined } {
  if (backupSessions.length === 0) {
    return { sessions: primarySessions as ClaudeSession[], activeSessionId: undefined };
  }
  if (primarySessions.length === 0) {
    return {
      sessions: backupSessions as ClaudeSession[],
      activeSessionId: backupActiveSessionId,
    };
  }

  const backupById = new Map(backupSessions.map((session) => [session.id, session]));
  const merged = primarySessions.map((session) => {
    const backup = backupById.get(session.id);
    if (!backup) return session;
    const primaryLen = session.messages?.length ?? 0;
    const backupLen = backup.messages?.length ?? 0;
    if (backupLen <= primaryLen) return session;
    return {
      ...session,
      messages: backup.messages,
      claudeSessionId: session.claudeSessionId?.trim()
        ? session.claudeSessionId
        : backup.claudeSessionId,
      diskPreview: session.diskPreview || backup.diskPreview,
    };
  });

  const primaryIds = new Set(primarySessions.map((session) => session.id));
  for (const backup of backupSessions) {
    if (!primaryIds.has(backup.id)) {
      merged.push(backup);
    }
  }

  return { sessions: merged, activeSessionId: undefined };
}

function isDisposableEmptyWiseMainShell(session: ClaudeSession): boolean {
  if (!/^session_\d+_/i.test(session.id)) return false;
  if (session.isSide || session.groupExecution) return false;
  if (session.status === "running" || session.status === "connecting") return false;
  if ((session.messages?.length ?? 0) > 0) return false;
  if (session.claudeSessionId?.trim()) return false;
  if (session.pendingPrompt?.trim()) return false;
  if (session.diskPreview?.trim()) return false;
  if (session.requirementId?.trim()) return false;
  return true;
}

/**
 * 水合时清理同一仓库下重复积累的空白临时「新会话」壳标签：
 * 每组 (repositoryPath, repositoryName) 最多保留 1 条（优先保留 activeSessionId，其次最新 createdAt）。
 */
export function dedupeEmptyHydratedSessions(
  sessions: readonly ClaudeSession[],
  activeSessionId?: string | null,
): { sessions: ClaudeSession[]; activeSessionId: string | null | undefined } {
  const activeId = activeSessionId?.trim() || null;
  const bestByKey = new Map<string, ClaudeSession>();
  for (const session of sessions) {
    if (!isDisposableEmptyWiseMainShell(session)) continue;
    const key = `${normalizeRepositoryPathKey(session.repositoryPath)}\0${(session.repositoryName ?? "").trim()}`;
    const prev = bestByKey.get(key);
    if (!prev) {
      bestByKey.set(key, session);
      continue;
    }
    if (activeId && session.id === activeId) {
      bestByKey.set(key, session);
      continue;
    }
    if (activeId && prev.id === activeId) {
      continue;
    }
    if (session.createdAt > prev.createdAt) {
      bestByKey.set(key, session);
    }
  }
  if (bestByKey.size === 0) {
    return { sessions: sessions as ClaudeSession[], activeSessionId };
  }
  let droppedAny = false;
  let nextActiveId = activeSessionId;
  const kept: ClaudeSession[] = [];
  for (const session of sessions) {
    if (!isDisposableEmptyWiseMainShell(session)) {
      kept.push(session);
      continue;
    }
    const key = `${normalizeRepositoryPathKey(session.repositoryPath)}\0${(session.repositoryName ?? "").trim()}`;
    const winner = bestByKey.get(key);
    if (!winner || winner.id === session.id) {
      kept.push(session);
    } else {
      droppedAny = true;
      if (activeId && session.id === activeId) {
        nextActiveId = winner.id;
      }
    }
  }
  return droppedAny
    ? { sessions: kept, activeSessionId: nextActiveId }
    : { sessions: sessions as ClaudeSession[], activeSessionId };
}
