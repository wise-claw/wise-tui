import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  Alert,
  App as AntApp,
  Badge,
  Button,
  Dropdown,
  Empty,
  Popover,
  Radio,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  CheckOutlined,
  ClearOutlined,
  CloseOutlined,
  CrownOutlined,
  DeleteOutlined,
  DownOutlined,
  EyeOutlined,
  FolderOutlined,
  GlobalOutlined,
  InboxOutlined,
  LoadingOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MoreOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PushpinFilled,
  PushpinOutlined,
  ReloadOutlined,
  RightOutlined,
  SettingOutlined,
  ThunderboltOutlined,
  UserAddOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import type { ClaudeSession, Repository } from "../../types";
import type {
  BotRosterItem,
  CollabAgentGroup,
  CollabAgentSummary,
  CollabGroupMessage as GroupMessage,
  CollabGroupOrgMode,
  CollabGroupRun,
} from "../../types/collaboration";
import {
  archiveCollabGroup,
  buildGlobalBotAgentConfig,
  clearCollabGroupMessages,
  controlCollabGroup,
  controlCollabGroupTask,
  createCollabAgent,
  dispatchComposerToCollabAgent,
  ensureRepositoryProject,
  findGlobalBotTemplate,
  formatCollabError,
  getCollabAgent,
  getCollabCapabilityMatrix,
  GLOBAL_BOT_TEMPLATES,
  groupMemberState,
  hydrateCollabAutomationSettings,
  listCollabAgents,
  newCollabRequestId,
  publishCollabAgent,
  sendCollabGroupMessage,
  setCollabAgentStatus,
  setCollabGroupMember,
  updateBotRosterPrefs,
  updateCollabAgent,
  updateCollabGroup,
  useCollabAutomationSettings,
  type GlobalBotTemplate,
} from "../../services/collaboration";
import { listProjects } from "../../services/projectState";
import { saveAgentAutomation } from "../../services/collaboration/agentAutomations";
import { decideGroupComposerIntent } from "../../services/collaboration/groupComposerIntent";
import { hydrateAutomationPause, useAutomationPause } from "../../services/automationPauseStore";
import { useClaudeSessionLiveSnapshot } from "../../stores/claudeSessionsLiveStore";
import { useGroupHistory } from "../Collaboration/groups/useGroupHistory";
import { CollabGroupComposer } from "../Collaboration/groups/CollabGroupComposer";
import { CollabGroupSettings } from "../Collaboration/groups/CollabGroupSettings";
import { CollabMemberExecution } from "../Collaboration/groups/CollabMemberExecution";
import { Markdown } from "../ClaudeSessions/Markdown";
import { UserMessageDisplayBody } from "../ClaudeSessions/UserMessageDisplayBody";
import { ChatMessageCopyButton } from "../ClaudeSessions/ChatMessageCopyButton";
import { BotAvatar } from "./BotAvatar";
import { engineDisplayBadge } from "./botWorkbenchHelpers";
import { splitLeadingProcessNarration } from "./botTeamMessageDisplay";
import {
  BotChatConfigNoticeCard,
  type BotChatConfigNotice,
} from "./BotChatConfigNoticeCard";
import { parseBotChatConfigCommand } from "./botChatConfigCommand";
import {
  canonicalExecutionEngineId,
  type SessionExecutionEngine,
} from "../../constants/sessionExecutionEngine";
import { WindowChromeDragUnderlay } from "../shared/WindowChromeDragUnderlay";
import { resetOverlayDragCursorOnInteractiveHover } from "../../services/windowChromeDrag";
import "../ClaudeSessions/index.css";

export interface BotTeamStageProps {
  group: CollabAgentGroup;
  roster: BotRosterItem[];
  allAgents: CollabAgentSummary[];
  repositories: Repository[];
  rosterOpen: boolean;
  onToggleRoster: () => void;
  onOpenBot: (agentId: string) => void;
  onConfigureBot: (agentId: string) => void;
  onTeamsChanged: () => void;
  onTeamArchived: (groupId: string) => void;
}

function isCliAuthNotice(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 180 || trimmed.split("\n").length > 3) return false;
  const lower = trimmed.toLowerCase();
  return (
    (lower.includes("not logged in") && (lower.includes("/login") || lower.includes("login"))) ||
    lower.startsWith("please run /login") ||
    lower.startsWith("invalid api key")
  );
}

function formatRunFailureReason(raw: string | null): {
  short: string;
  hint: string | null;
} {
  const text = (raw ?? "").trim();
  if (!text) {
    return { short: "执行异常中断", hint: null };
  }
  if (
    text.includes("尚未登录") ||
    text.toLowerCase().includes("not logged in") ||
    text.toLowerCase().includes("/login")
  ) {
    return {
      short: "执行引擎尚未登录",
      hint: "所选执行引擎尚未完成登录，可点击成员右侧「配置」切换已登录引擎，或先完成对应 CLI 登录再重试。",
    };
  }
  if (
    text.includes("未通过 wise-collab result 提交结构化结果") ||
    text.includes("未返回内容")
  ) {
    return {
      short: "会话结束但未返回有效输出",
      hint: "常见原因：成员引擎尚未登录或进程提前退出。建议点击「查看执行」查看日志，或点「配置」切换可用引擎后重试。",
    };
  }
  return { short: text, hint: null };
}

function resolveMemberLead(group: CollabAgentGroup): CollabAgentGroup["members"][number] | null {
  if (group.orgMode !== "lead") return null;
  if (group.leadAgentId) {
    const matched = group.members.find((m) => m.agentId === group.leadAgentId);
    if (matched) return matched;
  }
  return group.members[0] ?? null;
}

