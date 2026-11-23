import { memo } from "react";
import {
  AppstoreOutlined,
  ArrowRightOutlined,
  BranchesOutlined,
  BugOutlined,
  ClockCircleOutlined,
  CompassOutlined,
  GatewayOutlined,
} from "@ant-design/icons";
import { IconAgent } from "../icons/IconAgent";
import { Tooltip } from "antd";
import type { WiseCapabilityOverviewSnapshot } from "../../services/wiseCapabilityGraph";
import { navigateWiseWorkbench, openWiseCapabilityHub } from "../../services/wiseUiNavigation";
import { useWiseWorkbenchPulse } from "../../stores/wiseWorkbenchPulseStore";
import { useBotActivityBadge } from "../../stores/botActivityBadgeStore";
import "./WiseCapabilityLoopBar.css";

export type WiseCapabilityLoopStage =
  | "bot"
  | "agents"
  | "workflows"
  | "automation"
  | "channels"
  | "delivery";

export interface WiseCapabilityLoopBarProps {
  overview?: WiseCapabilityOverviewSnapshot | null;
  activeStage?: WiseCapabilityLoopStage;
  compact?: boolean;
  onSelectLocalTab?: (tab: "workflows" | "runs" | "hooks" | "worktree-inbox" | "incident-pipeline") => void;
}

