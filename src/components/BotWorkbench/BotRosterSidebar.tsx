import { memo, useMemo, useState } from "react";
import {
  App as AntApp,
  Button,
  Dropdown,
  Input,
  Popover,
  Space,
  Tooltip,
  Typography,
} from "antd";
import type { MenuProps } from "antd";
import {
  AppstoreAddOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  DeleteOutlined,
  EllipsisOutlined,
  FolderOutlined,
  GatewayOutlined,
  GlobalOutlined,
  InboxOutlined,
  MessageOutlined,
  MoreOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  PushpinFilled,
  PushpinOutlined,
  ReloadOutlined,
  SafetyOutlined,
  SearchOutlined,
  SettingOutlined,
  ShareAltOutlined,
  TeamOutlined,
  UploadOutlined,
} from "@ant-design/icons";
import type { Repository } from "../../types";
import type {
  BotAvatarStyle,
  BotRosterItem,
  CollabAgentGroup,
} from "../../types/collaboration";
import { formatCollabError } from "../../services/collaboration/errors";
import { getCollabAgent, setCollabAgentStatus } from "../../services/collaboration/ipc";
import { updateBotRosterPrefs } from "../../services/collaboration/botWorkbench";
import {
  archiveCollabGroup,
  controlCollabGroup,
  setCollabGroupMember,
  updateCollabGroup,
} from "../../services/collaboration/groups";
import {
  BOT_AVATAR_STYLE_OPTIONS,
  engineDisplayBadge,
  filterBotRoster,
  filterBotTeams,
  formatRelativeBotTime,
  indexTeamsByAgentId,
  partitionBotRoster,
  summarizeBotRosterStats,
  type BotRosterFilter,
} from "./botWorkbenchHelpers";
import { BotAvatar } from "./BotAvatar";
import { WindowChromeDragUnderlay } from "../shared/WindowChromeDragUnderlay";
import { resetOverlayDragCursorOnInteractiveHover } from "../../services/windowChromeDrag";

export interface BotRosterSidebarProps {
  roster: BotRosterItem[];
  teams?: CollabAgentGroup[];
  selectedBotId: string | null;
  selectedTeamId?: string | null;
  repositories: Repository[];
  loading: boolean;
  onSelectBot: (agentId: string) => void;
  onSelectTeam?: (groupId: string) => void;
  onStartNewChat?: (agentId: string) => void;
  onCreateNew: () => void;
  onCreateTeam?: (initialAgentIds?: string[]) => void;
  onOpenTemplates: () => void;
  onImportBlueprint: () => void;
  onConfigureBot: (agentId: string) => void;
  onShareBot: (agentId: string) => void;
  onRefresh: () => void;
  onOpenScheduledTasks?: () => void;
  onOpenChannels?: () => void;
}

