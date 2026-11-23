import {
  CopyOutlined,
  DownOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SwapOutlined,
  UpOutlined,
} from "@ant-design/icons";
import { message } from "antd";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import {
  SESSION_EXECUTION_ENGINE_LABELS,
  type SessionExecutionEngine,
} from "../../constants/sessionExecutionEngine";
import { dispatchApplyComposerCommonPhrase } from "../../constants/composerCommonPhraseEvents";
import { focusComposerEditorForSession } from "../../services/globalScreenshotHotkey";
import { resolveSessionErrorText } from "../../stores/sessionExecutionErrorLogStore";
import type { ClaudeSession } from "../../types";
import {
  isCompactNoticeSystemText,
  isSystemMessageDisplayNoiseText,
  isToolOnlyUserMessage,
  userMessagePlainTextForDisplay,
} from "../../utils/claudeChatMessageDisplay";
import { formatSessionTurnElapsed } from "../../utils/sessionTurnTiming";
import "./SessionFailureRecoveryCard.css";

const SUMMARY_MAX_CHARS = 180;
const FALLBACK_DIAGNOSIS =
  "本轮执行异常中断，未返回有效回复。常见原因：当前模型不可用、登录态过期或本地执行引擎启动失败。";

export interface SessionFailureSummary {
  hasExplicitError: boolean;
  summaryText: string;
  detailText: string | null;
  rawErrorText: string;
  lastUserPrompt: string;
}

export function resolveLastUserPromptForRetry(session: ClaudeSession): string {
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const msg = session.messages[i]!;
    if (msg.role !== "user" || isToolOnlyUserMessage(msg)) continue;
    const text = userMessagePlainTextForDisplay(msg).trim();
    if (text) return text;
  }
  return "";
}

const ERROR_TEXT_LIKE = /错误|失败|异常|超时|拒绝|中断|error|failed|failure|timeout|expired|unauthorized|forbidden/i;

function resolveRawSessionErrorText(session: ClaudeSession): string {
  let fallback = "";
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const msg = session.messages[i]!;
    if (msg.role === "user") continue;
    const fromParts =
      msg.role === "assistant"
        ? msg.parts
            ?.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("\n")
        : "";
    const raw = (fromParts?.trim() || msg.content || "").trim();
    if (!raw) continue;
    const normalized = raw.replace(/\s+/g, " ").trim();
    if (isSystemMessageDisplayNoiseText(normalized) || isCompactNoticeSystemText(normalized)) continue;
    if (ERROR_TEXT_LIKE.test(raw)) return raw;
    if (!fallback) fallback = raw;
  }
  return fallback || resolveSessionErrorText(session).trim();
}

export function resolveSessionFailureSummary(session: ClaudeSession): SessionFailureSummary {
  const rawErrorText = resolveRawSessionErrorText(session);
  const lastUserPrompt = resolveLastUserPromptForRetry(session);

  if (!rawErrorText) {
    return {
      hasExplicitError: false,
      summaryText: FALLBACK_DIAGNOSIS,
      detailText: null,
      rawErrorText: "",
      lastUserPrompt,
    };
  }

  const singleLine = rawErrorText.replace(/\s+/g, " ").trim();
  const truncated = singleLine.length > SUMMARY_MAX_CHARS || rawErrorText.includes("\n");
  const summaryText =
    singleLine.length > SUMMARY_MAX_CHARS
      ? `${singleLine.slice(0, SUMMARY_MAX_CHARS)}…`
      : singleLine;

  return {
    hasExplicitError: true,
    summaryText,
    detailText: truncated ? rawErrorText : null,
    rawErrorText,
    lastUserPrompt,
  };
}

export interface SessionFailureRecoveryCardProps {
  session: ClaudeSession;
  sessionExecutionEngine: SessionExecutionEngine;
  onReplayUserMessage?: (prompt: string) => void;
  onCreateNewSession?: () => void;
  onSwitchModel?: () => void;
}

