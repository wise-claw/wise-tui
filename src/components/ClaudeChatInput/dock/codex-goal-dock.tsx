import { Button, message, Tag } from "antd";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  clearCodexThreadGoal,
  getCodexThreadGoal,
  setCodexThreadGoal,
  type CodexThreadGoalStatus,
} from "../../../services/codexRpc";
import {
  getCodexThreadGoalSnapshot,
  hasHydratedCodexGoal,
  markCodexGoalHydrated,
  setCodexThreadGoalSnapshot,
  subscribeCodexThreadGoal,
} from "../../../stores/codexThreadGoalStore";
import {
  codexGoalStatusLabel,
  formatCodexGoalDuration,
  formatCodexGoalTokens,
  isCodexGoalAdvancing,
} from "../../../utils/codexThreadGoal";

interface CodexGoalDockProps {
  sessionId: string;
  threadId?: string | null;
  repositoryPath: string;
  sessionBusy: boolean;
  onResumeGoal: (objective: string, displayPrompt?: string) => void | Promise<void>;
}

function statusTagColor(status: CodexThreadGoalStatus): string {
  switch (status) {
    case "active":
      return "processing";
    case "paused":
      return "warning";
    case "blocked":
    case "usageLimited":
    case "budgetLimited":
      return "error";
    case "complete":
      return "success";
    default:
      return "default";
  }
}

/**
 * Codex 持久目标状态栏：对齐 Codex TUI / App 的目标条，展示目标正文、状态、token/用时
 * 及一键暂停 / 继续 / 完成 / 清除控制。
 */
export function CodexGoalDock({
  sessionId,
  threadId,
  repositoryPath,
  sessionBusy,
  onResumeGoal,
}: CodexGoalDockProps) {
  const goal = useSyncExternalStore(
    subscribeCodexThreadGoal,
    useCallback(() => getCodexThreadGoalSnapshot(sessionId), [sessionId]),
    () => null,
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // 打开/切回已有 Codex 线程时，静默向 app-server 同步一次持久目标快照，避免切标签后状态栏丢失。
  useEffect(() => {
    const tid = threadId?.trim() || "";
    const repo = repositoryPath.trim();
    if (!tid || !repo || sessionBusy) return;
    const previous = getCodexThreadGoalSnapshot(sessionId);
    if (previous?.threadId === tid) return;
    if (hasHydratedCodexGoal(sessionId, tid)) return;
    let cancelled = false;
    void getCodexThreadGoal({ sessionId, threadId: tid, projectPath: repo })
      .then((fetched) => {
        if (cancelled) return;
        markCodexGoalHydrated(sessionId, tid);
        if (getCodexThreadGoalSnapshot(sessionId) === previous) {
          setCodexThreadGoalSnapshot(sessionId, fetched);
        }
      })
      .catch(() => {
        /* 静默兜底：历史线程未建目标或 app-server 暂不可用时不打扰会话 */
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, threadId, repositoryPath, sessionBusy]);

  if (!goal || (threadId?.trim() && goal.threadId !== threadId.trim())) return null;

  const target = {
    sessionId,
    threadId: threadId?.trim() || goal.threadId || null,
    projectPath: repositoryPath.trim(),
  };
  const advancing = isCodexGoalAdvancing(goal.status, sessionBusy);
  const completed = goal.status === "complete";

  const runAction = async (kind: "pause" | "resume" | "complete" | "clear") => {
    if (busyAction) return;
    setBusyAction(kind);
    try {
      if (kind === "clear") {
        await clearCodexThreadGoal(target);
        setCodexThreadGoalSnapshot(sessionId, null);
        return;
      }
      if (kind === "resume") {
        if (sessionBusy) {
          const updated = await setCodexThreadGoal(target, { status: "active" });
          setCodexThreadGoalSnapshot(sessionId, updated);
        } else {
          await onResumeGoal(goal.objective, "/goal resume");
        }
        return;
      }
      const updated = await setCodexThreadGoal(target, {
        status: kind === "pause" ? "paused" : "complete",
      });
      setCodexThreadGoalSnapshot(sessionId, updated);
    } catch (error) {
      message.error(error instanceof Error ? error.message : "目标操作失败");
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      className="app-claude-dock app-claude-dock--codex-goal"
      data-codex-goal-status={goal.status}
    >
      <div className="app-claude-dock--codex-goal__main">
        <Tag
          color={goal.status === "active" && !advancing ? "warning" : statusTagColor(goal.status)}
          className="app-claude-dock--codex-goal__tag"
        >
          目标 · {codexGoalStatusLabel(goal.status, sessionBusy)}
        </Tag>
        <span
          className="app-claude-dock--codex-goal__objective"
          title={goal.objective}
        >
          {goal.objective}
        </span>
      </div>
      <div className="app-claude-dock--codex-goal__meta">
        <span className="app-claude-dock--codex-goal__stats">
          {formatCodexGoalTokens(goal)} · {formatCodexGoalDuration(goal.timeUsedSeconds)}
        </span>
        <span className="app-claude-dock--codex-goal__actions">
          {goal.status === "active" ? (
            <Button
              size="small"
              type="text"
              loading={busyAction === "pause"}
              disabled={busyAction !== null}
              onClick={() => void runAction("pause")}
            >
              暂停
            </Button>
          ) : null}
          {!advancing && !completed ? (
            <Button
              size="small"
              type="text"
              loading={busyAction === "resume"}
              disabled={busyAction !== null}
              onClick={() => void runAction("resume")}
            >
              继续
            </Button>
          ) : null}
          {!completed ? (
            <Button
              size="small"
              type="text"
              loading={busyAction === "complete"}
              disabled={busyAction !== null}
              onClick={() => void runAction("complete")}
            >
              完成
            </Button>
          ) : null}
          <Button
            size="small"
            type="text"
            danger
            loading={busyAction === "clear"}
            disabled={busyAction !== null}
            onClick={() => void runAction("clear")}
          >
            清除
          </Button>
        </span>
      </div>
    </div>
  );
}
