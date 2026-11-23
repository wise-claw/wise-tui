import { memo } from "react";
import { Tooltip } from "antd";
import {
  AppstoreOutlined,
  BranchesOutlined,
  ClockCircleOutlined,
  CompassOutlined,
  EditOutlined,
  GatewayOutlined,
  MessageOutlined,
  SettingOutlined,
} from "@ant-design/icons";
import { IconAgent } from "../icons/IconAgent";
import { WindowChromeDragUnderlay } from "../shared/WindowChromeDragUnderlay";
import { useAutomationPause } from "../../services/automationPauseStore";
import { openWiseCapabilityHub } from "../../services/wiseUiNavigation";
import { useBotActivityBadge } from "../../stores/botActivityBadgeStore";
import { useWiseWorkbenchPulse } from "../../stores/wiseWorkbenchPulseStore";
import type { ViewMode } from "../../types/viewMode";
import "./ActivityBar.css";

export interface ActivityBarProps {
  viewMode: ViewMode;
  sidebarCollapsed: boolean;
  onSelectChat: () => void;
  onSelectBot: () => void;
  onSelectAgents: () => void;
  onSelectWorkflows: () => void;
  onSelectScheduledTasks: () => void;
  onSelectChannels: () => void;
  onSelectWriting: () => void;
  onSelectSettings: () => void;
  onOpenCapabilityHub?: () => void;
}

interface ActivityBarItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  active: boolean;
  warningDot?: boolean;
  activeDot?: boolean;
  badgeCount?: number;
  onClick: () => void;
}

