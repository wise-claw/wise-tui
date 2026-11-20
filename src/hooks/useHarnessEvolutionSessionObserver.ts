import { useEffect, useRef } from "react";
import type { ClaudeSession } from "../types";
import {
  cancelPendingAutoDistillation,
  onRepositorySessionTurnSettled,
} from "../services/harnessEvolutionScheduler";

const SETTLED_STATUSES = new Set<ClaudeSession["status"]>(["completed", "idle", "error"]);

/**
 * 监听仓库主会话状态跃迁：
 * - `running -> completed | idle | error`：立即结算注入归因，并在仓库启用自动沉淀时防抖 15s 后触发后台静默蒸馏；
 * - 任意 -> `running`：取消尚未触发的防抖计时器，避免打断多轮连续排障。
 */
export function useHarnessEvolutionSessionObserver(sessions: readonly ClaudeSession[]): void {
  const prevStatusByIdRef = useRef<Map<string, ClaudeSession["status"]>>(new Map());

  useEffect(() => {
    const prevMap = prevStatusByIdRef.current;
    const liveIds = new Set<string>();

    for (const session of sessions) {
      liveIds.add(session.id);
      const prev = prevMap.get(session.id);
      if (prev !== session.status) {
        if (session.status === "running" || session.status === "connecting") {
          cancelPendingAutoDistillation(session.id);
        } else if (prev === "running" && SETTLED_STATUSES.has(session.status)) {
          onRepositorySessionTurnSettled(session);
        }
        prevMap.set(session.id, session.status);
      }
    }

    for (const oldId of [...prevMap.keys()]) {
      if (!liveIds.has(oldId)) {
        cancelPendingAutoDistillation(oldId);
        prevMap.delete(oldId);
      }
    }
  }, [sessions]);
}