export const WiseCapabilityLoopBar = memo(function WiseCapabilityLoopBar({
  overview,
  activeStage = "workflows",
  compact = false,
  onSelectLocalTab,
}: WiseCapabilityLoopBarProps) {
  const pulse = useWiseWorkbenchPulse();
  const botBadge = useBotActivityBadge();

  const enabledAgentCount = overview ? overview.enabledAgentCount : pulse.enabledAgentCount;
  const agentCount = overview ? overview.agentCount : pulse.totalAgentCount;
  const skillCount = overview ? overview.skillCount : pulse.skillCount;
  const mcpCount = overview ? overview.mcpCount : pulse.mcpCount;
  const publishedWorkflowCount = overview ? overview.publishedWorkflowCount : pulse.publishedWorkflowCount;
  const workflowCount = overview ? overview.workflowCount : pulse.workflowCount;
  const runningWorkflowTaskCount = overview ? overview.runningWorkflowTaskCount : pulse.runningWorkflowCount;
  const workflowBoundScheduleCount = overview ? overview.workflowBoundScheduleCount : pulse.workflowBoundScheduleCount;
  const agentAutomationCount = overview ? overview.agentAutomationCount : pulse.agentAutomationCount;
  const configuredChannelCount = overview ? overview.configuredChannelCount : pulse.configuredChannelCount;
  const webhookBridgeReady = overview ? overview.webhookBridgeReady : pulse.webhookBridgeReady;
  const worktreeReadyForReviewCount = overview
    ? overview.worktreeReadyForReviewCount
    : pulse.worktreeReadyForReviewCount;
  const incidentActiveCount = overview ? overview.incidentActiveCount : pulse.incidentActiveCount;

  const botRunningCount = botBadge.runningBgTasks + botBadge.runningTasks;
  const botMetric =
    botBadge.pendingApprovals > 0
      ? `${botBadge.pendingApprovals} 待审批 · ${botRunningCount} 运行中`
      : botRunningCount > 0
        ? `${botRunningCount} 个后台任务运行中`
        : "自主搭档 · 多引擎编排";

  const stages = [
    {
      key: "bot" as const,
      icon: <IconAgent />,
      title: "Bot 搭档",
      metric: botMetric,
      tooltip: "打开 Bot 搭档工作台，进行持久对话、后台并行任务编排与审批门禁",
      onClick: () => navigateWiseWorkbench("bot"),
    },
    {
      key: "agents" as const,
      icon: <CompassOutlined />,
      title: "智能体 · 技能 · MCP",
      metric:
        agentCount > 0 || skillCount > 0 || mcpCount > 0
          ? `${enabledAgentCount}/${agentCount} 智能体 · ${skillCount} 技能 · ${mcpCount} MCP`
          : "智能体 · 群组 · 能力供给",
      tooltip: "打开智能体工作台，管理协同智能体、助手、终端与技能/MCP 供给",
      onClick: () => navigateWiseWorkbench("agents"),
    },
    {
      key: "workflows" as const,
      icon: <BranchesOutlined />,
      title: "工作流编排与运行",
      metric:
        workflowCount > 0 || runningWorkflowTaskCount > 0
          ? `${publishedWorkflowCount}/${workflowCount} 已发布 · ${runningWorkflowTaskCount} 执行中`
          : "画布编排 · 阶段派发",
      tooltip: "在工作流画布中编排多阶段任务，或查看运行监控",
      onClick: () => (onSelectLocalTab ? onSelectLocalTab("workflows") : navigateWiseWorkbench("workflows")),
    },
    {
      key: "automation" as const,
      icon: <ClockCircleOutlined />,
      title: "定时 · Webhook 触发",
      metric:
        workflowBoundScheduleCount > 0 || agentAutomationCount > 0
          ? `${workflowBoundScheduleCount} 流程定时 · ${agentAutomationCount} 自动规则`
          : "Cron · 事件 · Webhook",
      tooltip: "配置 Cron 定时任务、事件与本地 Webhook 触发器",
      onClick: () => navigateWiseWorkbench("scheduled-tasks"),
    },
    {
      key: "channels" as const,
      icon: <GatewayOutlined />,
      title: "远程入口 · 通道通知",
      metric:
        configuredChannelCount > 0
          ? `${configuredChannelCount} 通道已就绪${webhookBridgeReady ? " · Webhook" : ""}`
          : webhookBridgeReady
            ? "Webhook 桥接已就绪"
            : "钉钉 · 飞书 · 企微 · TG",
      tooltip: "配置钉钉、飞书、企微、Telegram、WebSocket 与 Webhook 远程接入",
      onClick: () => navigateWiseWorkbench("channels"),
    },
    {
      key: "delivery" as const,
      icon: <BugOutlined />,
      title: "验收 · 修复 · 交付",
      metric: `${worktreeReadyForReviewCount} 待验收 · ${incidentActiveCount} 异常闭环`,
      tooltip: "进入 Worktree 并行验收与感知修复闭环",
      onClick: () =>
        onSelectLocalTab
          ? onSelectLocalTab(incidentActiveCount > 0 ? "incident-pipeline" : "worktree-inbox")
          : navigateWiseWorkbench("workflows", {
              tab: incidentActiveCount > 0 ? "incident-pipeline" : "worktree-inbox",
            }),
    },
  ];

  return (
    <div
      className={`wise-capability-loop${compact ? " wise-capability-loop--compact" : ""}`}
      aria-label="Wise 能力一体化闭环"
    >
      {stages.map((stage, index) => (
        <div key={stage.key} className="wise-capability-loop__item">
          <Tooltip title={stage.tooltip}>
            <button
              type="button"
              className={`wise-capability-loop__card${activeStage === stage.key ? " wise-capability-loop__card--active" : ""}`}
              onClick={stage.onClick}
            >
              <span className="wise-capability-loop__icon">{stage.icon}</span>
              <span className="wise-capability-loop__text">
                <span className="wise-capability-loop__title">{stage.title}</span>
                <span className="wise-capability-loop__metric">{stage.metric}</span>
              </span>
            </button>
          </Tooltip>
          {index < stages.length - 1 ? (
            <ArrowRightOutlined className="wise-capability-loop__arrow" aria-hidden="true" />
          ) : null}
        </div>
      ))}

      <Tooltip title="打开 Wise 全局能力指挥台（⌘⇧K），搜索并直达任意工作台、智能体、工作流、定时任务、通道与工具">
        <button
          type="button"
          className="wise-capability-loop__card wise-capability-loop__card--hub"
          onClick={() => openWiseCapabilityHub()}
        >
          <span className="wise-capability-loop__icon">
            <AppstoreOutlined />
          </span>
          <span className="wise-capability-loop__text">
            <span className="wise-capability-loop__title">能力指挥台</span>
            <span className="wise-capability-loop__metric">⌘⇧K 全景直达</span>
          </span>
        </button>
      </Tooltip>
    </div>
  );
});
