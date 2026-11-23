import { memo, useState } from "react";
import { Badge, Button, Divider, Popover, Space, Tag, Tooltip, Typography } from "antd";
import {
  AppstoreOutlined,
  BookOutlined,
  BranchesOutlined,
  CheckCircleOutlined,
  CompassOutlined,
  DatabaseOutlined,
  DownOutlined,
  FolderOutlined,
  FormOutlined,
  GatewayOutlined,
  GlobalOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MessageOutlined,
  RadarChartOutlined,
  SafetyOutlined,
  ScheduleOutlined,
  SettingOutlined,
  ShareAltOutlined,
  TeamOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import { navigateWiseWorkbench, openWiseCapabilityHub } from "../../services/wiseUiNavigation";
import type { AgentWorkflowReference } from "../../services/wiseCapabilityGraph";
import { WindowChromeDragUnderlay } from "../shared/WindowChromeDragUnderlay";
import { resetOverlayDragCursorOnInteractiveHover } from "../../services/windowChromeDrag";
import type { BotAvatarStyle, BotRosterItem, BotThread, CollabAgentProfile } from "../../types/collaboration";
import type { BotInspectorTab } from "../Collaboration/agents/BotInspectorPanel";
import { BOT_AVATAR_STYLE_OPTIONS, engineDisplayBadge } from "./botWorkbenchHelpers";
import { BotAvatar } from "./BotAvatar";

export interface BotFloatingHeaderProps {
  rosterItem: BotRosterItem | null;
  agent: CollabAgentProfile | null;
  activeThread: BotThread | null;
  rosterOpen: boolean;
  threadsOpen: boolean;
  inspectorTab: BotInspectorTab | null;
  browserOpen?: boolean;
  runningBgCount: number;
  pendingApprovalCount: number;
  isForegroundActive: boolean;
  boundRepositoryName: string | null;
  linkedWorkflows?: AgentWorkflowReference[];
  onToggleRoster: () => void;
  onToggleThreads: () => void;
  onToggleInspector: (tab: BotInspectorTab) => void;
  onDispatchBackgroundTask: () => void;
  onOpenTaskBrief: () => void;
  onOpenBrowser: () => void;
  onOpenShare: () => void;
  onOpenSettings: () => void;
  onChangeAvatarStyle: (style: BotAvatarStyle) => void;
  onChangeAvatarColor: (color: string) => void;
  onProactiveCheckIn: () => void;
}

const BOT_ACCENT_SWATCHES = [
  "#f59e0b",
  "#1677ff",
  "#6366f1",
  "#722ed1",
  "#ec4899",
  "#13c2c2",
  "#52c41a",
  "#fa541c",
];

export const BotFloatingHeader = memo(function BotFloatingHeader({
  rosterItem,
  agent,
  activeThread,
  rosterOpen,
  threadsOpen,
  inspectorTab,
  browserOpen = false,
  runningBgCount,
  pendingApprovalCount,
  isForegroundActive,
  boundRepositoryName,
  linkedWorkflows = [],
  onToggleRoster,
  onToggleThreads,
  onToggleInspector,
  onDispatchBackgroundTask,
  onOpenTaskBrief,
  onOpenBrowser,
  onOpenShare,
  onOpenSettings,
  onChangeAvatarStyle,
  onChangeAvatarColor,
  onProactiveCheckIn,
}: BotFloatingHeaderProps) {
  const [pillOpen, setPillOpen] = useState(false);

  const botName = agent?.name ?? rosterItem?.agent.name ?? "Bot 搭档";
  const avatarStyle = rosterItem?.avatarStyle ?? "mascot";
  const avatarColor = agent?.avatarColor ?? rosterItem?.agent.avatarColor;
  const collaboratorCount = Math.max(1, (rosterItem?.collaboratorCount ?? 0) + 1);
  const engine = engineDisplayBadge(agent?.draft.engineId ?? rosterItem?.agent.engineId);
  const approvalMode = agent?.draft.approvalPolicy?.mode ?? "balanced";
  const approvalLabel =
    approvalMode === "strict" ? "严格审批" : approvalMode === "autonomous" ? "自主模式" : "平衡审批";

  const pillPopoverContent = (
    <div className="bot-pill-popover">
      <div className="bot-pill-popover__head">
        <BotAvatar style={avatarStyle} color={avatarColor} size={42} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <strong style={{ fontSize: 14 }}>{botName}</strong>
            <Tag bordered={false} color="blue" style={{ marginInlineEnd: 0 }}>
              BOT
            </Tag>
            {rosterItem?.roleBadge && (
              <Tag bordered={false} style={{ marginInlineEnd: 0 }}>
                {rosterItem.roleBadge}
              </Tag>
            )}
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {agent?.description || "你的持久化自主 AI 搭档，支持后台并行执行、审批门禁与技能沉淀。"}
          </Typography.Text>
        </div>
      </div>

      <div className="bot-pill-popover__tags">
        <Tag bordered={false} color="default">
          主引擎：{engine.label}
        </Tag>
        <Tag bordered={false} color="default">
          策略：{approvalLabel}
        </Tag>
        <Tag bordered={false} color={boundRepositoryName ? "cyan" : "default"}>
          工作区：{boundRepositoryName ?? "独立目录"}
        </Tag>
      </div>

      <div className="bot-pill-popover__avatar-row">
        <span className="bot-pill-popover__label">角色形象</span>
        <div className="bot-pill-popover__avatar-choices">
          {BOT_AVATAR_STYLE_OPTIONS.map((opt) => {
            const active = avatarStyle === opt.value;
            return (
              <Tooltip key={opt.value} title={opt.label}>
                <button
                  type="button"
                  className={`bot-pill-avatar-choice${active ? " bot-pill-avatar-choice--active" : ""}`}
                  onClick={() => onChangeAvatarStyle(opt.value)}
                >
                  <BotAvatar style={opt.value} color={avatarColor} size={24} />
                </button>
              </Tooltip>
            );
          })}
        </div>
      </div>

      <div className="bot-pill-popover__avatar-row" style={{ marginTop: 8 }}>
        <span className="bot-pill-popover__label">主题色</span>
        <div className="bot-pill-popover__swatches">
          {BOT_ACCENT_SWATCHES.map((hex) => {
            const active = (avatarColor ?? "").toLowerCase() === hex;
            return (
              <button
                key={hex}
                type="button"
                className={`bot-pill-swatch${active ? " bot-pill-swatch--active" : ""}`}
                style={{ background: hex }}
                aria-label={`切换主题色 ${hex}`}
                onClick={() => onChangeAvatarColor(hex)}
              />
            );
          })}
        </div>
      </div>

      <Divider style={{ margin: "10px 0" }} />

      <div className="bot-pill-popover__actions">
        <Button
          size="small"
          type="primary"
          icon={<ThunderboltOutlined />}
          onClick={() => {
            setPillOpen(false);
            onDispatchBackgroundTask();
          }}
        >
          派发后台任务
        </Button>
        <Button
          size="small"
          icon={<RadarChartOutlined />}
          disabled={agent?.status !== "enabled" || isForegroundActive}
          onClick={() => {
            setPillOpen(false);
            onProactiveCheckIn();
          }}
        >
          主动巡检一次
        </Button>
        <Button
          size="small"
          icon={<FormOutlined />}
          onClick={() => {
            setPillOpen(false);
            onOpenTaskBrief();
          }}
        >
          五要素派单
        </Button>
        <Button
          size="small"
          icon={<GlobalOutlined />}
          onClick={() => {
            setPillOpen(false);
            onOpenBrowser();
          }}
        >
          内置浏览器
        </Button>
        <Button
          size="small"
          icon={<SettingOutlined />}
          onClick={() => {
            setPillOpen(false);
            onOpenSettings();
          }}
        >
          角色配置
        </Button>
      </div>

      <Divider style={{ margin: "10px 0" }} />

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {linkedWorkflows.length > 0 ? (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4, alignItems: "center" }}>
            <span className="bot-pill-popover__label" style={{ marginRight: 4 }}>关联工作流</span>
            {linkedWorkflows.map((wf) => (
              <Tooltip key={wf.workflowId} title={`在工作流画布中查看「${wf.workflowName}」（节点：${wf.nodeLabels.join("、")}）`}>
                <Tag
                  color="blue"
                  bordered={false}
                  icon={<BranchesOutlined />}
                  style={{ cursor: "pointer", margin: 0 }}
                  onClick={() => {
                    setPillOpen(false);
                    navigateWiseWorkbench("workflows", { tab: "workflows", workflowId: wf.workflowId });
                  }}
                >
                  {wf.workflowName}
                </Tag>
              </Tooltip>
            ))}
          </div>
        ) : null}
        <Space size={4} wrap>
          <Button
            size="small"
            type="text"
            icon={<BranchesOutlined />}
            onClick={() => {
              setPillOpen(false);
              navigateWiseWorkbench("workflows");
            }}
          >
            工作流
          </Button>
          <Button
            size="small"
            type="text"
            icon={<CompassOutlined />}
            onClick={() => {
              setPillOpen(false);
              navigateWiseWorkbench("agents");
            }}
          >
            智能体中心
          </Button>
          <Button
            size="small"
            type="text"
            icon={<AppstoreOutlined />}
            onClick={() => {
              setPillOpen(false);
              openWiseCapabilityHub();
            }}
          >
            能力指挥台
          </Button>
        </Space>
      </div>
    </div>
  );

  return (
    <header
      className="bot-studio-topbar"
      onPointerOver={(event) => resetOverlayDragCursorOnInteractiveHover(event.target)}
    >
      <WindowChromeDragUnderlay className="bot-studio-topbar__drag" />

      <div className="bot-studio-topbar__left">
        <Tooltip title={rosterOpen ? "收起 Bot 花名册" : "展开 Bot 花名册"}>
          <Button
            type="text"
            size="small"
            icon={rosterOpen ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
            aria-label="切换 Bot 花名册"
            onClick={onToggleRoster}
          />
        </Tooltip>
        <span className="bot-studio-topbar__name">{botName}</span>
        <span className="bot-studio-topbar__tag">BOT</span>
        {activeThread && (
          <span className="bot-studio-topbar__crumb" title={activeThread.title}>
            / {activeThread.title}
          </span>
        )}
      </div>

      <div className="bot-studio-topbar__center">
        <Popover
          trigger="click"
          placement="bottom"
          open={pillOpen}
          onOpenChange={setPillOpen}
          content={pillPopoverContent}
        >
          <button
            type="button"
            className="bot-floating-pill"
            aria-label={`${botName} 状态与快捷控制`}
          >
            <BotAvatar style={avatarStyle} color={avatarColor} size={24} />
            <div className="bot-floating-pill__text">
              <span className="bot-floating-pill__title">{botName}</span>
              <span className="bot-floating-pill__meta">
                <span>
                  <TeamOutlined /> {collaboratorCount}
                </span>
                <span>·</span>
                {runningBgCount > 0 ? (
                  <span className="bot-floating-pill__meta--live">
                    <ThunderboltOutlined /> {runningBgCount} 个后台任务
                  </span>
                ) : isForegroundActive ? (
                  <span className="bot-floating-pill__meta--live">思考执行中…</span>
                ) : pendingApprovalCount > 0 ? (
                  <span className="bot-floating-pill__meta--warn">
                    <SafetyOutlined /> {pendingApprovalCount} 项待审批
                  </span>
                ) : (
                  <span>
                    <CheckCircleOutlined /> {engine.label} 就绪
                  </span>
                )}
              </span>
            </div>
            <DownOutlined className="bot-floating-pill__chevron" />
          </button>
        </Popover>
      </div>

      <div className="bot-studio-topbar__right">
        <Space size={2}>
          <Tooltip title="后台任务与成果回传">
            <Badge count={runningBgCount} size="small" color="var(--ant-color-primary)" offset={[-2, 3]}>
              <Button
                type={inspectorTab === "tasks" ? "primary" : "text"}
                ghost={inspectorTab === "tasks"}
                size="small"
                icon={<ThunderboltOutlined />}
                aria-label="后台任务面板"
                onClick={() => onToggleInspector("tasks")}
              />
            </Badge>
          </Tooltip>
          <Tooltip title={threadsOpen ? "收起会话线程" : "展开会话线程"}>
            <Button
              type={threadsOpen ? "primary" : "text"}
              ghost={threadsOpen}
              size="small"
              icon={<MessageOutlined />}
              aria-label="切换会话线程"
              onClick={onToggleThreads}
            />
          </Tooltip>
          <Tooltip title="工作区文件">
            <Button
              type={inspectorTab === "files" ? "primary" : "text"}
              ghost={inspectorTab === "files"}
              size="small"
              icon={<FolderOutlined />}
              aria-label="工作区文件"
              onClick={() => onToggleInspector("files")}
            />
          </Tooltip>
          <Tooltip title="自动化 Routines（Cron / 事件 / Webhook）">
            <Button
              type={inspectorTab === "routines" ? "primary" : "text"}
              ghost={inspectorTab === "routines"}
              size="small"
              icon={<ScheduleOutlined />}
              aria-label="自动化"
              onClick={() => onToggleInspector("routines")}
            />
          </Tooltip>
          <Tooltip title="技能与教学（Teach / Save as Skill）">
            <Button
              type={inspectorTab === "skills" ? "primary" : "text"}
              ghost={inspectorTab === "skills"}
              size="small"
              icon={<BookOutlined />}
              aria-label="技能与教学"
              onClick={() => onToggleInspector("skills")}
            />
          </Tooltip>
          <Tooltip title="长期记忆">
            <Button
              type={inspectorTab === "memory" ? "primary" : "text"}
              ghost={inspectorTab === "memory"}
              size="small"
              icon={<DatabaseOutlined />}
              aria-label="长期记忆"
              onClick={() => onToggleInspector("memory")}
            />
          </Tooltip>
          <Tooltip title="人工审批与安全红线">
            <Badge count={pendingApprovalCount} size="small" offset={[-2, 3]}>
              <Button
                type={inspectorTab === "approvals" ? "primary" : "text"}
                ghost={inspectorTab === "approvals"}
                size="small"
                icon={<SafetyOutlined />}
                aria-label="审批队列"
                onClick={() => onToggleInspector("approvals")}
              />
            </Badge>
          </Tooltip>
          <Tooltip title="多 Bot 团队与交接">
            <Button
              type={inspectorTab === "team" ? "primary" : "text"}
              ghost={inspectorTab === "team"}
              size="small"
              icon={<TeamOutlined />}
              aria-label="多 Bot 团队"
              onClick={() => onToggleInspector("team")}
            />
          </Tooltip>
          <Tooltip title="远程通道与 Webhook 网关">
            <Button
              type={inspectorTab === "channels" ? "primary" : "text"}
              ghost={inspectorTab === "channels"}
              size="small"
              icon={<GatewayOutlined />}
              aria-label="远程通道"
              onClick={() => onToggleInspector("channels")}
            />
          </Tooltip>
          <Tooltip title={browserOpen ? "收起内置浏览器" : "打开内置浏览器"}>
            <Button
              type={browserOpen ? "primary" : "text"}
              ghost={browserOpen}
              size="small"
              icon={<GlobalOutlined />}
              aria-label="打开内置浏览器"
              onClick={onOpenBrowser}
            />
          </Tooltip>
          <Tooltip title="配置角色与 SOUL / AGENTS 规则">
            <Button
              type="text"
              size="small"
              icon={<SettingOutlined />}
              aria-label="配置 Bot"
              onClick={onOpenSettings}
            />
          </Tooltip>
          <Button
            size="small"
            shape="round"
            icon={<ShareAltOutlined />}
            className="bot-studio-share-btn"
            onClick={onOpenShare}
          >
            分享
          </Button>
        </Space>
      </div>
    </header>
  );
});