function formatElapsedDuration(startedAt: number | null | undefined, nowMs: number): string | null {
  if (!startedAt || startedAt <= 0) return null;
  const seconds = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  if (seconds < 1) return null;
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function shortenOneLine(raw: string, maxChars = 72): string {
  const line = raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .pop();
  if (!line) return "";
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

function summarizeToolArg(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  for (const key of ["command", "file_path", "path", "pattern", "query", "url", "description"]) {
    const v = input[key];
    if (typeof v === "string" && v.trim()) {
      const s = v.trim().replace(/\s+/g, " ");
      return s.length > 42 ? `${s.slice(0, 41)}…` : s;
    }
  }
  return "";
}

function summarizeLiveExecution(session: ClaudeSession | null | undefined): string | null {
  if (!session) return null;
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const msg = session.messages[i];
    if (msg.role === "user") break;
    const parts = msg.parts ?? [];
    for (let j = parts.length - 1; j >= 0; j -= 1) {
      const part = parts[j];
      if (part.type === "tool_use" && (part.status === "running" || part.status === "pending")) {
        const arg = summarizeToolArg(part.input);
        return arg ? `正在调用 ${part.name} · ${arg}` : `正在调用 ${part.name}…`;
      }
    }
    for (let j = parts.length - 1; j >= 0; j -= 1) {
      const part = parts[j];
      if (part.type === "text" && part.text.trim()) {
        const snippet = shortenOneLine(part.text, 72);
        if (snippet) return snippet;
      }
      if (part.type === "tool_use") {
        const arg = summarizeToolArg(part.input);
        const prefix = part.status === "error" ? "工具报错" : "已执行";
        return arg ? `${prefix} ${part.name} · ${arg}` : `${prefix} ${part.name}`;
      }
      if (part.type === "reasoning" && part.text.trim()) {
        const snippet = shortenOneLine(part.text, 64);
        if (snippet) return `思考中 · ${snippet}`;
      }
    }
    if (msg.content.trim()) {
      const snippet = shortenOneLine(msg.content, 72);
      if (snippet) return snippet;
    }
  }
  if (session.status === "connecting") return "正在连接执行引擎…";
  if (session.status === "running") return "会话已启动，等待模型输出…";
  return null;
}

function hasIsolationBlocker(blockers: string[]): boolean {
  return blockers.some(
    (b) =>
      b.includes("无法通过独立指令通道挂载") ||
      b.includes("无法落实记忆隔离") ||
      b.includes("无法关闭隐式 MCP 继承") ||
      b.includes("无法独立挂载技能"),
  );
}

interface TeamRunItemProps {
  run: CollabGroupRun;
  member: CollabAgentGroup["members"][number] | undefined;
  rosterItem: BotRosterItem | undefined;
  state: string;
  activeRun: boolean;
  isLead: boolean;
  accentColor: string;
  busy: string | null;
  onInspectSession: (sessionId: string) => void;
  onConfigureBot: (agentId: string) => void;
  onRelaxIsolation: (agentId: string, agentName: string) => void;
  onControlTask: (task: CollabGroupRun, cancel: boolean) => void;
}

const TeamRunItem = memo(function TeamRunItem({
  run,
  member,
  rosterItem,
  state,
  activeRun,
  isLead,
  accentColor,
  busy,
  onInspectSession,
  onConfigureBot,
  onRelaxIsolation,
  onControlTask,
}: TeamRunItemProps) {
  const [expanded, setExpanded] = useState(false);
  const liveSession = useClaudeSessionLiveSnapshot(run.sessionId ?? "");

  const isQueuedState =
    state === "ready" || state === "waiting_dependencies" || state === "waiting_change";
  const blockers = useMemo(() => {
    if (!isQueuedState) return [];
    if (run.blockers && run.blockers.length > 0) return run.blockers;
    if (member?.blockReasons && member.blockReasons.length > 0) return member.blockReasons;
    return [];
  }, [isQueuedState, member?.blockReasons, run.blockers]);

  const tone: "blocked" | "queued" | "running" | "failed" | "cancelled" =
    state === "failed"
      ? "failed"
      : state === "cancelled"
        ? "cancelled"
        : isQueuedState && blockers.length > 0
          ? "blocked"
          : isQueuedState && !run.sessionId
            ? "queued"
            : "running";

  const failure = useMemo(
    () => (tone === "failed" ? formatRunFailureReason(run.error) : null),
    [run.error, tone],
  );
  const engineBadge = useMemo(
    () => engineDisplayBadge(run.engineId ?? member?.engineId ?? rosterItem?.agent.engineId),
    [member?.engineId, rosterItem?.agent.engineId, run.engineId],
  );

  const [nowMs, setNowMs] = useState(() => Date.now());
  const trackClock = tone === "running" || tone === "queued";
  useEffect(() => {
    if (!trackClock) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [trackClock]);

  const elapsedText = useMemo(
    () => (trackClock ? formatElapsedDuration(run.startedAt ?? run.updatedAt, nowMs) : null),
    [nowMs, run.startedAt, run.updatedAt, trackClock],
  );

  const liveSummary = useMemo(
    () => (tone === "running" ? summarizeLiveExecution(liveSession) : null),
    [liveSession, tone],
  );

  const canQuickRelax = tone === "blocked" && hasIsolationBlocker(blockers);
  const detailLine =
    tone === "blocked"
      ? canQuickRelax
        ? "当前引擎不支持严格隔离通道，可一键切换为「尽力隔离」并立即继续调度。"
        : "请先在「配置」中切换已登录引擎或调整为「尽力隔离」，保存后会自动继续调度。"
      : tone === "running"
        ? liveSummary ?? (run.sessionId ? "会话已启动，等待输出…" : "正在拉起执行会话…")
        : tone === "queued"
          ? "已入队等待调度器领取；若长时间未启动，请检查成员引擎或并发上限。"
          : tone === "failed"
            ? failure?.hint ?? null
            : null;

  return (
    <article
      className={`bot-team-msg bot-team-msg--agent bot-team-msg--run${isLead ? " bot-team-msg--lead" : ""}`}
    >
      <div className={`bot-team-msg__avatar-col${isLead ? " is-lead" : ""}`} aria-hidden="true">
        <BotAvatar
          style={member?.avatarStyle ?? rosterItem?.avatarStyle ?? "mascot"}
          color={member?.avatarColor ?? rosterItem?.agent.avatarColor ?? accentColor}
          size={28}
        />
        {isLead && (
          <span className="bot-team-msg__avatar-crown" title="团队统领与主持">
            <CrownOutlined />
          </span>
        )}
      </div>

      <div className="bot-team-msg__agent-main">
        <div className="bot-team-msg__agent-meta">
          <span className="bot-team-msg__agent-name">{run.agentName}</span>
          {isLead && (
            <span className="bot-team-msg__role-pill is-lead">
              <CrownOutlined /> 统领
            </span>
          )}
          {tone !== "cancelled" && (
            <span className="bot-team-run-bubble__engine-pill">{engineBadge.label}</span>
          )}
          {elapsedText && <span className="bot-team-run-bubble__elapsed">{elapsedText}</span>}
        </div>

        <div className={`bot-team-run-bubble is-${tone}`}>
          <div className="bot-team-run-bubble__head">
            <span
              className="bot-team-run-bubble__text"
              title={tone === "blocked" ? blockers.join("；") : run.error || undefined}
            >
              {tone === "running" ? (
                <>
                  <LoadingOutlined />
                  <span>{isLead ? "正在梳理并调度团队…" : "正在思考与执行…"}</span>
                </>
              ) : tone === "queued" ? (
                <>
                  <LoadingOutlined />
                  <span>等待调度启动…</span>
                </>
              ) : tone === "blocked" ? (
                <>
                  <WarningOutlined />
                  <span>调度已阻塞：{blockers[0]}</span>
                </>
              ) : tone === "failed" ? (
                <>
                  <WarningOutlined />
                  <span>{failure?.short ?? "本轮执行异常"}</span>
                </>
              ) : (
                <span>已取消本轮执行</span>
              )}
            </span>

            <span className="bot-team-run-bubble__actions">
              {canQuickRelax && (
                <button
                  type="button"
                  className="bot-team-run-bubble__link is-primary"
                  disabled={busy != null}
                  onClick={() => onRelaxIsolation(run.agentId, run.agentName)}
                >
                  {busy === `relax:${run.agentId}` ? "切换中…" : "切为尽力隔离并继续"}
                </button>
              )}
              {tone === "blocked" && (
                <button
                  type="button"
                  className={`bot-team-run-bubble__link${canQuickRelax ? "" : " is-primary"}`}
                  onClick={() => onConfigureBot(run.agentId)}
                >
                  去配置
                </button>
              )}
              {tone === "failed" && activeRun && (
                <button
                  type="button"
                  className="bot-team-run-bubble__link is-primary"
                  disabled={busy != null}
                  onClick={() => onControlTask(run, false)}
                >
                  {busy === `task:${run.taskId}` ? "重试中…" : "重试"}
                </button>
              )}
              {run.sessionId && (tone === "running" || tone === "failed") && (
                <button
                  type="button"
                  className="bot-team-run-bubble__link"
                  onClick={() => setExpanded((v) => !v)}
                >
                  {expanded ? "收起" : tone === "running" ? "执行详情" : "日志"}
                </button>
              )}
              {(tone === "running" || tone === "queued" || tone === "blocked") && activeRun && (
                <button
                  type="button"
                  className="bot-team-run-bubble__link is-danger"
                  disabled={busy != null}
                  onClick={() => onControlTask(run, true)}
                >
                  取消
                </button>
              )}
              {(tone === "failed" || tone === "queued") && (
                <span className="bot-team-run-bubble__secondary-actions">
                  <button
                    type="button"
                    className="bot-team-run-bubble__link"
                    onClick={() => onConfigureBot(run.agentId)}
                  >
                    配置
                  </button>
                </span>
              )}
            </span>
          </div>

          {detailLine && (
            <div
              className={`bot-team-run-bubble__detail${run.sessionId ? " is-clickable" : ""}`}
              title={detailLine}
              onClick={run.sessionId ? () => setExpanded((v) => !v) : undefined}
            >
              {detailLine}
            </div>
          )}
        </div>

        {expanded && run.sessionId && (
          <div className="bot-team-run-inline-exec">
            <div className="bot-team-run-inline-exec__head">
              <span>{run.agentName} · 实时执行轨迹</span>
              <span className="bot-team-run-inline-exec__actions">
                <button
                  type="button"
                  className="bot-team-run-bubble__link"
                  onClick={() => onInspectSession(run.sessionId!)}
                >
                  底部放大
                </button>
                <button
                  type="button"
                  className="bot-team-run-bubble__link"
                  onClick={() => setExpanded(false)}
                >
                  收起
                </button>
              </span>
            </div>
            <div className="bot-team-run-inline-exec__body">
              <CollabMemberExecution sessionId={run.sessionId} />
            </div>
          </div>
        )}
      </div>
    </article>
  );
});

interface TeamRunDialogueStreamProps {
  runs: CollabGroupRun[];
  group: CollabAgentGroup;
  leadAgentId: string | null;
  rosterById: Map<string, BotRosterItem>;
  accentColor: string;
  busy: string | null;
  onInspectSession: (sessionId: string) => void;
  onConfigureBot: (agentId: string) => void;
  onRelaxIsolation: (agentId: string, agentName: string) => void;
  onControlTask: (task: CollabGroupRun, cancel: boolean) => void;
  onRetryAllFailed: (tasks: CollabGroupRun[]) => void;
}

const TeamRunDialogueStream = memo(function TeamRunDialogueStream({
  runs,
  group,
  leadAgentId,
  rosterById,
  accentColor,
  busy,
  onInspectSession,
  onConfigureBot,
  onRelaxIsolation,
  onControlTask,
  onRetryAllFailed,
}: TeamRunDialogueStreamProps) {
  const visibleRuns = useMemo(() => {
    return runs
      .map((run) => {
        const member =
          group.members.find((m) => m.taskId === run.taskId) ??
          group.members.find((m) => m.agentId === run.agentId);
        const state = member?.taskId === run.taskId ? (member.taskState ?? run.state) : run.state;
        const activeRun =
          run.active &&
          group.members.some((m) => m.instanceId === run.instanceId) &&
          !group.archivedAt;
        const isLead = leadAgentId != null && run.agentId === leadAgentId;
        return { run, member, state, activeRun, isLead };
      })
      .filter((item) => item.state !== "succeeded");
  }, [group.archivedAt, group.members, leadAgentId, runs]);

  const failedActiveRuns = useMemo(
    () => visibleRuns.filter((e) => e.state === "failed" && e.activeRun).map((e) => e.run),
    [visibleRuns],
  );

  if (visibleRuns.length === 0) return null;

  return (
    <div className="bot-team-run-stream">
      {visibleRuns.map(({ run, member, state, activeRun, isLead }) => (
        <TeamRunItem
          key={run.taskId}
          run={run}
          member={member}
          rosterItem={rosterById.get(run.agentId)}
          state={state}
          activeRun={activeRun}
          isLead={isLead}
          accentColor={accentColor}
          busy={busy}
          onInspectSession={onInspectSession}
          onConfigureBot={onConfigureBot}
          onRelaxIsolation={onRelaxIsolation}
          onControlTask={onControlTask}
        />
      ))}

      {failedActiveRuns.length > 1 && (
        <div className="bot-team-run-batch-hint">
          <span>{failedActiveRuns.length} 位成员未完成</span>
          <Button
            size="small"
            type="link"
            icon={<ReloadOutlined />}
            disabled={busy != null}
            loading={busy === "retry-batch"}
            onClick={() => onRetryAllFailed(failedActiveRuns)}
          >
            全部重试
          </Button>
        </div>
      )}
    </div>
  );
});

interface TeamChatMessageProps {
  message: GroupMessage;
  group: CollabAgentGroup;
  leadAgentId: string | null;
  rosterById: Map<string, BotRosterItem>;
  accentColor: string;
  runSessionId?: string | null;
  onInspectSession?: (sessionId: string) => void;
  onConfigureBot: (agentId: string) => void;
}

const TeamChatMessage = memo(function TeamChatMessage({
  message: msg,
  group,
  leadAgentId,
  rosterById,
  accentColor,
  runSessionId,
  onInspectSession,
  onConfigureBot,
}: TeamChatMessageProps) {
  const isSelf = !msg.senderAgentId;
  const senderMember = msg.senderAgentId
    ? group.members.find((m) => m.agentId === msg.senderAgentId) ?? null
    : null;
  const senderRoster = msg.senderAgentId ? rosterById.get(msg.senderAgentId) ?? null : null;
  const senderName = msg.senderAgentId
    ? msg.senderName ?? senderMember?.name ?? msg.senderAgentId
    : "你";
  const isLead = msg.senderAgentId != null && msg.senderAgentId === leadAgentId;
  const date = new Date(msg.createdAt);
  const timeText = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  const mentionedNames = useMemo(() => {
    if (!msg.mentions || msg.mentions.length === 0) return [];
    // When a broadcast woke every member in group mode, don't clutter with every name.
    if (isSelf && group.orgMode !== "lead" && msg.mentions.length >= group.members.length && group.members.length > 1) {
      return [];
    }
    return msg.mentions
      .map((aid) => group.members.find((m) => m.agentId === aid)?.name ?? null)
      .filter((name): name is string => Boolean(name));
  }, [group.members, group.orgMode, isSelf, msg.mentions]);

  if (isSelf) {
    return (
      <article data-message-id={msg.id} className="bot-team-msg bot-team-msg--self">
        <div className="bot-team-msg__self-meta">
          {mentionedNames.length > 0 && (
            <span
              className="bot-team-msg__route-chip"
              title={mentionedNames.map((n) => `@${n}`).join(" ")}
            >
              {mentionedNames.length === 1 && mentionedNames[0] === group.members.find((m) => m.agentId === leadAgentId)?.name
                ? `交由统领 · ${mentionedNames[0]}`
                : mentionedNames.length > 2
                  ? `发给 @${mentionedNames[0]} 等 ${mentionedNames.length} 位成员`
                  : `发给 ${mentionedNames.map((n) => `@${n}`).join(" ")}`}
            </span>
          )}
          <span className="bot-team-msg__self-sender">你</span>
          <time dateTime={date.toISOString()} title={date.toLocaleString()}>
            {timeText}
          </time>
          <span className="bot-team-msg__copy">
            <ChatMessageCopyButton text={msg.content} />
          </span>
        </div>
        <div className="bot-team-msg__self-bubble">
          <UserMessageDisplayBody
            msg={{
              id: msg.sequence,
              role: "user",
              content: msg.content,
              parts: [],
              timestamp: msg.createdAt,
            }}
            streaming={false}
          />
        </div>
      </article>
    );
  }

  const [processExpanded, setProcessExpanded] = useState(false);
  const isAuthNotice = isCliAuthNotice(msg.content);
  const { processSteps, mainContent } = useMemo(
    () => splitLeadingProcessNarration(msg.content),
    [msg.content],
  );

  return (
    <article
      data-message-id={msg.id}
      className={`bot-team-msg bot-team-msg--agent${isLead ? " bot-team-msg--lead" : ""}`}
    >
      <div className={`bot-team-msg__avatar-col${isLead ? " is-lead" : ""}`} aria-hidden="true">
        <BotAvatar
          style={senderMember?.avatarStyle ?? senderRoster?.avatarStyle ?? "mascot"}
          color={senderMember?.avatarColor ?? senderRoster?.agent.avatarColor ?? accentColor}
          size={28}
        />
      </div>

      <div className="bot-team-msg__agent-main">
        <div className="bot-team-msg__agent-meta">
          <span className="bot-team-msg__agent-name">{senderName}</span>
          {isLead && (
            <span className="bot-team-msg__role-pill is-lead">
              统领
            </span>
          )}
          {mentionedNames.length > 0 && (
            <span className="bot-team-msg__delegate-pill">
              → {mentionedNames.map((n) => `@${n}`).join(" ")}
            </span>
          )}
          <time dateTime={date.toISOString()} title={date.toLocaleString()}>
            {timeText}
          </time>
          <span className="bot-team-msg__meta-actions">
            {runSessionId && onInspectSession && (
              <button
                type="button"
                className="bot-team-msg__inspect-btn"
                title="查看执行日志"
                onClick={() => onInspectSession(runSessionId)}
              >
                <EyeOutlined />
                <span>日志</span>
              </button>
            )}
            <ChatMessageCopyButton text={processExpanded ? msg.content : mainContent} />
          </span>
        </div>

        {isAuthNotice ? (
          <div className="bot-team-msg__auth-notice" title={msg.content.trim()}>
            <WarningOutlined />
            <span>执行引擎尚未登录</span>
            {msg.senderAgentId && (
              <button
                type="button"
                className="bot-team-run-bubble__link is-primary"
                onClick={() => onConfigureBot(msg.senderAgentId!)}
              >
                去配置
              </button>
            )}
          </div>
        ) : (
          <div className={`bot-team-msg__card${isLead ? " bot-team-msg__card--lead" : ""}`}>
            {processSteps.length > 0 && (
              <div className="bot-team-msg__process-wrap">
                <button
                  type="button"
                  className="bot-team-msg__process-toggle"
                  aria-expanded={processExpanded}
                  onClick={() => setProcessExpanded((v) => !v)}
                >
                  {processExpanded ? <DownOutlined /> : <RightOutlined />}
                  <span>
                    {processExpanded ? "收起过程记录" : `过程记录（${processSteps.length} 步）`}
                  </span>
                </button>
                {processExpanded && (
                  <div className="bot-team-msg__process-list">
                    {processSteps.map((step, idx) => (
                      <p key={idx}>{step}</p>
                    ))}
                  </div>
                )}
              </div>
            )}
            <div className="app-claude-message-content">
              <Markdown text={mainContent} className="app-markdown--chat-prose" />
            </div>
          </div>
        )}
      </div>
    </article>
  );
});

export const BotTeamStage = memo(function BotTeamStage({
  group,
  roster,
  allAgents,
  repositories,
  rosterOpen,
  onToggleRoster,
  onOpenBot,
  onConfigureBot,
  onTeamsChanged,
  onTeamArchived,
}: BotTeamStageProps) {
  const { message, modal } = AntApp.useApp();
  const automation = useCollabAutomationSettings();
  const pause = useAutomationPause();
  const globallyPaused = pause.global || automation.paused;

  const history = useGroupHistory(group.id, group.requirementId);
  const [mode, setMode] = useState<"execute" | "discuss">("execute");
  const [sendError, setSendError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [insertRequest, setInsertRequest] = useState<{ id: number; text: string } | null>(null);
  const insertSeqRef = useRef(0);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [workspacePopoverOpen, setWorkspacePopoverOpen] = useState(false);
  const [executionSessionId, setExecutionSessionId] = useState<string | null>(null);
  const [addMemberAgentId, setAddMemberAgentId] = useState<string | null>(null);
  const [addingTemplateId, setAddingTemplateId] = useState<string | null>(null);

  const pendingSendRef = useRef<{ key: string; id: string } | null>(null);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const feedPosRef = useRef({ groupId: "", first: 0, last: 0, height: 0, sticky: true });
  const [hasNewMessages, setHasNewMessages] = useState(false);

  useEffect(() => {
    void hydrateCollabAutomationSettings();
    void hydrateAutomationPause();
  }, []);

  useEffect(() => {
    setSendError("");
    setExecutionSessionId(null);
    setInsertRequest(null);
    setAddMemberAgentId(null);
  }, [group.id]);

  useLayoutEffect(() => {
    const feed = feedRef.current;
    if (!feed) return;
    const prev = feedPosRef.current;
    const first = history.messages[0]?.sequence ?? 0;
    const last = history.messages[history.messages.length - 1]?.sequence ?? 0;
    if (prev.groupId !== group.id || prev.sticky) {
      feed.scrollTop = feed.scrollHeight;
      setHasNewMessages(false);
    } else if (first && prev.first && first < prev.first) {
      feed.scrollTop += feed.scrollHeight - prev.height;
    } else if (last > prev.last) {
      setHasNewMessages(true);
    }
    feedPosRef.current = {
      groupId: group.id,
      first,
      last,
      height: feed.scrollHeight,
      sticky: prev.groupId !== group.id || prev.sticky,
    };
  }, [group.id, history.messages]);

  const rosterById = useMemo(() => new Map(roster.map((item) => [item.agent.id, item])), [roster]);
  const boundRepo = useMemo(
    () =>
      group.repositoryId != null
        ? repositories.find((r) => r.id === group.repositoryId) ?? null
        : null,
    [group.repositoryId, repositories],
  );

  const isLeadMode = group.orgMode === "lead";
  const leadMember = useMemo(() => resolveMemberLead(group), [group]);
  const orderedMembers = useMemo(() => {
    if (!leadMember) return group.members;
    return [leadMember, ...group.members.filter((m) => m.agentId !== leadMember.agentId)];
  }, [group.members, leadMember]);

  const addableAgents = useMemo(() => {
    const existingIds = new Set(group.members.map((m) => m.agentId));
    return allAgents.filter((agent) => {
      if (existingIds.has(agent.id)) return false;
      if (agent.activeRevision <= 0 || agent.status === "disabled" || agent.status === "archived") {
        return false;
      }
      if (group.repositoryId == null && agent.scope !== "global") {
        return (agent.bindings?.length ?? 0) > 0;
      }
      return true;
    });
  }, [allAgents, group.members, group.repositoryId]);

  const insertMention = useCallback((text: string) => {
    insertSeqRef.current += 1;
    setInsertRequest({ id: insertSeqRef.current, text });
  }, []);

  const [configNotices, setConfigNotices] = useState<BotChatConfigNotice[]>([]);
  useEffect(() => {
    setConfigNotices([]);
  }, [group.id]);

  const applyTeamMembersEngineChange = useCallback(
    async (
      targetAgentIds: string[],
      nextEngine: SessionExecutionEngine,
    ): Promise<{ label: string; updatedNames: string[] }> => {
      const matrix = await getCollabCapabilityMatrix().catch(() => null);
      const cap = matrix?.[canonicalExecutionEngineId(nextEngine)];
      const supportsStrict =
        !cap ||
        (cap.independentInstructions === "verified" &&
          cap.memoryIsolation === "verified" &&
          cap.mcpRestriction === "verified");
      const updatedNames: string[] = [];
      for (const targetAgentId of targetAgentIds) {
        const fresh = await getCollabAgent(targetAgentId);
        const nextRunPolicy =
          !supportsStrict && fresh.profile.draft.runPolicy.isolation === "strict"
            ? { ...fresh.profile.draft.runPolicy, isolation: "best_effort" as const }
            : fresh.profile.draft.runPolicy;
        const updated = await updateCollabAgent({
          agentId: targetAgentId,
          expectedRowVersion: fresh.profile.rowVersion,
          draft: {
            ...fresh.profile.draft,
            engineId: nextEngine,
            runPolicy: nextRunPolicy,
          },
        });
        await publishCollabAgent(targetAgentId, updated.rowVersion, "通过团队对话调整执行环境");
        updatedNames.push(fresh.profile.name);
      }
      return {
        label: engineDisplayBadge(nextEngine).label,
        updatedNames,
      };
    },
    [],
  );

  const applyTeamRepositoryChange = useCallback(
    async (nextRepoId: number | null) => {
      let projectId: string | null = null;
      if (nextRepoId != null) {
        const repo = repositories.find((r) => r.id === nextRepoId);
        if (!repo) throw new Error("未找到指定仓库");
        const projects = await listProjects();
        const ensured = await ensureRepositoryProject(projects, repo);
        projectId = ensured.projectId;
      }
      await updateCollabGroup({
        groupId: group.id,
        expectedRowVersion: group.rowVersion,
        name: group.name,
        scope: group.scope,
        maxAutoTurns: group.maxAutoTurns,
        updateWorkspace: true,
        projectId,
        repositoryId: nextRepoId,
      });
    },
    [group.id, group.maxAutoTurns, group.name, group.rowVersion, group.scope, repositories],
  );

  const handlePickEngineFromNotice = useCallback(
    async (nextEngine: SessionExecutionEngine, notice: BotChatConfigNotice) => {
      if (busy) return;
      const targetIds =
        notice.engineTargetAgentIds && notice.engineTargetAgentIds.length > 0
          ? notice.engineTargetAgentIds
          : group.members.map((m) => m.agentId);
      if (targetIds.length === 0) return;
      setBusy("config");
      try {
        const { label, updatedNames } = await applyTeamMembersEngineChange(targetIds, nextEngine);
        const scopeLabel =
          updatedNames.length === 1
            ? `「${updatedNames[0]}」`
            : `全员（${updatedNames.length} 位成员）`;
        const line = `执行环境（${scopeLabel}）：已切换为 ${label}`;
        setConfigNotices((prev) =>
          prev.map((item) =>
            item.id === notice.id
              ? {
                  ...item,
                  appliedLines: [...item.appliedLines, line],
                  showEnginePicker: false,
                  hint: item.showRepoPicker ? item.hint : undefined,
                }
              : item,
          ),
        );
        message.success(`已将${scopeLabel}执行环境调整为 ${label}`);
        onTeamsChanged();
      } catch (e) {
        message.error(formatCollabError(e));
      } finally {
        setBusy(null);
      }
    },
    [applyTeamMembersEngineChange, busy, group.members, message, onTeamsChanged],
  );

  const handlePickRepoFromNotice = useCallback(
    async (nextRepoId: number | null, notice: BotChatConfigNotice) => {
      if (busy) return;
      setBusy("config");
      try {
        const prevRepoLabel = boundRepo
          ? boundRepo.displayName?.trim() || boundRepo.name
          : "全局协作空间";
        const nextRepo =
          nextRepoId != null ? repositories.find((r) => r.id === nextRepoId) ?? null : null;
        await applyTeamRepositoryChange(nextRepoId);
        const nextRepoLabel = nextRepo
          ? `${nextRepo.displayName?.trim() || nextRepo.name}（${nextRepo.path}）`
          : "全局协作空间";
        const line = `团队仓库目录：${prevRepoLabel} → ${nextRepoLabel}`;
        setConfigNotices((prev) =>
          prev.map((item) =>
            item.id === notice.id
              ? {
                  ...item,
                  appliedLines: [...item.appliedLines, line],
                  showRepoPicker: false,
                  repoCandidates: undefined,
                  hint: item.showEnginePicker ? item.hint : undefined,
                }
              : item,
          ),
        );
        message.success(
          nextRepo
            ? `已为团队绑定仓库目录：${nextRepo.displayName?.trim() || nextRepo.name}`
            : "已切换为全局协作空间",
        );
        onTeamsChanged();
      } catch (e) {
        message.error(formatCollabError(e));
      } finally {
        setBusy(null);
      }
    },
    [applyTeamRepositoryChange, boundRepo, busy, message, onTeamsChanged, repositories],
  );

  const handleSend = useCallback(
    async (submitted: string) => {
      if (!submitted.trim() || busy === "send") {
        throw new Error("团队暂时无法发送，请稍后重试");
      }
      const configCmd = parseBotChatConfigCommand(submitted, {
        repositories,
        knownMemberNames: group.members.map((m) => m.name),
      });
      if (configCmd) {
        setBusy("config");
        try {
          const appliedLines: string[] = [];
          const hints: string[] = [];
          let mutated = false;

          const matchedMembers =
            configCmd.targetMemberNames.length > 0 && !configCmd.applyToAllMembers
              ? group.members.filter((m) =>
                  configCmd.targetMemberNames.some(
                    (target) => m.name.toLowerCase() === target.toLowerCase(),
                  ),
                )
              : group.members;
          const targetMembers = matchedMembers.length > 0 ? matchedMembers : group.members;
          const targetAgentIds = targetMembers.map((m) => m.agentId);
          const targetLabel =
            targetMembers.length === 1
              ? targetMembers[0]!.name
              : `全员 ${targetMembers.length} 位成员`;

          if (configCmd.engineIntent?.kind === "set") {
            if (targetAgentIds.length > 0) {
              const { label, updatedNames } = await applyTeamMembersEngineChange(
                targetAgentIds,
                configCmd.engineIntent.engineId,
              );
              const scopeLabel =
                updatedNames.length === 1
                  ? `「${updatedNames[0]}」`
                  : `全员（${updatedNames.length} 位成员）`;
              appliedLines.push(`执行环境（${scopeLabel}）：已切换为 ${label}`);
              mutated = true;
            }
          } else if (configCmd.engineIntent?.kind === "pick") {
            if (configCmd.engineIntent.query) {
              hints.push(`未识别执行环境「${configCmd.engineIntent.query}」，请从下方直接选择。`);
            }
          }

          if (configCmd.repoIntent?.kind === "bind") {
            const prevRepoLabel = boundRepo
              ? boundRepo.displayName?.trim() || boundRepo.name
              : "全局协作空间";
            const repo = configCmd.repoIntent.repository;
            await applyTeamRepositoryChange(repo.id);
            appliedLines.push(
              `团队仓库目录：${prevRepoLabel} → ${repo.displayName?.trim() || repo.name}（${repo.path}）`,
            );
            mutated = true;
          } else if (configCmd.repoIntent?.kind === "unbind") {
            const prevRepoLabel = boundRepo
              ? boundRepo.displayName?.trim() || boundRepo.name
              : "全局协作空间";
            await applyTeamRepositoryChange(null);
            appliedLines.push(`团队仓库目录：${prevRepoLabel} → 全局协作空间`);
            mutated = true;
          } else if (configCmd.repoIntent?.kind === "pick") {
            if (configCmd.repoIntent.candidates && configCmd.repoIntent.candidates.length > 1) {
              hints.push(`匹配到多个包含「${configCmd.repoIntent.query}」的仓库，请点击选择：`);
            } else if (configCmd.repoIntent.query) {
              hints.push(`未找到匹配的仓库「${configCmd.repoIntent.query}」，请从下方选择：`);
            }
          }

          setConfigNotices((prev) => [
            ...prev,
            {
              id: newCollabRequestId("team-cfg"),
              userPrompt: submitted.trim(),
              createdAt: Date.now(),
              appliedLines,
              hint: hints.length > 0 ? hints.join(" ") : undefined,
              showEnginePicker: configCmd.engineIntent?.kind === "pick",
              engineTargetAgentIds: targetAgentIds,
              engineTargetLabel: targetLabel,
              showRepoPicker: configCmd.repoIntent?.kind === "pick",
              repoCandidates:
                configCmd.repoIntent?.kind === "pick" ? configCmd.repoIntent.candidates : undefined,
              unbindRepoLabel: "全局协作空间",
            },
          ]);
          setSendError("");
          if (mutated) {
            message.success(`已更新团队「${group.name}」配置`);
            onTeamsChanged();
          }
          return;
        } catch (err) {
          const detail = formatCollabError(err);
          setSendError(detail);
          throw new Error(detail);
        } finally {
          setBusy(null);
        }
      }
      const key = JSON.stringify({ content: submitted, mode });
      const req =
        pendingSendRef.current?.key === key
          ? pendingSendRef.current
          : { key, id: newCollabRequestId("team-msg") };
      pendingSendRef.current = req;
      setBusy("send");
      try {
        const agents = /^[@＠]/.test(submitted.trim()) ? await listCollabAgents() : [];
        const decision = decideGroupComposerIntent(
          submitted,
          mode,
          agents,
          group.members.map((m) => m.agentId),
          null,
        );
        if (decision.kind === "error") throw new Error(decision.message);
        if (decision.kind === "direct") {
          const target = agents.find((a) => a.id === decision.agentId)!;
          const outcome = await dispatchComposerToCollabAgent({
            originSessionId: `group:${group.id}`,
            agentId: target.id,
            agentName: target.name,
            mode: decision.mode,
            body: decision.body,
            requirementId: null,
            attachments: [],
          });
          message.success(outcome.result.message);
        } else {
          await sendCollabGroupMessage({
            groupId: group.id,
            requestId: req.id,
            content: decision.body,
            mentions: decision.agentId ? [decision.agentId] : [],
            mode,
          });
        }
        pendingSendRef.current = null;
        setSendError("");
        await history.refresh();
        onTeamsChanged();
      } catch (err) {
        const detail = formatCollabError(err);
        setSendError(detail);
        throw new Error(detail);
      } finally {
        setBusy(null);
      }
    },
    [
      applyTeamMembersEngineChange,
      applyTeamRepositoryChange,
      boundRepo,
      busy,
      group.id,
      group.members,
      group.name,
      history,
      message,
      mode,
      onTeamsChanged,
      repositories,
    ],
  );

  const handleSetOrgModeAndLead = async (
    nextOrgMode: CollabGroupOrgMode,
    nextLeadAgentId?: string | null,
  ) => {
    setBusy("org");
    try {
      const effectiveLeadId =
        nextOrgMode === "lead"
          ? nextLeadAgentId ?? group.leadAgentId ?? group.members[0]?.agentId ?? null
          : null;
      await updateCollabGroup({
        groupId: group.id,
        expectedRowVersion: group.rowVersion,
        name: group.name,
        scope: group.scope,
        maxAutoTurns: group.maxAutoTurns,
        orgMode: nextOrgMode,
        updateLead: true,
        leadAgentId: effectiveLeadId,
      });
      const targetName =
        effectiveLeadId != null
          ? group.members.find((m) => m.agentId === effectiveLeadId)?.name
          : null;
      message.success(
        nextOrgMode === "lead" && targetName
          ? `已切换为统领主持模式，由「${targetName}」统筹团队`
          : nextOrgMode === "lead"
            ? "已切换为统领主持模式"
            : "已切换为全员直发模式",
      );
      onTeamsChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(null);
    }
  };

  const handleProvisionChiefAsLead = async () => {
    setBusy("provision-lead");
    try {
      const existingInTeam = group.members.find(
        (m) =>
          m.name.includes("总管") ||
          m.name.includes("协调") ||
          m.roleBadge?.includes("总管"),
      );
      let chiefId = existingInTeam?.agentId ?? null;
      let chiefName = existingInTeam?.name ?? "总管协调员";
      let latestRowVersion = group.rowVersion;

      if (!chiefId) {
        const reusable = allAgents.find(
          (a) =>
            a.status === "enabled" &&
            a.activeRevision > 0 &&
            (group.repositoryId != null || a.scope === "global") &&
            (a.name.includes("总管协调") || a.name === "总管协调员"),
        );
        if (reusable) {
          chiefId = reusable.id;
          chiefName = reusable.name;
        } else {
          const tpl = findGlobalBotTemplate("chief-of-staff");
          if (!tpl) throw new Error("未找到「总管协调员」角色模板");
          const usedNames = new Set(allAgents.map((a) => a.name));
          let botName = tpl.label;
          let suffix = 2;
          while (usedNames.has(botName)) {
            botName = `${tpl.label} ${suffix}`;
            suffix += 1;
          }
          const created = await createCollabAgent({
            name: botName,
            description: tpl.description,
            avatarColor: tpl.avatarColor,
            config: buildGlobalBotAgentConfig(tpl),
          });
          if (created.status !== "enabled") {
            await setCollabAgentStatus(created.id, "enable", created.rowVersion).catch(() => {});
          }
          await updateBotRosterPrefs({
            agentId: created.id,
            pinned: false,
            avatarStyle: tpl.avatarStyle ?? "blob",
            roleBadge: tpl.roleBadge ?? "总管协调",
            boundRepositoryId: group.repositoryId,
          }).catch(() => {});
          chiefId = created.id;
          chiefName = created.name;
        }

        const joinedGroup = await setCollabGroupMember(group.id, chiefId, true);
        latestRowVersion = joinedGroup.rowVersion;
      }

      await updateCollabGroup({
        groupId: group.id,
        expectedRowVersion: latestRowVersion,
        name: group.name,
        scope: group.scope,
        maxAutoTurns: group.maxAutoTurns,
        orgMode: "lead",
        updateLead: true,
        leadAgentId: chiefId,
      });
      message.success(`已配置「${chiefName}」担任团队统领与主持`);
      onTeamsChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(null);
    }
  };

  const handleAskLeadToOrganize = async () => {
    if (!leadMember) return;
    if (history.messages.length === 0) {
      insertMention(
        `@${leadMember.name} 请先梳理团队所有成员的职责分工，并帮我规划当前目标的推进方案`,
      );
      return;
    }
    try {
      await handleSend(
        `@${leadMember.name} 请统筹梳理当前团队所有成员的进展、产出与异常阻塞，并给出下一步清晰的分工与行动建议。`,
      );
    } catch {
      // handleSend already surfaces error state
    }
  };

  const handleTogglePause = async () => {
    setBusy("control");
    try {
      const nextPaused = group.status !== "paused";
      await controlCollabGroup(group.id, nextPaused);
      message.success(nextPaused ? "已暂停团队调度" : "已恢复团队协作");
      onTeamsChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(null);
    }
  };

  const handleTogglePin = async () => {
    setBusy("pin");
    try {
      await updateCollabGroup({
        groupId: group.id,
        expectedRowVersion: group.rowVersion,
        name: group.name,
        scope: group.scope,
        maxAutoTurns: group.maxAutoTurns,
        pinned: !group.pinned,
      });
      onTeamsChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(null);
    }
  };

  const handleSwitchWorkspace = async (nextRepoId: number | null) => {
    setBusy("workspace");
    try {
      let projectId: string | null = null;
      if (nextRepoId != null) {
        const repo = repositories.find((r) => r.id === nextRepoId);
        if (!repo) return;
        const projects = await listProjects();
        const ensured = await ensureRepositoryProject(projects, repo);
        projectId = ensured.projectId;
      }
      await updateCollabGroup({
        groupId: group.id,
        expectedRowVersion: group.rowVersion,
        name: group.name,
        scope: group.scope,
        maxAutoTurns: group.maxAutoTurns,
        updateWorkspace: true,
        projectId,
        repositoryId: nextRepoId,
      });
      setWorkspacePopoverOpen(false);
      message.success(
        nextRepoId == null ? "已切换为全局协作空间" : "已为团队绑定项目仓库工作范围",
      );
      onTeamsChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(null);
    }
  };

  const handleAddMember = async (agentId: string) => {
    setBusy(`member:${agentId}`);
    try {
      await setCollabGroupMember(group.id, agentId, true);
      setAddMemberAgentId(null);
      message.success("已将 Bot 加入团队");
      onTeamsChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(null);
    }
  };

  const handleRemoveMember = async (agentId: string, name: string) => {
    setBusy(`member:${agentId}`);
    try {
      await setCollabGroupMember(group.id, agentId, false);
      message.success(`已将「${name}」移出团队（该 Bot 仍可独立对话）`);
      onTeamsChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(null);
    }
  };

  const handleCreateTemplateAndJoin = async (tpl: GlobalBotTemplate) => {
    setAddingTemplateId(tpl.id);
    try {
      const usedNames = new Set(allAgents.map((a) => a.name));
      let botName = tpl.label;
      let suffix = 2;
      while (usedNames.has(botName)) {
        botName = `${tpl.label} ${suffix}`;
        suffix += 1;
      }
      const created = await createCollabAgent({
        name: botName,
        description: tpl.description,
        avatarColor: tpl.avatarColor,
        config: buildGlobalBotAgentConfig(tpl),
      });
      if (created.status !== "enabled") {
        await setCollabAgentStatus(created.id, "enable", created.rowVersion).catch(() => {});
      }
      await updateBotRosterPrefs({
        agentId: created.id,
        pinned: false,
        avatarStyle: tpl.avatarStyle ?? "pixel",
        roleBadge: tpl.roleBadge ?? tpl.label,
        boundRepositoryId: group.repositoryId,
      }).catch(() => {});
      if (tpl.suggestedRoutine) {
        await saveAgentAutomation({
          id: "",
          name: tpl.suggestedRoutine.name,
          agentId: created.id,
          prompt: tpl.suggestedRoutine.prompt,
          triggerKind: tpl.suggestedRoutine.triggerKind,
          intervalMinutes: tpl.suggestedRoutine.intervalMinutes ?? 60,
          scheduleExpr: tpl.suggestedRoutine.scheduleExpr ?? "",
          eventName: tpl.suggestedRoutine.eventName ?? "",
          webhookToken: null,
          skillId: null,
          isolateThread: true,
          enabled: false,
          nextRunAt: 0,
          revision: 0,
          lastRun: null,
        }).catch(() => {});
      }
      await setCollabGroupMember(group.id, created.id, true);
      message.success(`已创建「${created.name}」并加入团队`);
      onTeamsChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setAddingTemplateId(null);
    }
  };

  const handleRelaxAgentIsolation = useCallback(
    async (agentId: string, agentName: string) => {
      setBusy(`relax:${agentId}`);
      try {
        const detail = await getCollabAgent(agentId);
        await updateCollabAgent({
          agentId,
          expectedRowVersion: detail.profile.rowVersion,
          draft: {
            ...detail.profile.draft,
            runPolicy: {
              ...detail.profile.draft.runPolicy,
              isolation: "best_effort",
            },
          },
        });
        message.success(`已将「${agentName}」切换为尽力隔离，调度器正在继续执行`);
        await history.refresh();
        onTeamsChanged();
      } catch (e) {
        message.error(formatCollabError(e));
      } finally {
        setBusy(null);
      }
    },
    [history, message, onTeamsChanged],
  );

  const handleControlTask = useCallback(
    async (task: CollabGroupRun, cancel: boolean) => {
      setBusy(`task:${task.taskId}`);
      try {
        await controlCollabGroupTask(group.id, task.taskId, cancel);
        await history.refresh();
        onTeamsChanged();
      } catch (e) {
        message.error(formatCollabError(e));
      } finally {
        setBusy(null);
      }
    },
    [group.id, history, message, onTeamsChanged],
  );

  const handleRetryAllFailed = useCallback(
    async (tasks: CollabGroupRun[]) => {
      if (tasks.length === 0) return;
      setBusy("retry-batch");
      try {
        for (const task of tasks) {
          await controlCollabGroupTask(group.id, task.taskId, false);
        }
        message.success(`已重新派发 ${tasks.length} 项失败任务`);
        await history.refresh();
        onTeamsChanged();
      } catch (e) {
        message.error(formatCollabError(e));
      } finally {
        setBusy(null);
      }
    },
    [group.id, history, message, onTeamsChanged],
  );

  const handleClearMessages = () => {
    if (history.messages.length === 0 || group.archivedAt) return;
    modal.confirm({
      title: `清除「${group.name}」的全部消息？`,
      content: "将清空当前对话记录并停止进行中的团队任务；成员 Bot 与其长期记忆不受影响。",
      okText: "清除消息",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: async () => {
        setBusy("clear");
        try {
          await clearCollabGroupMessages(group.id);
          history.clear();
          setExecutionSessionId(null);
          setHasNewMessages(false);
          message.success("已清除团队消息");
          onTeamsChanged();
        } catch (e) {
          message.error(formatCollabError(e));
        } finally {
          setBusy(null);
        }
      },
    });
  };

  const handleArchiveTeam = () => {
    modal.confirm({
      title: `归档团队「${group.name}」？`,
      content: "归档后将停止团队内未完成的待办，保留全部历史消息；成员 Bot 本身不受影响，仍可独立对话。",
      okText: "归档团队",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await archiveCollabGroup(group.id);
          message.success(`已归档团队「${group.name}」`);
          onTeamArchived(group.id);
        } catch (e) {
          message.error(formatCollabError(e));
        }
      },
    });
  };

  const starterPrompts = useMemo(() => {
    if (isLeadMode && leadMember) {
      return [
        "请先梳理团队各位成员的职责分工，并针对我们的目标拆解出清晰的阶段执行计划",
        "请评估当前任务涉及哪些专业环节，由你按顺序精准分派对应成员推进并汇总结果",
        "盘点当前工作区和可用能力，列出关键风险、前置依赖与验收标准",
      ];
    }
    const first = group.members[0];
    const second = group.members[1];
    const prompts: string[] = [
      "@所有人 请各位简要说明自己的职责分工，并针对当前目标先并行讨论拆解思路",
    ];
    if (first && second) {
      prompts.push(
        `@${first.name} 请先输出一份结构化方案，完成后再交接给 @${second.name} 推进下一步`,
      );
    } else if (first) {
      prompts.push(`@${first.name} 请梳理我们接下来的优先行动清单`);
    }
    prompts.push("请团队共同评估当前任务的关键风险、依赖项和验收标准");
    return prompts;
  }, [group.members, isLeadMode, leadMember]);

  const composerPlaceholder = useMemo(() => {
    if (isLeadMode && leadMember) {
      return `发送目标给统领「${leadMember.name}」统一梳理分工与派发，或 @指定成员 直达 · Enter 发送`;
    }
    return "输入消息将同步唤醒全员，或 @成员 定向分派 · Enter 发送";
  }, [isLeadMode, leadMember]);

  const accentColor = group.avatarColor || "#4f46e5";

  return (
    <div className="bot-team-stage" style={{ "--bot-accent": accentColor } as CSSProperties}>
      <header
        className="bot-team-stage__header"
        onPointerOver={(event) => resetOverlayDragCursorOnInteractiveHover(event.target)}
      >
        <WindowChromeDragUnderlay className="bot-team-stage__header-drag" />
        <div className="bot-team-stage__header-left">
          <Tooltip title={rosterOpen ? "收起 Bot 花名册" : "展开 Bot 花名册"}>
            <Button
              size="small"
              type="text"
              icon={rosterOpen ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
              aria-label={rosterOpen ? "收起花名册" : "展开花名册"}
              onClick={onToggleRoster}
            />
          </Tooltip>

          <h2 className="bot-team-stage__title" title={group.description || group.name}>
            {group.name}
          </h2>
          <span className="bot-team-stage__count">{group.members.length} 人</span>
          {(group.archivedAt || group.status === "paused" || globallyPaused) && (
            <Tag
              color={group.archivedAt ? "default" : "warning"}
              style={{ marginInlineEnd: 0 }}
            >
              {group.archivedAt ? "已归档" : group.status === "paused" ? "已暂停" : "调度暂停"}
            </Tag>
          )}
        </div>

        <div className="bot-team-stage__header-actions">
          <Popover
            trigger="click"
            placement="bottomRight"
            open={workspacePopoverOpen}
            onOpenChange={setWorkspacePopoverOpen}
            content={
              <div className="bot-workspace-picker">
                <Typography.Text strong style={{ fontSize: 12 }}>
                  团队共享工作范围
                </Typography.Text>
                <Typography.Text
                  type="secondary"
                  style={{ fontSize: 11, display: "block", marginBottom: 8 }}
                >
                  切换为项目仓库后，所有成员共享同一代码仓库协作；切换为全局空间则各自在独立工作区并行。
                </Typography.Text>
                <div className="bot-workspace-picker__list">
                  <button
                    type="button"
                    className={`bot-workspace-picker__item${boundRepo == null ? " bot-workspace-picker__item--active" : ""}`}
                    onClick={() => void handleSwitchWorkspace(null)}
                  >
                    <GlobalOutlined />
                    <span>全局协作空间</span>
                    {boundRepo == null && <CheckOutlined className="bot-workspace-picker__check" />}
                  </button>
                  {repositories.map((repo) => {
                    const active = boundRepo?.id === repo.id;
                    return (
                      <button
                        key={repo.id}
                        type="button"
                        className={`bot-workspace-picker__item${active ? " bot-workspace-picker__item--active" : ""}`}
                        onClick={() => void handleSwitchWorkspace(repo.id)}
                      >
                        <FolderOutlined />
                        <span title={repo.path}>{repo.name}</span>
                        {active && <CheckOutlined className="bot-workspace-picker__check" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            }
          >
            <Button
              size="small"
              type="text"
              icon={boundRepo ? <FolderOutlined /> : <GlobalOutlined />}
              loading={busy === "workspace"}
            >
              {boundRepo ? boundRepo.name : "全局空间"}
            </Button>
          </Popover>

          <Button
            size="small"
            type={inspectorOpen ? "primary" : "text"}
            ghost={inspectorOpen}
            icon={<UserAddOutlined />}
            onClick={() => setInspectorOpen((v) => !v)}
          >
            成员
          </Button>

          {history.messages.length > 0 && !group.archivedAt && (
            <Tooltip title="清除消息">
              <Button
                size="small"
                type="text"
                icon={<ClearOutlined />}
                loading={busy === "clear"}
                aria-label="清除消息"
                onClick={handleClearMessages}
              />
            </Tooltip>
          )}

          <Dropdown
            trigger={["click"]}
            menu={{
              items: [
                ...(isLeadMode && leadMember && !group.archivedAt
                  ? [
                      {
                        key: "organize",
                        label: "请统领梳理进展",
                        icon: <ThunderboltOutlined />,
                      },
                    ]
                  : !group.archivedAt
                    ? [
                        {
                          key: "provision-lead",
                          label: "配置总管协调员为统领",
                          icon: <CrownOutlined />,
                        },
                      ]
                    : []),
                {
                  key: "settings",
                  label: "团队设置",
                  icon: <SettingOutlined />,
                },
                {
                  key: "pause",
                  label: group.status === "paused" ? "恢复团队调度" : "暂停团队调度",
                  icon: group.status === "paused" ? <PlayCircleOutlined /> : <PauseCircleOutlined />,
                },
                {
                  key: "pin",
                  label: group.pinned ? "取消置顶团队" : "置顶团队",
                  icon: group.pinned ? <PushpinFilled /> : <PushpinOutlined />,
                },
                {
                  key: "refresh",
                  label: "刷新消息与状态",
                  icon: <ReloadOutlined />,
                },
                {
                  key: "clear",
                  label: "清除消息",
                  icon: <ClearOutlined />,
                  disabled: history.messages.length === 0 || Boolean(group.archivedAt),
                },
                { type: "divider" },
                {
                  key: "archive",
                  label: "归档团队",
                  icon: <InboxOutlined />,
                  danger: true,
                },
              ],
              onClick: ({ key }) => {
                if (key === "organize") void handleAskLeadToOrganize();
                else if (key === "provision-lead") void handleProvisionChiefAsLead();
                else if (key === "settings") setSettingsOpen(true);
                else if (key === "pause") void handleTogglePause();
                else if (key === "pin") void handleTogglePin();
                else if (key === "refresh") {
                  void history.refresh();
                  onTeamsChanged();
                } else if (key === "clear") handleClearMessages();
                else if (key === "archive") handleArchiveTeam();
              },
            }}
          >
            <Button size="small" type="text" icon={<MoreOutlined />} aria-label="团队更多操作" />
          </Dropdown>
        </div>
      </header>

      <div className="bot-team-stage__workspace">
        <div className="bot-team-stage__main">
          {globallyPaused && (
            <Alert
              type="warning"
              showIcon
              banner
              message="全局自动化调度已暂停，发送的团队消息将排队等待调度恢复。"
            />
          )}
          {group.status === "paused" && !group.archivedAt && (
            <Alert
              type="info"
              showIcon
              banner
              message="当前团队已暂停调度，消息会保留排队。"
              action={
                <Button size="small" type="primary" onClick={() => void handleTogglePause()}>
                  恢复团队
                </Button>
              }
            />
          )}
          {history.error && (
            <Alert
              type="error"
              showIcon
              banner
              message={history.error}
              action={
                <Button size="small" onClick={() => void history.refresh()}>
                  重试
                </Button>
              }
            />
          )}

          <div
            ref={feedRef}
            className="bot-team-stage__feed"
            onScroll={(e) => {
              const el = e.currentTarget;
              const sticky = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
              feedPosRef.current.sticky = sticky;
              if (sticky) setHasNewMessages(false);
            }}
          >
            {history.hasOlder && (
              <div className="bot-team-stage__load-more">
                <Button
                  size="small"
                  loading={history.loading}
                  onClick={() => void history.loadOlder()}
                >
                  加载更早消息
                </Button>
              </div>
            )}

            {history.loading && history.messages.length === 0 ? (
              <div className="bot-team-stage__loading">
                <Spin />
              </div>
            ) : history.messages.length === 0 && configNotices.length === 0 ? (
              <div className="bot-team-stage__empty">
                <div className="bot-team-stage__empty-avatars">
                  {orderedMembers.slice(0, 6).map((m) => {
                    const r = rosterById.get(m.agentId);
                    const isLead = leadMember?.agentId === m.agentId;
                    return (
                      <div
                        key={m.instanceId}
                        className={`bot-team-stage__empty-avatar-item${isLead ? " is-lead" : ""}`}
                      >
                        <div className="bot-team-stage__empty-avatar-ring">
                          <BotAvatar
                            style={m.avatarStyle ?? r?.avatarStyle ?? "mascot"}
                            color={m.avatarColor ?? r?.agent.avatarColor ?? accentColor}
                            size={34}
                          />
                          {isLead && (
                            <span className="bot-team-stage__empty-crown">
                              <CrownOutlined />
                            </span>
                          )}
                        </div>
                        <span>{m.name}</span>
                        {isLead && <em>统领与主持</em>}
                      </div>
                    );
                  })}
                </div>
                <h3>{group.name} 已就绪</h3>
                <p>
                  {isLeadMode && leadMember ? (
                    <>
                      由统领 <strong>{leadMember.name}</strong> 优先接收你的目标、梳理全体成员分工并按需{" "}
                      <code>@成员</code> 推进与汇总；需要直达某位成员时也可直接 <code>@成员名</code>。
                    </>
                  ) : (
                    <>
                      直接发消息将唤醒全体成员协同处理，或使用 <code>@成员名</code> 定向分派任务。
                      建议点击上方按钮指定一位团队统领来统一梳理与主持。
                    </>
                  )}
                </p>
                <div className="bot-team-stage__starters">
                  {starterPrompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="bot-team-stage__starter-chip"
                      onClick={() => insertMention(prompt)}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="bot-team-stage__messages">
                {(() => {
                  const latestSessionByAgent = new Map<string, string>();
                  return history.messages.map((msg) => {
                    if (msg.runs && msg.runs.length > 0) {
                      for (const r of msg.runs) {
                        if (r.sessionId) latestSessionByAgent.set(r.agentId, r.sessionId);
                      }
                    }
                    const replyRunSessionId = msg.senderAgentId
                      ? latestSessionByAgent.get(msg.senderAgentId) ?? null
                      : null;
                    return (
                      <div key={msg.id} className="bot-team-stage__msg-block">
                        <TeamChatMessage
                          message={msg}
                          group={group}
                          leadAgentId={leadMember?.agentId ?? null}
                          rosterById={rosterById}
                          accentColor={accentColor}
                          runSessionId={replyRunSessionId}
                          onInspectSession={setExecutionSessionId}
                          onConfigureBot={onConfigureBot}
                        />
                        {msg.runs && msg.runs.length > 0 && (
                          <TeamRunDialogueStream
                            runs={msg.runs}
                            group={group}
                            leadAgentId={leadMember?.agentId ?? null}
                            rosterById={rosterById}
                            accentColor={accentColor}
                            busy={busy}
                            onInspectSession={setExecutionSessionId}
                            onConfigureBot={onConfigureBot}
                            onRelaxIsolation={(agentId, agentName) => void handleRelaxAgentIsolation(agentId, agentName)}
                            onControlTask={(task, cancel) => void handleControlTask(task, cancel)}
                            onRetryAllFailed={(tasks) => void handleRetryAllFailed(tasks)}
                          />
                        )}
                      </div>
                    );
                  });
                })()}
                {configNotices.length > 0 && (
                  <div className="bot-studio-stream__config-notices">
                    {configNotices.map((notice) => (
                      <BotChatConfigNoticeCard
                        key={notice.id}
                        notice={notice}
                        currentRepositoryId={boundRepo?.id ?? null}
                        repositories={repositories}
                        busy={busy === "config"}
                        onPickEngine={(eng, n) => void handlePickEngineFromNotice(eng, n)}
                        onPickRepository={(repoId, n) => void handlePickRepoFromNotice(repoId, n)}
                        onDismiss={(id) =>
                          setConfigNotices((prev) => prev.filter((item) => item.id !== id))
                        }
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {hasNewMessages && (
            <div className="bot-team-stage__new-msg-bar">
              <Button
                size="small"
                type="primary"
                onClick={() => {
                  const feed = feedRef.current;
                  if (feed) {
                    feed.scrollTop = feed.scrollHeight;
                    feedPosRef.current.sticky = true;
                  }
                  setHasNewMessages(false);
                }}
              >
                查看最新消息 ↓
              </Button>
            </div>
          )}

          {executionSessionId && (
            <div className="bot-team-stage__exec-drawer">
              <div className="bot-team-stage__exec-head">
                <Typography.Text strong style={{ fontSize: 12 }}>
                  成员实时执行轨迹
                </Typography.Text>
                <Button
                  size="small"
                  type="text"
                  icon={<CloseOutlined />}
                  onClick={() => setExecutionSessionId(null)}
                />
              </div>
              <div className="bot-team-stage__exec-body">
                <CollabMemberExecution sessionId={executionSessionId} />
              </div>
            </div>
          )}

          {!group.archivedAt && (
            <div className="bot-team-stage__composer">
              {sendError && (
                <Alert
                  type="error"
                  showIcon
                  closable
                  message={sendError}
                  onClose={() => setSendError("")}
                  style={{ marginBottom: 8 }}
                />
              )}
              <CollabGroupComposer
                key={group.id}
                group={group}
                repository={boundRepo ?? undefined}
                mode={mode}
                onModeChange={setMode}
                onSend={handleSend}
                disabled={busy === "send" || group.members.length === 0}
                insertRequest={insertRequest}
                placeholder={composerPlaceholder}
              />
            </div>
          )}
        </div>

        {inspectorOpen && (
          <aside className="bot-team-stage__inspector" aria-label="团队成员与协作规则">
            <div className="bot-team-stage__inspector-head">
              <strong>团队成员（{group.members.length}）</strong>
              <Button
                size="small"
                type="text"
                icon={<CloseOutlined />}
                aria-label="关闭成员面板"
                onClick={() => setInspectorOpen(false)}
              />
            </div>

            <div className="bot-team-stage__inspector-body">
              <div className="bot-team-stage__inspector-section">
                <Typography.Text strong style={{ fontSize: 12, display: "block", marginBottom: 6 }}>
                  团队协作模式
                </Typography.Text>
                <Radio.Group
                  size="small"
                  optionType="button"
                  block
                  disabled={busy === "org" || Boolean(group.archivedAt)}
                  value={isLeadMode ? "lead" : "group"}
                  onChange={(e) =>
                    void handleSetOrgModeAndLead(e.target.value as CollabGroupOrgMode)
                  }
                  options={[
                    { value: "lead", label: "统领主持" },
                    { value: "group", label: "全员直发" },
                  ]}
                />
                <Typography.Text
                  type="secondary"
                  style={{ fontSize: 11, display: "block", marginTop: 6 }}
                >
                  {isLeadMode && leadMember
                    ? `未 @ 的消息将先交给统领「${leadMember.name}」拆解分工，再按需 @ 对应成员执行并汇总。`
                    : "未 @ 的消息将同时唤醒全部成员并行响应。"}
                </Typography.Text>
              </div>

              <div className="bot-team-stage__inspector-section">
                <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginBottom: 8 }}>
                  同一 Bot 可在多个团队间复用，且随时可进入独立 1v1 对话。
                </Typography.Text>

                {orderedMembers.length === 0 ? (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无团队成员" />
                ) : (
                  <div className="bot-team-stage__member-cards">
                    {orderedMembers.map((member) => {
                      const r = rosterById.get(member.agentId);
                      const stateText = groupMemberState(group, member);
                      const engine = engineDisplayBadge(member.engineId ?? r?.agent.engineId);
                      const isLead = leadMember?.agentId === member.agentId;
                      const memberRepoName =
                        member.scope === "repository"
                          ? member.boundRepositoryName ??
                            (member.boundRepositoryId != null
                              ? repositories.find((repo) => repo.id === member.boundRepositoryId)?.name ?? null
                              : boundRepo?.name ?? null)
                          : null;
                      return (
                        <div
                          key={member.instanceId}
                          className={`bot-team-stage__member-card${isLead ? " bot-team-stage__member-card--lead" : ""}`}
                        >
                          <div className="bot-team-stage__member-card-top">
                            <BotAvatar
                              style={member.avatarStyle ?? r?.avatarStyle ?? "mascot"}
                              color={member.avatarColor ?? r?.agent.avatarColor ?? accentColor}
                              size={28}
                            />
                            <div className="bot-team-stage__member-card-info">
                              <div className="bot-team-stage__member-card-name">
                                <span>{member.name}</span>
                                {isLead && (
                                  <Tag
                                    color="purple"
                                    icon={<CrownOutlined />}
                                    style={{ marginInlineEnd: 0, fontSize: 10 }}
                                  >
                                    统领
                                  </Tag>
                                )}
                                {memberRepoName && (
                                  <Tag
                                    color="cyan"
                                    icon={<FolderOutlined />}
                                    style={{ marginInlineEnd: 0, fontSize: 10 }}
                                  >
                                    {memberRepoName}
                                  </Tag>
                                )}
                                <Tag style={{ marginInlineEnd: 0, fontSize: 10 }}>
                                  {engine.label}
                                </Tag>
                              </div>
                              <div className="bot-team-stage__member-card-state">
                                <Badge
                                  status={
                                    member.taskState === "running"
                                      ? "processing"
                                      : member.taskState === "failed"
                                        ? "error"
                                        : member.blockReasons?.length
                                          ? "warning"
                                          : "success"
                                  }
                                  text={stateText}
                                />
                                {member.pendingCount ? (
                                  <span style={{ fontSize: 11, opacity: 0.7 }}>
                                    · {member.pendingCount} 待办
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          </div>

                          {member.blockReasons && member.blockReasons.length > 0 && (
                            <Alert
                              type="warning"
                              showIcon
                              style={{ marginTop: 6, padding: "4px 8px", fontSize: 11 }}
                              message={member.blockReasons.join("；")}
                              action={
                                hasIsolationBlocker(member.blockReasons) ? (
                                  <Button
                                    size="small"
                                    type="link"
                                    loading={busy === `relax:${member.agentId}`}
                                    onClick={() => void handleRelaxAgentIsolation(member.agentId, member.name)}
                                  >
                                    切为尽力隔离
                                  </Button>
                                ) : undefined
                              }
                            />
                          )}

                          <div className="bot-team-stage__member-card-actions">
                            {!isLead && !group.archivedAt && (
                              <Button
                                size="small"
                                type="link"
                                icon={<CrownOutlined />}
                                loading={busy === "org"}
                                onClick={() =>
                                  void handleSetOrgModeAndLead("lead", member.agentId)
                                }
                              >
                                设为统领
                              </Button>
                            )}
                            <Button
                              size="small"
                              type="link"
                              onClick={() => insertMention(`@${member.name} `)}
                            >
                              @ 协作
                            </Button>
                            <Button
                              size="small"
                              type="link"
                              onClick={() => onOpenBot(member.agentId)}
                            >
                              1v1 对话
                            </Button>
                            <Button
                              size="small"
                              type="link"
                              onClick={() => onConfigureBot(member.agentId)}
                            >
                              配置
                            </Button>
                            <Button
                              size="small"
                              type="link"
                              danger
                              icon={<DeleteOutlined />}
                              loading={busy === `member:${member.agentId}`}
                              onClick={() => void handleRemoveMember(member.agentId, member.name)}
                            >
                              移出
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="bot-team-stage__inspector-section">
                <Typography.Text strong style={{ fontSize: 12, display: "block", marginBottom: 6 }}>
                  拉入已有 Bot
                </Typography.Text>
                <Space.Compact style={{ width: "100%" }}>
                  <Select
                    size="small"
                    style={{ width: "100%" }}
                    placeholder={
                      addableAgents.length > 0 ? "选择已有 Bot 加入团队…" : "暂无更多可添加的 Bot"
                    }
                    value={addMemberAgentId}
                    onChange={setAddMemberAgentId}
                    disabled={addableAgents.length === 0}
                    options={addableAgents.map((a) => {
                      const repoTag =
                        a.scope === "repository" && a.bindings?.[0]
                          ? `仓库 · ${repositories.find((repo) => repo.id === a.bindings?.[0]?.repositoryId)?.name ?? `#${a.bindings[0].repositoryId}`} · `
                          : "";
                      return {
                        value: a.id,
                        label: `${a.name}（${repoTag}${engineDisplayBadge(a.engineId).label}）`,
                      };
                    })}
                  />
                  <Button
                    size="small"
                    type="primary"
                    disabled={!addMemberAgentId}
                    loading={busy?.startsWith("member:")}
                    onClick={() => addMemberAgentId && void handleAddMember(addMemberAgentId)}
                  >
                    加入
                  </Button>
                </Space.Compact>
              </div>

              <div className="bot-team-stage__inspector-section">
                <Typography.Text strong style={{ fontSize: 12, display: "block", marginBottom: 6 }}>
                  从预设角色新建并加入
                </Typography.Text>
                <div className="bot-team-stage__quick-templates">
                  {GLOBAL_BOT_TEMPLATES.map((tpl) => (
                    <Button
                      key={tpl.id}
                      size="small"
                      loading={addingTemplateId === tpl.id}
                      disabled={addingTemplateId != null && addingTemplateId !== tpl.id}
                      onClick={() => void handleCreateTemplateAndJoin(tpl)}
                    >
                      + {tpl.roleBadge || tpl.label}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="bot-team-stage__inspector-section">
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: 6,
                  }}
                >
                  <Typography.Text strong style={{ fontSize: 12 }}>
                    团队共享规则
                  </Typography.Text>
                  <Button size="small" type="link" onClick={() => setSettingsOpen(true)}>
                    编辑规则与能力
                  </Button>
                </div>
                <div className="bot-team-stage__rules-preview">
                  {group.scope.agentsMd?.trim()
                    ? group.scope.agentsMd
                    : "尚未配置团队共享规则；可在「团队设置」中统一挂载共享指令、技能和 MCP 工具。"}
                </div>
              </div>
            </div>
          </aside>
        )}
      </div>

      <CollabGroupSettings
        group={settingsOpen ? group : null}
        repositories={repositories}
        busy={busy === "settings"}
        onClose={() => setSettingsOpen(false)}
        onSave={async (input) => {
          setBusy("settings");
          try {
            await updateCollabGroup(input);
            setSettingsOpen(false);
            message.success("团队设置已保存");
            onTeamsChanged();
          } catch (e) {
            message.error(formatCollabError(e));
          } finally {
            setBusy(null);
          }
        }}
      />
    </div>
  );
});
