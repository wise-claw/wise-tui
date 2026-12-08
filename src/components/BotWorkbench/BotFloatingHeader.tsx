import { memo, useMemo, useState } from "react";
import { Badge, Button, Divider, Dropdown, Popover, Space, Tag, Tooltip, Typography } from "antd";
import type { MenuProps } from "antd";
import {
  AppstoreOutlined,
  BookOutlined,
  BranchesOutlined,
  CheckOutlined,
  CompassOutlined,
  DatabaseOutlined,
  DownOutlined,
  EllipsisOutlined,
  FolderOutlined,
  FormOutlined,
  GatewayOutlined,
  GlobalOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MessageOutlined,
  PlusOutlined,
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
import type { BotThreadSelection } from "../Collaboration/agents/BotThreadsSidebar";
import { BOT_AVATAR_STYLE_OPTIONS, engineDisplayBadge } from "./botWorkbenchHelpers";
import { BotAvatar } from "./BotAvatar";

export interface BotFloatingHeaderProps {
  rosterItem: BotRosterItem | null;
  agent: CollabAgentProfile | null;
  activeThread: BotThread | null;
  threads?: BotThread[];
  activeSelection?: BotThreadSelection;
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
  onSelectThread?: (selection: BotThreadSelection) => void;
  onCreateNewThread?: () => void;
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

const SECONDARY_TAB_LABELS: Partial<Record<BotInspectorTab, string>> = {
  routines: "定时",
  skills: "技能",
  memory: "记忆",
  approvals: "审批",
  team: "团队",
  channels: "通道",
};

export const BotFloatingHeader = memo(function BotFloatingHeader({
  rosterItem,
  agent,
  activeThread,
  threads = [],
  activeSelection,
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
  onSelectThread,
  onCreateNewThread,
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
  const engine = engineDisplayBadge(agent?.draft.engineId ?? rosterItem?.agent.engineId);
  const approvalMode = agent?.draft.approvalPolicy?.mode ?? "balanced";
  const approvalLabel =
    approvalMode === "strict" ? "严格审批" : approvalMode === "autonomous" ? "自主模式" : "平衡审批";

  const activeSecondaryLabel = inspectorTab ? SECONDARY_TAB_LABELS[inspectorTab] ?? null : null;

  const threadDropdownMenu = useMemo<MenuProps>(() => {
    const items: MenuProps["items"] = [
      {
        key: "__new__",
        icon: <PlusOutlined />,
        label: "新建对话",
      },
    ];
    if (threads.length > 0) {
      items.push({ type: "divider" });
      for (const t of threads.slice(0, 10)) {
        const isCurrent = activeSelection === t.id || activeThread?.id === t.id;
        items.push({
          key: `thread:${t.id}`,
          icon: isCurrent ? <CheckOutlined /> : <MessageOutlined />,
          label: (
            <span className="bot-thread-menu-item">
              <span className="bot-thread-menu-item__title">{t.title || "未命名对话"}</span>
              {t.requirementIds.length > 0 && (
                <span className="bot-thread-menu-item__count">{t.requirementIds.length} 轮</span>
              )}
            </span>
          ),
        });
      }
    }
    items.push(
      { type: "divider" },
      {
        key: "__toggle_sidebar__",
        icon: <MessageOutlined />,
        label: threadsOpen ? "收起会话线程侧栏" : "管理全部会话线程",
      },
    );
    return {
      items,
      onClick: ({ key }) => {
        if (key === "__new__") {
          onCreateNewThread?.();
        } else if (key === "__toggle_sidebar__") {
          onToggleThreads();
        } else if (key.startsWith("thread:")) {
          onSelectThread?.(key.slice("thread:".length));
        }
      },
    };
  }, [activeSelection, activeThread?.id, onCreateNewThread, onSelectThread, onToggleThreads, threads, threadsOpen]);

  const capabilitiesMenu = useMemo<MenuProps>(() => {
    const items: MenuProps["items"] = [
      {
        key: "routines",
        icon: <ScheduleOutlined />,
        label: "自动化 Routines（定时 / Webhook）",
      },
      {
        key: "skills",
        icon: <BookOutlined />,
        label: "技能与教学（SKILL.md）",
      },
      {
        key: "memory",
        icon: <DatabaseOutlined />,
        label: "长期记忆",
      },
      {
        key: "approvals",
        icon: <SafetyOutlined />,
        label: pendingApprovalCount > 0 ? `人工审批与红线（${pendingApprovalCount}）` : "人工审批与安全红线",
      },
      {
        key: "team",
        icon: <TeamOutlined />,
        label: "多 Bot 团队与交接",
      },
      {
        key: "channels",
        icon: <GatewayOutlined />,
        label: "远程通道与 Webhook 网关",
      },
      {
        key: "__browser__",
        icon: <GlobalOutlined />,
        label: browserOpen ? "收起内置浏览器" : "内置浏览器",
      },
      { type: "divider" },
      {
        key: "__threads__",
        icon: <MessageOutlined />,
        label: threadsOpen ? "收起会话线程侧栏" : "展开会话线程侧栏",
      },
      {
        key: "__share__",
        icon: <ShareAltOutlined />,
        label: "分享 / 导出蓝图",
      },
      {
        key: "__settings__",
        icon: <SettingOutlined />,
        label: "角色与 SOUL / AGENTS 配置",
      },
    ];
    return {
      items,
      selectedKeys: inspectorTab && SECONDARY_TAB_LABELS[inspectorTab] ? [inspectorTab] : [],
      onClick: ({ key }) => {
        if (key === "__browser__") {
          onOpenBrowser();
        } else if (key === "__threads__") {
          onToggleThreads();
        } else if (key === "__share__") {
          onOpenShare();
        } else if (key === "__settings__") {
          onOpenSettings();
        } else {
          onToggleInspector(key as BotInspectorTab);
        }
      },
    };
  }, [browserOpen, inspectorTab, onOpenBrowser, onOpenSettings, onOpenShare, onToggleInspector, onToggleThreads, pendingApprovalCount, threadsOpen]);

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

  const threadLabel = activeThread?.title || "新对话";
  const hasLiveStatus = runningBgCount > 0 || isForegroundActive || pendingApprovalCount > 0;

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
            className="bot-studio-topbar__roster-toggle"
            icon={rosterOpen ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
            aria-label="切换 Bot 花名册"
            onClick={onToggleRoster}
          />
        </Tooltip>
        <span className="bot-studio-topbar__avatar" aria-hidden>
          <BotAvatar style={avatarStyle} color={avatarColor} size={22} />
        </span>
        <span className="bot-studio-topbar__name">{botName}</span>
        {onSelectThread || onCreateNewThread ? (
          <Dropdown trigger={["click"]} menu={threadDropdownMenu} placement="bottomLeft">
            <button
              type="button"
              className="bot-studio-topbar__thread-trigger"
              title={`切换会话线程（当前：${threadLabel}）`}
            >
              <span className="bot-studio-topbar__thread-sep">/</span>
              <span className="bot-studio-topbar__thread-title">{threadLabel}</span>
              <DownOutlined className="bot-studio-topbar__thread-chevron" />
            </button>
          </Dropdown>
        ) : activeThread ? (
          <span className="bot-studio-topbar__crumb" title={activeThread.title}>
            / {activeThread.title}
          </span>
        ) : null}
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
            className={`bot-floating-pill bot-floating-pill--compact${
              hasLiveStatus ? " bot-floating-pill--live" : " bot-floating-pill--idle"
            }`}
            aria-label={`${botName} 状态与快捷控制`}
          >
            <span className="bot-floating-pill__meta">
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
                <span className="bot-floating-pill__meta--ready">
                  <span className="bot-floating-pill__ready-dot" aria-hidden />
                  <span>就绪</span>
                </span>
              )}
            </span>
            <DownOutlined className="bot-floating-pill__chevron" />
          </button>
        </Popover>
      </div>

      <div className="bot-studio-topbar__right">
        <Space size={2}>
          {pendingApprovalCount > 0 && (
            <Tooltip title="人工审批与安全红线">
              <Button
                type={inspectorTab === "approvals" ? "primary" : "default"}
                danger
                size="small"
                className="bot-studio-topbar__tool-btn"
                icon={<SafetyOutlined />}
                aria-label="审批队列"
                onClick={() => onToggleInspector("approvals")}
              >
                审批 {pendingApprovalCount}
              </Button>
            </Tooltip>
          )}
          <Tooltip title="后台任务与成果回传">
            <Badge count={runningBgCount} size="small" color="var(--ant-color-primary)" offset={[-2, 2]}>
              <Button
                type={inspectorTab === "tasks" ? "primary" : "text"}
                ghost={inspectorTab === "tasks"}
                size="small"
                className="bot-studio-topbar__tool-btn"
                icon={<ThunderboltOutlined />}
                aria-label="后台任务面板"
                onClick={() => onToggleInspector("tasks")}
              >
                <span className="bot-studio-topbar__btn-label">任务</span>
              </Button>
            </Badge>
          </Tooltip>
          <Tooltip title="工作区文件">
            <Button
              type={inspectorTab === "files" ? "primary" : "text"}
              ghost={inspectorTab === "files"}
              size="small"
              className="bot-studio-topbar__tool-btn"
              icon={<FolderOutlined />}
              aria-label="工作区文件"
              onClick={() => onToggleInspector("files")}
            >
              <span className="bot-studio-topbar__btn-label">文件</span>
            </Button>
          </Tooltip>
          {browserOpen && (
            <Tooltip title="收起内置浏览器">
              <Button
                type="primary"
                ghost
                size="small"
                className="bot-studio-topbar__tool-btn"
                icon={<GlobalOutlined />}
                aria-label="收起内置浏览器"
                onClick={onOpenBrowser}
              >
                <span className="bot-studio-topbar__btn-label">浏览器</span>
              </Button>
            </Tooltip>
          )}
          <Dropdown trigger={["click"]} menu={capabilitiesMenu} placement="bottomRight">
            <Button
              type={activeSecondaryLabel ? "primary" : "text"}
              ghost={Boolean(activeSecondaryLabel)}
              size="small"
              className="bot-studio-topbar__tool-btn"
              icon={activeSecondaryLabel ? <AppstoreOutlined /> : <EllipsisOutlined />}
              aria-label="更多 Bot 能力"
              title={activeSecondaryLabel ? `能力：${activeSecondaryLabel}` : "更多能力与设置"}
            >
              {activeSecondaryLabel ? (
                <>
                  <span className="bot-studio-topbar__btn-label">{activeSecondaryLabel}</span>
                  <DownOutlined className="bot-studio-topbar__cap-chevron" />
                </>
              ) : null}
            </Button>
          </Dropdown>
        </Space>
      </div>
    </header>
  );
});
