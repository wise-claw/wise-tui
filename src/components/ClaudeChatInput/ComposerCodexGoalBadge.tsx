import { AimOutlined, CheckOutlined, DeleteOutlined, PauseOutlined, PlayCircleOutlined } from "@ant-design/icons";
import { Popover, message } from "antd";
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  clearCodexThreadGoal,
  getCodexThreadGoal,
  setCodexThreadGoal,
  type CodexThreadGoalTarget,
} from "../../services/codexRpc";
import {
  getCodexThreadGoalSnapshot,
  setCodexThreadGoalSnapshot,
  subscribeCodexThreadGoal,
} from "../../stores/codexThreadGoalStore";
import {
  codexGoalStatusLabel,
  formatCodexGoalDuration,
  formatCodexGoalTokens,
} from "../../utils/codexThreadGoal";
import "./CodexPermissionModeBadge.css";

/**
 * Codex Composer 底栏「持久目标」入口。
 * 目标权威状态在 app-server（thread_goals），这里只做投影与 thread/goal/* 操作。
 */
export function ComposerCodexGoalBadge({
  sessionId,
  threadId,
  projectPath,
  disabled = false,
  iconOnly = false,
  onResumeGoal,
}: {
  sessionId: string;
  /** 当前 Codex 线程 id；为空时后端会新建线程并回绑到本标签。 */
  threadId?: string | null;
  projectPath: string;
  disabled?: boolean;
  iconOnly?: boolean;
  /** 由 composer 注入：resume 需要开启新回合，不能只改 status。 */
  onResumeGoal?: (objective: string) => void | Promise<void>;
}): ReactNode {
  const goal = useSyncExternalStore(subscribeCodexThreadGoal, () =>
    getCodexThreadGoalSnapshot(sessionId),
  );
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const target = useMemo<CodexThreadGoalTarget>(
    () => ({ sessionId, threadId: threadId ?? null, projectPath }),
    [sessionId, threadId, projectPath],
  );

  const run = useCallback(
    async (action: () => Promise<void>, okText: string) => {
      setBusy(true);
      try {
        await action();
        message.success(okText);
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const patchStatus = useCallback(
    (status: "paused" | "active" | "complete", okText: string) =>
      run(async () => {
        const next = await setCodexThreadGoal(target, { status });
        setCodexThreadGoalSnapshot(sessionId, next);
      }, okText),
    [run, target, sessionId],
  );

  const label = goal ? `目标·${codexGoalStatusLabel(goal.status)}` : "目标";
  const blocked = disabled || busy || !projectPath.trim();

  // 展开时向 app-server 拉一次权威快照：重启/换线程后本地投影可能为空或过期。
  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      if (!next || busy || !threadId?.trim()) return;
      void getCodexThreadGoal(target)
        .then((fresh) => setCodexThreadGoalSnapshot(sessionId, fresh))
        .catch(() => {});
    },
    [busy, threadId, target, sessionId],
  );

  return (
    <Popover
      trigger="click"
      placement="topLeft"
      open={open}
      onOpenChange={handleOpenChange}
      arrow={false}
      overlayClassName="app-codex-permission-mode-popover app-composer-reasoning-popover"
      content={
        <div className="app-codex-permission-mode-menu" role="menu" aria-label="Codex 持久目标">
          <div className="app-codex-permission-mode-menu__header">Codex 持久目标</div>
          {goal ? (
            <>
              <div className="app-codex-permission-mode-menu__item" role="none">
                <span className="app-codex-permission-mode-menu__text">
                  <span className="app-codex-permission-mode-menu__label">{goal.objective}</span>
                  <span className="app-codex-permission-mode-menu__hint">
                    {codexGoalStatusLabel(goal.status)} · {formatCodexGoalTokens(goal)} · 用时{" "}
                    {formatCodexGoalDuration(goal.timeUsedSeconds)}
                  </span>
                </span>
              </div>
              <button
                type="button"
                role="menuitem"
                className="app-codex-permission-mode-menu__item"
                disabled={blocked}
                onClick={() => {
                  if (goal.status !== "paused") {
                    void patchStatus("paused", "已暂停目标");
                    return;
                  }
                  if (!onResumeGoal) {
                    void patchStatus("active", "已继续目标");
                    return;
                  }
                  void run(async () => {
                    await onResumeGoal(goal.objective);
                  }, "已继续目标");
                }}
              >
                <span className="app-codex-permission-mode-menu__icon">
                  {goal.status === "paused" ? <PlayCircleOutlined /> : <PauseOutlined />}
                </span>
                <span className="app-codex-permission-mode-menu__text">
                  <span className="app-codex-permission-mode-menu__label">
                    {goal.status === "paused" ? "继续目标" : "暂停目标"}
                  </span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="app-codex-permission-mode-menu__item"
                disabled={blocked || goal.status === "complete"}
                onClick={() => void patchStatus("complete", "已标记目标完成")}
              >
                <span className="app-codex-permission-mode-menu__icon">
                  <CheckOutlined />
                </span>
                <span className="app-codex-permission-mode-menu__text">
                  <span className="app-codex-permission-mode-menu__label">标记完成</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="app-codex-permission-mode-menu__item"
                disabled={blocked}
                onClick={() =>
                  void run(async () => {
                    await clearCodexThreadGoal(target);
                    setCodexThreadGoalSnapshot(sessionId, null);
                  }, "已清除目标")
                }
              >
                <span className="app-codex-permission-mode-menu__icon">
                  <DeleteOutlined />
                </span>
                <span className="app-codex-permission-mode-menu__text">
                  <span className="app-codex-permission-mode-menu__label">清除目标</span>
                  <span className="app-codex-permission-mode-menu__hint">
                    停止跨轮次推进，保留会话历史
                  </span>
                </span>
              </button>
            </>
          ) : (
            <div className="app-codex-permission-mode-menu__item" role="none">
              <span className="app-codex-permission-mode-menu__text">
                <span className="app-codex-permission-mode-menu__label">尚未设置持久目标</span>
                <span className="app-codex-permission-mode-menu__hint">
                  在输入框发送 /goal &lt;目标文本&gt;，助手会跨轮次持续推进直到完成。
                </span>
              </span>
            </div>
          )}
        </div>
      }
    >
      <button
        type="button"
        className={`app-codex-permission-mode-pill${
          iconOnly ? " app-codex-permission-mode-pill--icon-only" : ""
        }`}
        data-codex-goal-status={goal?.status ?? "none"}
        aria-label={goal ? `Codex 持久目标：${goal.objective}` : "Codex 持久目标：未设置"}
        title={goal ? `Codex 持久目标：${goal.objective}` : "Codex 持久目标：未设置（/goal <目标文本>）"}
        disabled={disabled}
      >
        <AimOutlined />
        {iconOnly ? null : <span className="app-codex-permission-mode-pill__label">{label}</span>}
      </button>
    </Popover>
  );
}