export const BotRosterSidebar = memo(function BotRosterSidebar({
  roster,
  teams = [],
  selectedBotId,
  selectedTeamId = null,
  repositories,
  loading,
  onSelectBot,
  onSelectTeam,
  onStartNewChat,
  onCreateNew,
  onCreateTeam,
  onOpenTemplates,
  onImportBlueprint,
  onConfigureBot,
  onShareBot,
  onRefresh,
  onOpenScheduledTasks,
  onOpenChannels,
}: BotRosterSidebarProps) {
  const { message, modal } = AntApp.useApp();
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<BotRosterFilter>("all");
  const [workspacePopoverOpen, setWorkspacePopoverOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);

  const activeTeams = useMemo(() => teams.filter((t) => !t.archivedAt), [teams]);
  const teamsByAgentId = useMemo(() => indexTeamsByAgentId(activeTeams), [activeTeams]);

  const botStats = useMemo(() => summarizeBotRosterStats(roster), [roster]);
  const runningTeamCount = useMemo(
    () =>
      activeTeams.filter(
        (t) =>
          (t.runningMemberCount ??
            t.members.filter((m) => m.taskState === "running" || m.taskState === "ready").length) >
          0,
      ).length,
    [activeTeams],
  );
  const stats = useMemo(
    () => ({
      ...botStats,
      total: botStats.total + activeTeams.length,
      running: botStats.running + runningTeamCount,
    }),
    [activeTeams.length, botStats, runningTeamCount],
  );

  const firstPendingApprovalBot = useMemo(
    () => roster.find((item) => item.pendingApprovalCount > 0) ?? null,
    [roster],
  );
  const filteredTeams = useMemo(
    () => filterBotTeams(activeTeams, { query, filter }),
    [activeTeams, filter, query],
  );
  const filtered = useMemo(() => filterBotRoster(roster, { query, filter }), [filter, query, roster]);
  const { pinned, regular } = useMemo(() => partitionBotRoster(filtered), [filtered]);
  const selectedItem = useMemo(
    () => roster.find((item) => item.agent.id === selectedBotId) ?? null,
    [roster, selectedBotId],
  );
  const selectedTeam = useMemo(
    () => activeTeams.find((t) => t.id === selectedTeamId) ?? null,
    [activeTeams, selectedTeamId],
  );
  const repoById = useMemo(
    () => new Map(repositories.map((r) => [r.id, r])),
    [repositories],
  );
  const getRepoLabel = (repo: Repository) => repo.displayName?.trim() || repo.name;
  const boundRepo = useMemo(
    () =>
      selectedItem?.boundRepositoryId != null
        ? repoById.get(selectedItem.boundRepositoryId) ?? null
        : null,
    [repoById, selectedItem],
  );
  const selectedTeamRepo = useMemo(
    () =>
      selectedTeam?.repositoryId != null
        ? repoById.get(selectedTeam.repositoryId) ?? null
        : null,
    [repoById, selectedTeam],
  );
  const isCompletelyEmpty = roster.length === 0 && activeTeams.length === 0;
  const isFilteredEmpty = filtered.length === 0 && filteredTeams.length === 0;

  const handleTogglePin = async (item: BotRosterItem) => {
    setBusyId(item.agent.id);
    try {
      await updateBotRosterPrefs({ agentId: item.agent.id, pinned: !item.pinned });
      onRefresh();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusyId(null);
    }
  };

  const handleChangeAvatarStyle = async (agentId: string, style: BotAvatarStyle) => {
    try {
      await updateBotRosterPrefs({ agentId, avatarStyle: style });
      onRefresh();
    } catch (e) {
      message.error(formatCollabError(e));
    }
  };

  const handleBindRepository = async (repositoryId: number | null) => {
    if (!selectedItem) return;
    try {
      await updateBotRosterPrefs({
        agentId: selectedItem.agent.id,
        boundRepositoryId: repositoryId,
      });
      setWorkspacePopoverOpen(false);
      message.success(
        repositoryId == null
          ? "已切换为独立 Bot 工作区"
          : `已为「${selectedItem.agent.name}」关联项目工作区`,
      );
      onRefresh();
    } catch (e) {
      message.error(formatCollabError(e));
    }
  };

  const handleArchiveBot = (item: BotRosterItem) => {
    modal.confirm({
      title: `归档 Bot「${item.agent.name}」？`,
      content: "归档后将停用该 Bot，但历史对话线程、工作区文件与技能会完整保留。",
      okText: "归档",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          let { profile } = await getCollabAgent(item.agent.id);
          if (profile.status === "enabled") {
            profile = await setCollabAgentStatus(item.agent.id, "disable", profile.rowVersion);
          }
          await setCollabAgentStatus(item.agent.id, "archive", profile.rowVersion);
          message.success(`已归档「${item.agent.name}」`);
          onRefresh();
        } catch (e) {
          message.error(formatCollabError(e));
        }
      },
    });
  };

  const handleToggleTeamPin = async (team: CollabAgentGroup) => {
    setBusyId(team.id);
    try {
      await updateCollabGroup({
        groupId: team.id,
        expectedRowVersion: team.rowVersion,
        name: team.name,
        scope: team.scope,
        maxAutoTurns: team.maxAutoTurns,
        pinned: !team.pinned,
      });
      onRefresh();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleTeamPause = async (team: CollabAgentGroup) => {
    setBusyId(team.id);
    try {
      const nextPaused = team.status !== "paused";
      await controlCollabGroup(team.id, nextPaused);
      message.success(nextPaused ? `已暂停团队「${team.name}」` : `已恢复团队「${team.name}」`);
      onRefresh();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusyId(null);
    }
  };

  const handleArchiveTeam = (team: CollabAgentGroup) => {
    modal.confirm({
      title: `归档团队「${team.name}」？`,
      content: "归档后将停止该团队未完成的待办并保留全部消息历史，成员 Bot 仍可独立对话。",
      okText: "归档",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await archiveCollabGroup(team.id);
          message.success(`已归档团队「${team.name}」`);
          onRefresh();
        } catch (e) {
          message.error(formatCollabError(e));
        }
      },
    });
  };

  const handleAddBotToTeam = async (groupId: string, agentId: string, teamName: string) => {
    setBusyId(agentId);
    try {
      await setCollabGroupMember(groupId, agentId, true);
      message.success(`已加入团队「${teamName}」`);
      onRefresh();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusyId(null);
    }
  };

  const buildTeamMenu = (team: CollabAgentGroup): MenuProps => ({
    items: [
      { key: "open", label: "打开团队协作", icon: <TeamOutlined /> },
      {
        key: "pin",
        label: team.pinned ? "取消置顶团队" : "置顶团队",
        icon: team.pinned ? <PushpinFilled /> : <PushpinOutlined />,
      },
      {
        key: "control",
        label: team.status === "paused" ? "恢复团队调度" : "暂停团队调度",
        icon: team.status === "paused" ? <PlayCircleOutlined /> : <PauseCircleOutlined />,
      },
      { type: "divider" },
      { key: "archive", label: "归档团队", icon: <InboxOutlined />, danger: true },
    ],
    onClick: ({ key, domEvent }) => {
      domEvent.stopPropagation();
      if (key === "open") onSelectTeam?.(team.id);
      else if (key === "pin") void handleToggleTeamPin(team);
      else if (key === "control") void handleToggleTeamPause(team);
      else if (key === "archive") handleArchiveTeam(team);
    },
  });

  const buildItemMenu = (item: BotRosterItem): MenuProps => {
    const joinableTeams = activeTeams.filter(
      (team) => !team.members.some((m) => m.agentId === item.agent.id),
    );
    const teamSubmenuItems: MenuProps["items"] = [
      ...joinableTeams.map((team) => ({
        key: `join-team:${team.id}`,
        label: team.name,
        icon: <TeamOutlined />,
      })),
      ...(joinableTeams.length > 0 && onCreateTeam ? [{ type: "divider" as const }] : []),
      ...(onCreateTeam
        ? [{ key: "create-team-with-bot", label: "以此 Bot 组建新团队…", icon: <PlusOutlined /> }]
        : []),
    ];

    return {
      items: [
        ...(onStartNewChat
          ? [{ key: "new-chat", label: "发起新对话", icon: <MessageOutlined /> }]
          : []),
        {
          key: "pin",
          label: item.pinned ? "取消置顶" : "置顶到顶部",
          icon: item.pinned ? <PushpinFilled /> : <PushpinOutlined />,
        },
        ...(teamSubmenuItems.length > 0
          ? [
              {
                key: "join-team-group",
                label: "加入团队",
                icon: <TeamOutlined />,
                children: teamSubmenuItems,
              },
            ]
          : []),
        {
          key: "avatar",
          label: "切换形象风格",
          children: BOT_AVATAR_STYLE_OPTIONS.map((opt) => ({
            key: `avatar:${opt.value}`,
            label: opt.label,
            icon: item.avatarStyle === opt.value ? <CheckOutlined /> : undefined,
          })),
        },
        { key: "config", label: "配置角色与能力", icon: <SettingOutlined /> },
        { key: "share", label: "分享 / 导出蓝图", icon: <ShareAltOutlined /> },
        { type: "divider" as const },
        { key: "archive", label: "归档角色", icon: <DeleteOutlined />, danger: true },
      ],
      onClick: ({ key, domEvent }) => {
        domEvent.stopPropagation();
        if (key === "new-chat") {
          onStartNewChat?.(item.agent.id);
        } else if (key === "pin") {
          void handleTogglePin(item);
        } else if (key === "create-team-with-bot") {
          onCreateTeam?.([item.agent.id]);
        } else if (key.startsWith("join-team:")) {
          const gid = key.slice("join-team:".length);
          const team = activeTeams.find((t) => t.id === gid);
          if (team) void handleAddBotToTeam(gid, item.agent.id, team.name);
        } else if (key.startsWith("avatar:")) {
          void handleChangeAvatarStyle(item.agent.id, key.slice("avatar:".length) as BotAvatarStyle);
        } else if (key === "config") {
          onConfigureBot(item.agent.id);
        } else if (key === "share") {
          onShareBot(item.agent.id);
        } else if (key === "archive") {
          handleArchiveBot(item);
        }
      },
    };
  };

  const renderPreview = (item: BotRosterItem) => {
    if (item.pendingApprovalCount > 0) {
      return (
        <span className="bot-roster-row__preview bot-roster-row__preview--approval">
          需你确认 · {item.pendingApprovalCount} 项待审批
        </span>
      );
    }
    const activeCount = item.runningBgTaskCount + item.runningTaskCount;
    if (activeCount > 0) {
      return (
        <span className="bot-roster-row__preview bot-roster-row__preview--running">
          {item.runningBgTaskCount > 0
            ? `${item.runningBgTaskCount} 个后台任务推进中…`
            : "正在思考执行中…"}
        </span>
      );
    }
    const engineLabel = engineDisplayBadge(item.agent.engineId).label;
    const hasBoundRepo =
      item.boundRepositoryId != null && repoById.has(item.boundRepositoryId);
    const memberTeams = teamsByAgentId.get(item.agent.id) ?? [];
    const isGenericPreview =
      !item.latestPreview ||
      item.latestPreview === "点击开始对话或安排后台任务" ||
      item.latestPreview === "就绪";
    if (isGenericPreview) {
      const parts = [engineLabel];
      if (!hasBoundRepo) parts.push("独立工作区");
      if (memberTeams.length > 0) parts.push(`${memberTeams.length} 个团队`);
      if (item.localSkillCount > 0) parts.push(`${item.localSkillCount} 技能`);
      if (item.routineCount > 0) parts.push(`${item.routineCount} 定时`);
      return <span className="bot-roster-row__preview">{parts.join(" · ")}</span>;
    }
    return <span className="bot-roster-row__preview">{item.latestPreview}</span>;
  };

  return (
    <aside className="bot-roster-sidebar" aria-label="Bot 角色花名册">
      <div
        className="bot-roster-sidebar__header"
        onPointerOver={(event) => resetOverlayDragCursorOnInteractiveHover(event.target)}
      >
        <WindowChromeDragUnderlay className="bot-roster-sidebar__header-drag" />
        <button
          type="button"
          className="bot-roster-sidebar__new-btn"
          onClick={onCreateNew}
        >
          <PlusOutlined />
          <span>新建 Bot 角色</span>
        </button>
        <div className="bot-roster-sidebar__header-icons">
          {onCreateTeam && (
            <Tooltip title="组建团队 Bot">
              <Button
                size="small"
                type="text"
                icon={<TeamOutlined />}
                aria-label="组建团队 Bot"
                onClick={() => onCreateTeam()}
              />
            </Tooltip>
          )}
          {(roster.length + activeTeams.length > 3 || searchOpen || Boolean(query)) && (
            <Tooltip title="搜索 Bot 或团队">
              <Button
                size="small"
                type={searchOpen || query ? "primary" : "text"}
                ghost={searchOpen || Boolean(query)}
                icon={<SearchOutlined />}
                aria-label="搜索 Bot"
                onClick={() => {
                  setSearchOpen((v) => !v);
                  if (searchOpen) setQuery("");
                }}
              />
            </Tooltip>
          )}
          <Dropdown
            trigger={["click"]}
            menu={{
              items: [
                ...(onCreateTeam
                  ? [{ key: "create-team", label: "组建团队 Bot", icon: <TeamOutlined /> }]
                  : []),
                { key: "templates", label: "从预设角色模板快速创建", icon: <AppstoreAddOutlined /> },
                { key: "import", label: "从蓝图 JSON 导入", icon: <UploadOutlined /> },
                { type: "divider" },
                { key: "refresh", label: "刷新列表", icon: <ReloadOutlined /> },
              ],
              onClick: ({ key }) => {
                if (key === "create-team") onCreateTeam?.();
                else if (key === "templates") onOpenTemplates();
                else if (key === "import") onImportBlueprint();
                else if (key === "refresh") onRefresh();
              },
            }}
          >
            <Button size="small" type="text" icon={<MoreOutlined />} loading={loading} aria-label="更多操作" />
          </Dropdown>
        </div>
      </div>

      {searchOpen && (
        <div className="bot-roster-sidebar__search">
          <Input
            size="small"
            allowClear
            autoFocus
            prefix={<SearchOutlined />}
            placeholder="搜索团队、Bot 名称、角色或动态…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}

      {firstPendingApprovalBot && (
        <button
          type="button"
          className="bot-roster-attention-bar"
          onClick={() => onSelectBot(firstPendingApprovalBot.agent.id)}
        >
          <SafetyOutlined />
          <span>
            {stats.pendingApprovals} 项操作等待你确认（{firstPendingApprovalBot.agent.name}）
          </span>
          <span className="bot-roster-attention-bar__go">去处理 →</span>
        </button>
      )}

      {(stats.running > 0 || stats.pendingApprovals > 0 || stats.unread > 0) && (
        <div className="bot-roster-sidebar__filters" role="tablist" aria-label="状态筛选">
          {(
            [
              { key: "all", label: `全部 ${stats.total}` },
              ...(stats.running > 0 ? [{ key: "running", label: `执行中 ${stats.running}` }] : []),
              ...(stats.pendingApprovals > 0
                ? [{ key: "approval", label: `待审批 ${stats.pendingApprovals}` }]
                : []),
              ...(stats.unread > 0 ? [{ key: "unread", label: `未读 ${stats.unread}` }] : []),
            ] as { key: BotRosterFilter; label: string }[]
          ).map((chip) => (
            <button
              key={chip.key}
              type="button"
              role="tab"
              aria-selected={filter === chip.key}
              className={`bot-roster-filter-chip${filter === chip.key ? " bot-roster-filter-chip--active" : ""}`}
              onClick={() => setFilter(chip.key)}
            >
              {chip.label}
            </button>
          ))}
        </div>
      )}

      <div className="bot-roster-sidebar__scroll">
        {isFilteredEmpty ? (
          <div className="bot-roster-sidebar__empty">
            <div className="bot-roster-sidebar__empty-card">
              <div className="bot-roster-sidebar__empty-icon" aria-hidden="true">
                {isCompletelyEmpty ? (
                  <BotAvatar style="mascot" color="#3b63f6" size={30} />
                ) : (
                  <SearchOutlined />
                )}
              </div>
              <div className="bot-roster-sidebar__empty-title">
                {isCompletelyEmpty ? "还没有 Bot 搭档" : "没有匹配的 Bot 或团队"}
              </div>
              <p className="bot-roster-sidebar__empty-hint">
                {isCompletelyEmpty
                  ? "支持以单个 Bot 或团队 Bot 方式组织，统一管理对话、协作与审批"
                  : "试试调整关键词或切换状态筛选"}
              </p>
              {isCompletelyEmpty ? (
                <div className="bot-roster-sidebar__empty-actions">
                  {onCreateTeam && (
                    <Button
                      size="small"
                      block
                      className="bot-roster-sidebar__empty-btn bot-roster-sidebar__empty-btn--tonal"
                      icon={<TeamOutlined />}
                      onClick={() => onCreateTeam()}
                    >
                      组建团队 Bot
                    </Button>
                  )}
                  <Button
                    size="small"
                    block
                    className={`bot-roster-sidebar__empty-btn${onCreateTeam ? "" : " bot-roster-sidebar__empty-btn--tonal"}`}
                    icon={<PlusOutlined />}
                    onClick={onCreateNew}
                  >
                    新建自定义角色
                  </Button>
                  <Button
                    size="small"
                    block
                    className="bot-roster-sidebar__empty-btn"
                    icon={<UploadOutlined />}
                    onClick={onImportBlueprint}
                  >
                    导入蓝图
                  </Button>
                </div>
              ) : (
                (query || filter !== "all") && (
                  <Button
                    size="small"
                    type="link"
                    onClick={() => {
                      setQuery("");
                      setFilter("all");
                    }}
                  >
                    清除筛选
                  </Button>
                )
              )}
            </div>
            {isCompletelyEmpty && (
              <div className="bot-roster-sidebar__empty-guide">
                <div className="bot-roster-sidebar__empty-guide-head">
                  <span className="bot-roster-sidebar__empty-guide-title">快速上手</span>
                  <span className="bot-roster-sidebar__empty-guide-sub">3 步开启</span>
                </div>
                <ol className="bot-roster-sidebar__empty-steps">
                  <li>
                    <span className="bot-roster-sidebar__empty-step-num" aria-hidden="true">1</span>
                    <span>从右侧一键组建团队 Bot 或创建单个搭档</span>
                  </li>
                  <li>
                    <span className="bot-roster-sidebar__empty-step-num" aria-hidden="true">2</span>
                    <span>团队共享对话 @协作，成员仍可独立 1v1</span>
                  </li>
                  <li>
                    <span className="bot-roster-sidebar__empty-step-num" aria-hidden="true">3</span>
                    <span>后台并行执行，关键操作审批把关</span>
                  </li>
                </ol>
              </div>
            )}
          </div>
        ) : (
          <>
            {(filteredTeams.length > 0 || (activeTeams.length > 0 && filter === "all" && !query)) && (
              <section className="bot-roster-section" aria-label="团队 Bot">
                <div className="bot-roster-section__head">
                  <span className="bot-roster-section__title">
                    <TeamOutlined />
                    <span>团队 Bot</span>
                    <span className="bot-roster-section__count">{filteredTeams.length}</span>
                  </span>
                  {onCreateTeam && (
                    <Tooltip title="新建团队 Bot">
                      <button
                        type="button"
                        className="bot-roster-section__add"
                        aria-label="新建团队 Bot"
                        onClick={() => onCreateTeam()}
                      >
                        <PlusOutlined />
                      </button>
                    </Tooltip>
                  )}
                </div>

                <div className="bot-roster-team-tree">
                  {filteredTeams.map((team) => {
                    const isTeamSelected = selectedTeamId === team.id;
                    const runningCount =
                      team.runningMemberCount ??
                      team.members.filter(
                        (m) => m.taskState === "running" || m.taskState === "ready",
                      ).length;
                    const teamRepo =
                      team.repositoryId != null
                        ? repoById.get(team.repositoryId) ?? null
                        : null;
                    const timeText = formatRelativeBotTime(
                      team.latestActivityAt ?? team.updatedAt,
                    );
                    const accent = team.avatarColor || "#4f46e5";

                    const isTeamMenuOpen = openMenuId === `team:${team.id}`;

                    return (
                      <div key={team.id} className="bot-roster-team-node">
                        <Dropdown trigger={["contextMenu"]} menu={buildTeamMenu(team)}>
                          <div
                            className={`bot-roster-team-row${isTeamSelected ? " bot-roster-team-row--active" : ""}${isTeamMenuOpen ? " is-menu-open" : ""}`}
                            role="button"
                            tabIndex={0}
                            onClick={() => onSelectTeam?.(team.id)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                onSelectTeam?.(team.id);
                              }
                            }}
                          >
                            <div className="bot-roster-team-row__avatar" style={{ background: accent }}>
                              <TeamOutlined />
                              {runningCount > 0 && (
                                <span className="bot-roster-row__live-ring" aria-hidden />
                              )}
                            </div>

                            <div className="bot-roster-row__body">
                              <div className="bot-roster-row__top">
                                <span className="bot-roster-row__name">{team.name}</span>
                                <div className="bot-roster-row__top-right">
                                  <span className="bot-roster-row__top-meta">
                                    <span className="bot-roster-team-row__count">
                                      {team.members.length}人
                                    </span>
                                    {timeText && (
                                      <span className="bot-roster-row__time">{timeText}</span>
                                    )}
                                  </span>
                                  <div
                                    className="bot-roster-row__hover-actions"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <Dropdown
                                      trigger={["click"]}
                                      menu={buildTeamMenu(team)}
                                      onOpenChange={(open) =>
                                        setOpenMenuId((prev) =>
                                          open
                                            ? `team:${team.id}`
                                            : prev === `team:${team.id}`
                                              ? null
                                              : prev,
                                        )
                                      }
                                    >
                                      <button
                                        type="button"
                                        className="bot-roster-row__action-btn"
                                        disabled={busyId === team.id}
                                        aria-label={`${team.name} 更多操作`}
                                        title="更多操作"
                                      >
                                        <EllipsisOutlined />
                                      </button>
                                    </Dropdown>
                                  </div>
                                </div>
                              </div>
                              <div className="bot-roster-row__bottom">
                                {team.status === "paused" ? (
                                  <span className="bot-roster-row__preview">已暂停 · 点击恢复</span>
                                ) : runningCount > 0 ? (
                                  <span className="bot-roster-row__preview bot-roster-row__preview--running">
                                    {runningCount} 位成员协作推进中…
                                  </span>
                                ) : team.latestMessagePreview ? (
                                  <span className="bot-roster-row__preview">
                                    {team.latestMessagePreview}
                                  </span>
                                ) : (
                                  <span className="bot-roster-row__preview">
                                    {teamRepo ? "协作就绪" : "全局协作空间"}
                                  </span>
                                )}
                              </div>
                              {teamRepo && (
                                <div
                                  className="bot-roster-row__repo"
                                  title={teamRepo.path || getRepoLabel(teamRepo)}
                                >
                                  <FolderOutlined />
                                  <span className="bot-roster-row__repo-name">
                                    {getRepoLabel(teamRepo)}
                                  </span>
                                </div>
                              )}
                            </div>
                          </div>
                        </Dropdown>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {(filtered.length > 0 || activeTeams.length > 0) && (
              <section className="bot-roster-section" aria-label="单个 Bot">
                {activeTeams.length > 0 && (
                  <div className="bot-roster-section__head">
                    <span className="bot-roster-section__title">
                      <MessageOutlined />
                      <span>单个 Bot</span>
                      <span className="bot-roster-section__count">{filtered.length}</span>
                    </span>
                    <Tooltip title="新建单个 Bot">
                      <button
                        type="button"
                        className="bot-roster-section__add"
                        aria-label="新建单个 Bot"
                        onClick={onCreateNew}
                      >
                        <PlusOutlined />
                      </button>
                    </Tooltip>
                  </div>
                )}

                {pinned.length > 0 && (
                  <section className="bot-roster-pinned-grid" aria-label="置顶 Bot">
                    {pinned.map((item) => {
                      const isSelected = !selectedTeamId && item.agent.id === selectedBotId;
                      const isRunning = item.runningTaskCount + item.runningBgTaskCount > 0;
                      const itemRepo =
                        item.boundRepositoryId != null
                          ? repoById.get(item.boundRepositoryId) ?? null
                          : null;
                      const repoLabel = itemRepo ? getRepoLabel(itemRepo) : null;
                      return (
                        <Dropdown
                          key={item.agent.id}
                          trigger={["contextMenu"]}
                          menu={buildItemMenu(item)}
                        >
                          <div className="bot-pinned-tile-wrap">
                            <button
                              type="button"
                              className={`bot-pinned-tile${isSelected ? " bot-pinned-tile--active" : ""}`}
                              onClick={() => onSelectBot(item.agent.id)}
                              title={
                                itemRepo
                                  ? `${item.agent.name} · ${itemRepo.path || repoLabel} — ${item.latestPreview}`
                                  : `${item.agent.name} — ${item.latestPreview}`
                              }
                            >
                              <div className="bot-pinned-tile__avatar-wrap">
                                <BotAvatar
                                  style={item.avatarStyle}
                                  color={item.agent.avatarColor}
                                  size={40}
                                />
                                {item.pendingApprovalCount > 0 ? (
                                  <span className="bot-pinned-tile__badge bot-pinned-tile__badge--warn">
                                    {item.pendingApprovalCount}
                                  </span>
                                ) : isRunning ? (
                                  <span className="bot-pinned-tile__dot bot-pinned-tile__dot--live" />
                                ) : item.hasUnread ? (
                                  <span className="bot-pinned-tile__dot bot-pinned-tile__dot--unread" />
                                ) : null}
                              </div>
                              <span className="bot-pinned-tile__name">{item.agent.name}</span>
                              {itemRepo && repoLabel && (
                                <span
                                  className="bot-pinned-tile__repo"
                                  title={itemRepo.path || repoLabel}
                                >
                                  <FolderOutlined />
                                  <span className="bot-pinned-tile__repo-name">{repoLabel}</span>
                                </span>
                              )}
                            </button>
                            <Tooltip title="取消置顶">
                              <button
                                type="button"
                                className="bot-pinned-tile__unpin"
                                aria-label={`取消置顶 ${item.agent.name}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleTogglePin(item);
                                }}
                              >
                                <PushpinFilled />
                              </button>
                            </Tooltip>
                          </div>
                        </Dropdown>
                      );
                    })}
                  </section>
                )}

                <section className="bot-roster-list" aria-label="Bot 列表">
                  {regular.map((item) => {
                    const isSelected = !selectedTeamId && item.agent.id === selectedBotId;
                    const isRunning = item.runningTaskCount + item.runningBgTaskCount > 0;
                    const timeText = formatRelativeBotTime(item.latestActivityAt);
                    const isBotMenuOpen = openMenuId === `bot:${item.agent.id}`;
                    const itemRepo =
                      item.boundRepositoryId != null
                        ? repoById.get(item.boundRepositoryId) ?? null
                        : null;
                    return (
                      <Dropdown
                        key={item.agent.id}
                        trigger={["contextMenu"]}
                        menu={buildItemMenu(item)}
                      >
                        <div
                          className={`bot-roster-row${isSelected ? " bot-roster-row--active" : ""}${isBotMenuOpen ? " is-menu-open" : ""}`}
                          role="button"
                          tabIndex={0}
                          onClick={() => onSelectBot(item.agent.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onSelectBot(item.agent.id);
                            }
                          }}
                        >
                          <div className="bot-roster-row__avatar">
                            <BotAvatar
                              style={item.avatarStyle}
                              color={item.agent.avatarColor}
                              size={32}
                            />
                            {isRunning && <span className="bot-roster-row__live-ring" aria-hidden />}
                          </div>

                          <div className="bot-roster-row__body">
                            <div className="bot-roster-row__top">
                              <span className="bot-roster-row__name">{item.agent.name}</span>
                              <div className="bot-roster-row__top-right">
                                <span className="bot-roster-row__top-meta">
                                  {item.hasUnread && !isSelected && (
                                    <span className="bot-roster-row__unread-dot" title="有新动态" />
                                  )}
                                  {timeText && <span className="bot-roster-row__time">{timeText}</span>}
                                </span>
                                <div
                                  className="bot-roster-row__hover-actions"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <Tooltip title="置顶到顶部">
                                    <button
                                      type="button"
                                      className="bot-roster-row__action-btn"
                                      disabled={busyId === item.agent.id}
                                      aria-label={`置顶 ${item.agent.name}`}
                                      onClick={() => void handleTogglePin(item)}
                                    >
                                      <PushpinOutlined />
                                    </button>
                                  </Tooltip>
                                  <Dropdown
                                    trigger={["click"]}
                                    menu={buildItemMenu(item)}
                                    onOpenChange={(open) =>
                                      setOpenMenuId((prev) =>
                                        open
                                          ? `bot:${item.agent.id}`
                                          : prev === `bot:${item.agent.id}`
                                            ? null
                                            : prev,
                                      )
                                    }
                                  >
                                    <button
                                      type="button"
                                      className="bot-roster-row__action-btn"
                                      aria-label={`${item.agent.name} 更多操作`}
                                      title="更多操作"
                                    >
                                      <EllipsisOutlined />
                                    </button>
                                  </Dropdown>
                                </div>
                              </div>
                            </div>
                            <div className="bot-roster-row__bottom">
                              {renderPreview(item)}
                            </div>
                            {itemRepo && (
                              <div
                                className="bot-roster-row__repo"
                                title={itemRepo.path || getRepoLabel(itemRepo)}
                              >
                                <FolderOutlined />
                                <span className="bot-roster-row__repo-name">
                                  {getRepoLabel(itemRepo)}
                                </span>
                              </div>
                            )}
                          </div>
                        </div>
                      </Dropdown>
                    );
                  })}
                </section>
              </section>
            )}

            {roster.length > 0 && roster.length < 4 && !query && (
              <button
                type="button"
                className="bot-roster-discover-btn"
                onClick={onOpenTemplates}
              >
                <AppstoreAddOutlined />
                <span>从预设模板添加更多搭档</span>
              </button>
            )}
          </>
        )}
      </div>

      <footer className="bot-roster-sidebar__footer">
        {selectedTeam ? (
          <div
            className="bot-roster-sidebar__workspace-btn bot-roster-sidebar__workspace-btn--team"
            title={
              selectedTeamRepo
                ? `当前团队绑定仓库：${selectedTeamRepo.path}`
                : "当前团队使用全局协作空间（可在顶部栏切换）"
            }
          >
            {selectedTeamRepo ? <FolderOutlined /> : <GlobalOutlined />}
            <span>{selectedTeamRepo ? selectedTeamRepo.name : "团队全局空间"}</span>
          </div>
        ) : (
          <Popover
            trigger="click"
            placement="topLeft"
            open={workspacePopoverOpen}
            onOpenChange={setWorkspacePopoverOpen}
            content={
              <div className="bot-workspace-picker">
                <Typography.Text strong style={{ fontSize: 12 }}>
                  为当前 Bot 关联本地项目工作区
                </Typography.Text>
                <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginBottom: 8 }}>
                  关联后，Bot 与其后台子任务可直接读取并分析该项目的本地目录。
                </Typography.Text>
                <div className="bot-workspace-picker__list">
                  <button
                    type="button"
                    className={`bot-workspace-picker__item${boundRepo == null ? " bot-workspace-picker__item--active" : ""}`}
                    onClick={() => void handleBindRepository(null)}
                  >
                    <FolderOutlined />
                    <span>仅使用独立 Bot 工作区</span>
                    {boundRepo == null && <CheckOutlined className="bot-workspace-picker__check" />}
                  </button>
                  {repositories.map((repo) => {
                    const active = boundRepo?.id === repo.id;
                    return (
                      <button
                        key={repo.id}
                        type="button"
                        className={`bot-workspace-picker__item${active ? " bot-workspace-picker__item--active" : ""}`}
                        onClick={() => void handleBindRepository(repo.id)}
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
            <button
              type="button"
              className="bot-roster-sidebar__workspace-btn"
              disabled={!selectedItem}
              title={
                !selectedItem
                  ? "创建并选择 Bot 后可关联本地项目目录"
                  : boundRepo
                    ? `当前关联项目：${boundRepo.path}`
                    : "点击关联本地项目目录"
              }
            >
              <FolderOutlined />
              <span>{boundRepo ? boundRepo.name : "独立 Bot 工作区"}</span>
            </button>
          </Popover>
        )}

        <Space size={2} className="bot-roster-sidebar__footer-actions">
          {onOpenScheduledTasks && (
            <Tooltip title="全局定时任务工作台">
              <Button
                size="small"
                type="text"
                className="bot-roster-sidebar__footer-icon-btn"
                icon={<ClockCircleOutlined />}
                onClick={onOpenScheduledTasks}
              />
            </Tooltip>
          )}
          {onOpenChannels && (
            <Tooltip title="远程入口（钉钉 / 飞书 / Webhook）">
              <Button
                size="small"
                type="text"
                className="bot-roster-sidebar__footer-icon-btn"
                icon={<GatewayOutlined />}
                onClick={onOpenChannels}
              />
            </Tooltip>
          )}
        </Space>
      </footer>
    </aside>
  );
});