export const SessionFailureRecoveryCard = memo(function SessionFailureRecoveryCard({
  session,
  sessionExecutionEngine,
  onReplayUserMessage,
  onCreateNewSession,
  onSwitchModel,
}: SessionFailureRecoveryCardProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [detailExpanded, setDetailExpanded] = useState(false);

  const summary = useMemo(() => resolveSessionFailureSummary(session), [session]);

  const elapsedLabel = useMemo(() => {
    const timing = session.turnTiming;
    if (!timing || timing.completedAt === null) return null;
    const elapsed = Math.max(0, timing.completedAt - timing.startedAt);
    return formatSessionTurnElapsed(elapsed);
  }, [session.turnTiming]);

  const handleRetry = useCallback(() => {
    if (!summary.lastUserPrompt || !onReplayUserMessage) return;
    onReplayUserMessage(summary.lastUserPrompt);
  }, [onReplayUserMessage, summary.lastUserPrompt]);

  const handleEditAndResend = useCallback(() => {
    if (!summary.lastUserPrompt) return;
    dispatchApplyComposerCommonPhrase(session.id, {
      id: "failure-recovery-edit-resend",
      title: "编辑并重发",
      text: summary.lastUserPrompt,
      action: "insert",
    });
    focusComposerEditorForSession(session.id);
  }, [session.id, summary.lastUserPrompt]);

  const handleSwitchModel = useCallback(() => {
    if (onSwitchModel) {
      onSwitchModel();
      return;
    }
    const pane = cardRef.current?.closest(".app-claude-chat");
    const trigger = pane?.querySelector<HTMLButtonElement>(
      ".app-composer-model-picker__trigger-wrap button, .app-composer-model-picker button",
    );
    if (trigger && !trigger.disabled) {
      trigger.click();
      return;
    }
    focusComposerEditorForSession(session.id);
  }, [onSwitchModel, session.id]);

  const handleCopyError = useCallback(() => {
    const payload = summary.rawErrorText || summary.summaryText;
    if (!payload) return;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(payload)
        .then(() => {
          message.success("已复制错误信息");
        })
        .catch(() => {
          message.warning("复制失败，请手动选中复制");
        });
    }
  }, [summary.rawErrorText, summary.summaryText]);

  if (session.status !== "error") return null;

  const engineMeta = SESSION_EXECUTION_ENGINE_LABELS[sessionExecutionEngine];
  const engineLabel = engineMeta?.short ?? engineMeta?.title ?? sessionExecutionEngine;

  return (
    <div
      ref={cardRef}
      className="app-session-failure-card"
      role="alert"
      aria-live="polite"
      data-testid="session-failure-recovery-card"
    >
      <div className="app-session-failure-card__head">
        <span className="app-session-failure-card__title">
          <ExclamationCircleOutlined className="app-session-failure-card__icon" aria-hidden />
          <span>本轮执行失败</span>
        </span>
        <span className="app-session-failure-card__meta">
          <span className="app-session-failure-card__badge">{engineLabel}</span>
          {elapsedLabel ? (
            <span className="app-session-failure-card__elapsed">耗时 {elapsedLabel}</span>
          ) : null}
        </span>
      </div>

      <p className="app-session-failure-card__summary">{summary.summaryText}</p>

      {summary.detailText && detailExpanded ? (
        <pre className="app-session-failure-card__detail">{summary.detailText}</pre>
      ) : null}

      <div className="app-session-failure-card__actions">
        {summary.lastUserPrompt && onReplayUserMessage ? (
          <button
            type="button"
            className="app-session-failure-card__btn app-session-failure-card__btn--primary"
            onClick={handleRetry}
          >
            <ReloadOutlined aria-hidden />
            <span>重试上一条</span>
          </button>
        ) : null}
        {summary.lastUserPrompt ? (
          <button
            type="button"
            className="app-session-failure-card__btn"
            onClick={handleEditAndResend}
          >
            <EditOutlined aria-hidden />
            <span>编辑并重发</span>
          </button>
        ) : null}
        <button
          type="button"
          className="app-session-failure-card__btn"
          onClick={handleSwitchModel}
        >
          <SwapOutlined aria-hidden />
          <span>切换模型</span>
        </button>
        {onCreateNewSession ? (
          <button
            type="button"
            className="app-session-failure-card__btn app-session-failure-card__btn--subtle"
            onClick={onCreateNewSession}
          >
            <PlusOutlined aria-hidden />
            <span>新建会话</span>
          </button>
        ) : null}
        <span className="app-session-failure-card__trailing">
          {summary.detailText ? (
            <button
              type="button"
              className="app-session-failure-card__link"
              aria-expanded={detailExpanded}
              onClick={() => setDetailExpanded((prev) => !prev)}
            >
              {detailExpanded ? <UpOutlined aria-hidden /> : <DownOutlined aria-hidden />}
              <span>{detailExpanded ? "收起详情" : "展开详情"}</span>
            </button>
          ) : null}
          {summary.hasExplicitError ? (
            <button
              type="button"
              className="app-session-failure-card__link"
              title="复制完整错误信息"
              onClick={handleCopyError}
            >
              <CopyOutlined aria-hidden />
              <span>复制错误</span>
            </button>
          ) : null}
        </span>
      </div>
    </div>
  );
});
