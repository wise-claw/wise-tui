import { useEffect, useSyncExternalStore } from "react";
import type { BotRosterItem } from "../types/collaboration";
import { listBotRoster } from "../services/collaboration/botWorkbench";
import { onCollabChanged } from "../services/collaboration/ipc";

export interface BotActivityBadgeSnapshot {
  pendingApprovals: number;
  runningBgTasks: number;
  runningTasks: number;
  unreadBots: number;
}

const EMPTY_SNAPSHOT: BotActivityBadgeSnapshot = {
  pendingApprovals: 0,
  runningBgTasks: 0,
  runningTasks: 0,
  unreadBots: 0,
};

let snapshot: BotActivityBadgeSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();
let subscriberCount = 0;
let unlistenCollab: (() => void) | undefined;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let inFlight = false;

function emit(next: BotActivityBadgeSnapshot) {
  if (
    next.pendingApprovals === snapshot.pendingApprovals &&
    next.runningBgTasks === snapshot.runningBgTasks &&
    next.runningTasks === snapshot.runningTasks &&
    next.unreadBots === snapshot.unreadBots
  ) {
    return;
  }
  snapshot = next;
  listeners.forEach((fn) => fn());
}

export function computeBotActivityBadge(items: readonly BotRosterItem[]): BotActivityBadgeSnapshot {
  let pendingApprovals = 0;
  let runningBgTasks = 0;
  let runningTasks = 0;
  let unreadBots = 0;
  for (const item of items) {
    pendingApprovals += Math.max(0, item.pendingApprovalCount || 0);
    runningBgTasks += Math.max(0, item.runningBgTaskCount || 0);
    runningTasks += Math.max(0, item.runningTaskCount || 0);
    if (item.hasUnread) unreadBots += 1;
  }
  return { pendingApprovals, runningBgTasks, runningTasks, unreadBots };
}

export function syncBotActivityBadgeFromRoster(items: readonly BotRosterItem[]) {
  emit(computeBotActivityBadge(items));
}

export async function refreshBotActivityBadge(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const items = await listBotRoster(false);
    emit(computeBotActivityBadge(items));
  } catch {
    // Non-fatal in non-Tauri / test environments
  } finally {
    inFlight = false;
  }
}

function scheduleRefresh() {
  if (refreshTimer !== undefined) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void refreshBotActivityBadge();
  }, 400);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): BotActivityBadgeSnapshot {
  return snapshot;
}

export function useBotActivityBadge(): BotActivityBadgeSnapshot {
  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    subscriberCount += 1;
    if (subscriberCount === 1) {
      void refreshBotActivityBadge();
      let cancelled = false;
      void onCollabChanged(() => scheduleRefresh())
        .then((off) => {
          if (cancelled) off();
          else unlistenCollab = off;
        })
        .catch(() => {});
      return () => {
        cancelled = true;
        subscriberCount = Math.max(0, subscriberCount - 1);
        if (subscriberCount === 0) {
          if (refreshTimer !== undefined) {
            clearTimeout(refreshTimer);
            refreshTimer = undefined;
          }
          unlistenCollab?.();
          unlistenCollab = undefined;
        }
      };
    }
    return () => {
      subscriberCount = Math.max(0, subscriberCount - 1);
    };
  }, []);

  return value;
}