export const ActivityBar = memo(function ActivityBar({
  viewMode,
  sidebarCollapsed,
  onSelectChat,
  onSelectBot,
  onSelectAgents,
  onSelectWorkflows,
  onSelectScheduledTasks,
  onSelectChannels,
  onSelectWriting,
  onSelectSettings,
  onOpenCapabilityHub,
}: ActivityBarProps) {
  const automationPause = useAutomationPause();
  const botBadge = useBotActivityBadge();
  const pulse = useWiseWorkbenchPulse();
  const isChat = viewMode.kind === "chat";
  const isBot = viewMode.kind === "bot";
  const isAgents = viewMode.kind === "agents";
  const isWorkflows = viewMode.kind === "workflows";
  const isScheduledTasks =
    viewMode.kind === "scheduled-tasks" ||
    (viewMode.kind === "cockpit" && viewMode.hubPane === "automation");
  const isChannels = viewMode.kind === "channels";
  const isWriting = viewMode.kind === "writing";
  const isAuthor = viewMode.kind === "author";

  const botRunningCount = botBadge.runningBgTasks + botBadge.runningTasks;
  const botLabel =
    botBadge.pendingApprovals > 0
      ? `Bot 搭档（${botBadge.pendingApprovals} 项待审批）`
      : botRunningCount > 0
        ? `Bot 搭档（${botRunningCount} 个后台任务运行中）`
        : "Bot 搭档";

  const workflowAttentionCount = pulse.worktreeReadyForReviewCount + pulse.incidentActiveCount;
  const workflowLabelParts: string[] = [];
  if (pulse.runningWorkflowCount > 0) workflowLabelParts.push(`${pulse.runningWorkflowCount} 运行中`);
  if (pulse.worktreeReadyForReviewCount > 0) workflowLabelParts.push(`${pulse.worktreeReadyForReviewCount} 待验收`);
  if (pulse.incidentActiveCount > 0) workflowLabelParts.push(`${pulse.incidentActiveCount} 异常闭环`);
  const workflowLabel =
    workflowLabelParts.length > 0 ? `工作流（${workflowLabelParts.join(" · ")}）` : "工作流";

  const channelsLabel =
    pulse.connectedGatewayCount > 0
      ? `远程入口（${pulse.connectedGatewayCount} 网关已连接）`
      : pulse.configuredChannelCount > 0
        ? `远程入口（${pulse.configuredChannelCount} 通道已就绪）`
        : "远程入口";

  const topItems: ActivityBarItem[] = [
    {
      key: "chat",
      label: isChat ? (sidebarCollapsed ? "展开工作区侧栏" : "收起工作区侧栏") : "工作台对话",
      icon: <MessageOutlined />,
      active: isChat,
      onClick: onSelectChat,
    },
    {
      key: "bot",
      label: botLabel,
      icon: <IconAgent />,
      active: isBot,
      warningDot: botBadge.pendingApprovals > 0,
      activeDot: botBadge.pendingApprovals === 0 && (botRunningCount > 0 || botBadge.unreadBots > 0),
      badgeCount: botBadge.pendingApprovals > 0 ? botBadge.pendingApprovals : undefined,
      onClick: onSelectBot,
    },
    {
      key: "agents",
      label: "智能体",
      icon: <CompassOutlined />,
      active: isAgents,
      onClick: onSelectAgents,
    },
    {
      key: "workflows",
      label: workflowLabel,
      icon: <BranchesOutlined />,
      active: isWorkflows,
      badgeCount: workflowAttentionCount > 0 ? workflowAttentionCount : undefined,
      activeDot: workflowAttentionCount === 0 && pulse.runningWorkflowCount > 0,
      onClick: onSelectWorkflows,
    },
    {
      key: "scheduled-tasks",
      label: automationPause.global ? "定时任务（已全局暂停）" : "定时任务",
      icon: <ClockCircleOutlined />,
      active: isScheduledTasks,
      warningDot: automationPause.global,
      onClick: onSelectScheduledTasks,
    },
    {
      key: "channels",
      label: channelsLabel,
      icon: <GatewayOutlined />,
      active: isChannels,
      activeDot: pulse.connectedGatewayCount > 0,
      onClick: onSelectChannels,
    },
    {
      key: "writing",
      label: "写作工坊（AI 写文章）",
      icon: <EditOutlined />,
      active: isWriting,
      onClick: onSelectWriting,
    },
  ];

  return (
    <aside className="app-activity-bar" aria-label="主导航栏">
      <WindowChromeDragUnderlay className="app-activity-bar__drag-top" />
      <nav className="app-activity-bar__group app-activity-bar__group--top" aria-label="主要功能">
        {topItems.map((item) => (
          <Tooltip key={item.key} title={item.label} placement="right" mouseEnterDelay={0.25}>
            <button
              type="button"
              className={`app-activity-bar__btn${item.active ? " app-activity-bar__btn--active" : ""}`}
              aria-label={item.label}
              aria-current={item.active ? "page" : undefined}
              onClick={item.onClick}
            >
              <span className="app-activity-bar__icon">{item.icon}</span>
              {item.badgeCount != null && item.badgeCount > 0 ? (
                <span className="app-activity-bar__badge" aria-hidden="true">
                  {item.badgeCount > 9 ? "9+" : item.badgeCount}
                </span>
              ) : item.warningDot ? (
                <span className="app-activity-bar__dot app-activity-bar__dot--warning" aria-hidden="true" />
              ) : item.activeDot ? (
                <span className="app-activity-bar__dot app-activity-bar__dot--active" aria-hidden="true" />
              ) : null}
            </button>
          </Tooltip>
        ))}
      </nav>
      <div className="app-activity-bar__group app-activity-bar__group--bottom">
        <Tooltip title="能力指挥台（⌘⇧K）" placement="right" mouseEnterDelay={0.25}>
          <button
            type="button"
            className="app-activity-bar__btn"
            aria-label="能力指挥台（⌘⇧K）"
            onClick={() => (onOpenCapabilityHub ? onOpenCapabilityHub() : openWiseCapabilityHub())}
          >
            <span className="app-activity-bar__icon">
              <AppstoreOutlined />
            </span>
          </button>
        </Tooltip>
        <Tooltip title="工作台设置" placement="right" mouseEnterDelay={0.25}>
          <button
            type="button"
            className={`app-activity-bar__btn${isAuthor ? " app-activity-bar__btn--active" : ""}`}
            aria-label="工作台设置"
            aria-current={isAuthor ? "page" : undefined}
            onClick={onSelectSettings}
          >
            <span className="app-activity-bar__icon">
              <SettingOutlined />
            </span>
          </button>
        </Tooltip>
      </div>
    </aside>
  );
});
