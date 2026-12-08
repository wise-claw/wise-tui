import { CheckCircleOutlined, CloseOutlined, FolderOutlined, SettingOutlined } from "@ant-design/icons";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { Repository } from "../../types";
import { engineDisplayBadge } from "./botWorkbenchHelpers";
import { getOfferedExecutionEngines } from "./botChatConfigCommand";

export interface BotChatConfigNotice {
  id: string;
  userPrompt: string;
  createdAt: number;
  appliedLines: string[];
  hint?: string;
  showEnginePicker?: boolean;
  engineTargetAgentIds?: string[];
  engineTargetLabel?: string;
  showRepoPicker?: boolean;
  repoCandidates?: Repository[];
  unbindRepoLabel?: string;
}

export interface BotChatConfigNoticeCardProps {
  notice: BotChatConfigNotice;
  currentEngineId?: string | null;
  currentRepositoryId?: number | null;
  availableEngines?: readonly string[];
  repositories: readonly Repository[];
  busy?: boolean;
  onPickEngine?: (engineId: SessionExecutionEngine, notice: BotChatConfigNotice) => void;
  onPickRepository?: (repositoryId: number | null, notice: BotChatConfigNotice) => void;
  onDismiss?: (noticeId: string) => void;
}

export function BotChatConfigNoticeCard({
  notice,
  currentEngineId,
  currentRepositoryId,
  availableEngines,
  repositories,
  busy = false,
  onPickEngine,
  onPickRepository,
  onDismiss,
}: BotChatConfigNoticeCardProps) {
  const engines = getOfferedExecutionEngines(availableEngines);
  const repoOptions =
    notice.repoCandidates && notice.repoCandidates.length > 0
      ? notice.repoCandidates
      : repositories;
  const unbindLabel = notice.unbindRepoLabel || "独立工作区";
  const normalizedCurrentEngine = currentEngineId
    ? engineDisplayBadge(currentEngineId).label
    : null;

  return (
    <div className="bot-chat-config-turn" role="status" aria-live="polite">
      <div className="bot-chat-config-turn__user">{notice.userPrompt}</div>
      <div className="bot-chat-config-card">
        <div className="bot-chat-config-card__head">
          <span className="bot-chat-config-card__title">
            <SettingOutlined />
            <span>对话配置调整</span>
          </span>
          {onDismiss && (
            <button
              type="button"
              className="bot-chat-config-card__dismiss"
              aria-label="关闭配置提示"
              onClick={() => onDismiss(notice.id)}
            >
              <CloseOutlined />
            </button>
          )}
        </div>

        {notice.appliedLines.length > 0 && (
          <ul className="bot-chat-config-card__applied">
            {notice.appliedLines.map((line, idx) => (
              <li key={idx}>
                <CheckCircleOutlined className="bot-chat-config-card__check" />
                <span>{line}</span>
              </li>
            ))}
          </ul>
        )}

        {notice.hint && <div className="bot-chat-config-card__hint">{notice.hint}</div>}

        {notice.showEnginePicker && onPickEngine && (
          <div className="bot-chat-config-card__picker">
            <div className="bot-chat-config-card__picker-label">
              选择执行环境{notice.engineTargetLabel ? `（${notice.engineTargetLabel}）` : ""}
            </div>
            <div className="bot-chat-config-card__options">
              {engines.map((engineId) => {
                const badge = engineDisplayBadge(engineId);
                const isActive =
                  normalizedCurrentEngine != null && normalizedCurrentEngine === badge.label;
                return (
                  <button
                    key={engineId}
                    type="button"
                    disabled={busy}
                    className={`bot-chat-config-card__option${isActive ? " bot-chat-config-card__option--active" : ""}`}
                    onClick={() => onPickEngine(engineId, notice)}
                  >
                    <span
                      className="bot-roster-row__engine-dot"
                      style={{ backgroundColor: badge.color }}
                      aria-hidden
                    />
                    <span>{badge.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {notice.showRepoPicker && onPickRepository && (
          <div className="bot-chat-config-card__picker">
            <div className="bot-chat-config-card__picker-label">选择作用仓库目录</div>
            <div className="bot-chat-config-card__options">
              <button
                type="button"
                disabled={busy}
                className={`bot-chat-config-card__option${currentRepositoryId == null ? " bot-chat-config-card__option--active" : ""}`}
                onClick={() => onPickRepository(null, notice)}
              >
                <span>{unbindLabel}</span>
              </button>
              {repoOptions.map((repo) => {
                const label = repo.displayName?.trim() || repo.name;
                const isActive = currentRepositoryId === repo.id;
                return (
                  <button
                    key={repo.id}
                    type="button"
                    disabled={busy}
                    title={repo.path}
                    className={`bot-chat-config-card__option${isActive ? " bot-chat-config-card__option--active" : ""}`}
                    onClick={() => onPickRepository(repo.id, notice)}
                  >
                    <FolderOutlined />
                    <span>{label}</span>
                  </button>
                );
              })}
              {repoOptions.length === 0 && (
                <span className="bot-chat-config-card__empty">当前暂无已添加的本地仓库</span>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
