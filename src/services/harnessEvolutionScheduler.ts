import type { ClaudeSession } from "../types";
import {
  getCachedHarnessEvolutionSettings,
  loadHarnessEvolutionSettings,
  normalizeHarnessRepoKey,
  resolveEffectiveRepoHarnessSettings,
  resolveSessionAttribution,
  runStaleDecaySweep,
} from "./harnessEvolution";
import {
  distillSessionToRepositoryHarness,
  type DistillSessionResult,
} from "./harnessDistiller";
import { buildTrajectoryDigestFromSession } from "./trajectoryDigest";

export const AUTO_DISTILL_DEBOUNCE_MS = 15_000;

interface QueuedDistillationJob {
  session: ClaudeSession;
  triggerKind: "auto" | "manual";
  ignoreCursor?: boolean;
  resolve: (result: DistillSessionResult) => void;
}

const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingQueue: QueuedDistillationJob[] = [];
const activeRepoLocks = new Set<string>();
const decayedReposThisSession = new Set<string>();
let globalRunning = false;

async function drainQueue(): Promise<void> {
  if (globalRunning) return;
  const nextIdx = pendingQueue.findIndex(
    (job) => !activeRepoLocks.has(normalizeHarnessRepoKey(job.session.repositoryPath)),
  );
  if (nextIdx < 0) return;

  const [job] = pendingQueue.splice(nextIdx, 1);
  const repoKey = normalizeHarnessRepoKey(job.session.repositoryPath);
  globalRunning = true;
  if (repoKey) activeRepoLocks.add(repoKey);

  try {
    const result = await distillSessionToRepositoryHarness({
      session: job.session,
      triggerKind: job.triggerKind,
      ignoreCursor: job.ignoreCursor,
    });
    job.resolve(result);
    // 每个仓库在应用生命周期内低频触发一次陈旧经验衰减清理
    if (repoKey && !decayedReposThisSession.has(repoKey)) {
      decayedReposThisSession.add(repoKey);
      void runStaleDecaySweep(repoKey).catch(() => {});
    }
  } catch (err) {
    job.resolve({
      status: "failed",
      experiencesCreated: 0,
      skillsCreated: 0,
      rulesCreated: 0,
      reason: err instanceof Error ? err.message : String(err),
    });
  } finally {
    globalRunning = false;
    if (repoKey) activeRepoLocks.delete(repoKey);
    if (pendingQueue.length > 0) {
      void drainQueue();
    }
  }
}

function enqueueJob(
  session: ClaudeSession,
  triggerKind: "auto" | "manual",
  ignoreCursor?: boolean,
): Promise<DistillSessionResult> {
  return new Promise<DistillSessionResult>((resolve) => {
    // 同一 session 队列去重，保留最新快照
    const existingIdx = pendingQueue.findIndex((q) => q.session.id === session.id);
    if (existingIdx >= 0) {
      const prev = pendingQueue[existingIdx];
      prev.resolve({
        status: "skipped",
        experiencesCreated: 0,
        skillsCreated: 0,
        rulesCreated: 0,
        reason: "已合并到更新的蒸馏请求",
      });
      pendingQueue.splice(existingIdx, 1);
    }
    pendingQueue.push({ session, triggerKind, ignoreCursor, resolve });
    void drainQueue();
  });
}

/** 取消某会话尚未触发的防抖自动蒸馏（例如用户继续追问开启新一轮时）。 */
export function cancelPendingAutoDistillation(sessionId: string): void {
  const timer = debounceTimers.get(sessionId);
  if (timer !== undefined) {
    clearTimeout(timer);
    debounceTimers.delete(sessionId);
  }
}

export function pruneHarnessEvolutionSchedulerSessions(
  liveSessionIds: ReadonlySet<string>,
): boolean {
  let changed = false;
  for (const [sessionId, timer] of [...debounceTimers.entries()]) {
    if (!liveSessionIds.has(sessionId)) {
      clearTimeout(timer);
      debounceTimers.delete(sessionId);
      changed = true;
    }
  }
  return changed;
}

/** 结算会话注入归因（会话从 running 离开终态时立即执行，低开销纯 SQLite 写操作）。 */
export async function resolveAttributionOnSessionSettled(
  session: Pick<ClaudeSession, "id" | "repositoryPath" | "messages" | "executionEngine" | "status">,
): Promise<number> {
  const repoPath = session.repositoryPath.trim();
  if (!repoPath || !session.id.trim()) return 0;
  const digest = buildTrajectoryDigestFromSession({ session });
  const outcome: "helpful" | "harmful" | "neutral" =
    session.status === "error" || digest.verdict === "failure"
      ? "harmful"
      : digest.verdict === "success" || (session.status === "completed" && digest.assistantResolution.length > 0)
        ? "helpful"
        : "neutral";
  return resolveSessionAttribution(repoPath, session.id, outcome).catch(() => 0);
}

/**
 * 会话轮次结束后调用：
 * 1. 立即结算本次会话已注入资产的归因；
 * 2. 若仓库开启了「自动静默沉淀」，防抖 15 秒后排入后台只读蒸馏队列。
 */
export function onRepositorySessionTurnSettled(
  session: ClaudeSession,
  options?: { debounceMs?: number },
): void {
  if (!session.repositoryPath.trim() || session.isSide || session.groupExecution) {
    return;
  }
  void resolveAttributionOnSessionSettled(session);

  cancelPendingAutoDistillation(session.id);
  const debounceMs = options?.debounceMs ?? AUTO_DISTILL_DEBOUNCE_MS;

  const timer = setTimeout(() => {
    debounceTimers.delete(session.id);
    void (async () => {
      const settings = await loadHarnessEvolutionSettings().catch(() =>
        getCachedHarnessEvolutionSettings(),
      );
      const effective = resolveEffectiveRepoHarnessSettings(settings, session.repositoryPath);
      if (!effective.autoDistillEnabled) return;
      await enqueueJob(session, "auto", false);
    })();
  }, debounceMs);

  debounceTimers.set(session.id, timer);
}

/** 用户主动触发「沉淀本会话」（支持任意历史会话回溯，跳过自动开关与防抖）。 */
export function triggerManualSessionDistillation(
  session: ClaudeSession,
  options?: { ignoreCursor?: boolean },
): Promise<DistillSessionResult> {
  cancelPendingAutoDistillation(session.id);
  return enqueueJob(session, "manual", options?.ignoreCursor ?? true);
}
