import { memo, useCallback, useEffect, useMemo, useState, type ComponentProps } from "react";
import {
  App,
  Alert,
  Badge,
  Button,
  Dropdown,
  Empty,
  Input,
  Segmented,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import type { MenuProps } from "antd";
import {
  ApiOutlined,
  BranchesOutlined,
  ClockCircleOutlined,
  CodeOutlined,
  CompassOutlined,
  CopyOutlined,
  DeleteOutlined,
  DeploymentUnitOutlined,
  EditOutlined,
  FolderOpenOutlined,
  MessageOutlined,
  MoreOutlined,
  PlusOutlined,
  ReloadOutlined,
  TeamOutlined,
  UploadOutlined,
} from "@ant-design/icons";
import type { Repository, WorkflowGraph, WorkflowTemplateItem } from "../../types";
import type { CollabAgentSummary } from "../../types/collaboration";
import type { AgentAutomation } from "../../services/collaboration/agentAutomations";
import { listAgentAutomations } from "../../services/collaboration/agentAutomations";
import { indexAgentCapabilityLinks } from "../../services/wiseCapabilityGraph";
import { navigateWiseAuthor, navigateWiseWorkbench } from "../../services/wiseUiNavigation";
import {
  consumeWorkbenchNavigationIntent,
  peekWorkbenchNavigationIntent,
  subscribeWorkbenchNavigationIntent,
} from "../../stores/workbenchNavigationIntentStore";
import { updateWiseWorkbenchPulse } from "../../stores/wiseWorkbenchPulseStore";
import {
  agentStatusLabel,
  formatCollabError,
  getCollabAgent,
  listCollabAgents,
  onCollabChanged,
  setCollabAgentStatus,
} from "../../services/collaboration";
import { engineDisplayBadge } from "../BotWorkbench/botWorkbenchHelpers";
import { openGlobalAgent } from "../../stores/collabGroupNavigationStore";
import { CollabAgentCreateModal } from "../Collaboration/agents/CollabAgentCreateModal";
import { CollabAgentEditorDrawer } from "../Collaboration/agents/CollabAgentEditorDrawer";
import { BotBlueprintImportModal } from "../Collaboration/agents/BotBlueprintModal";
import { CollabGroupsHubSection } from "../Collaboration/groups/CollabGroupsHubSection";
import { CollabResourcesHubSection } from "../Collaboration/resources/CollabResourcesHubSection";
import { A2aHubSection } from "../A2aHub";
import { getA2aServerStatus } from "../../services/a2a";
import { EmployeeConfigModal } from "../EmployeeConfigModal";
import {
  filterCollabAgents,
  summarizeCollabAgents,
  type AgentScopeFilter,
  type AgentStatusFilter,
} from "./agentsWorkbenchHelpers";
import "./AgentsWorkbench.css";

export interface AgentsWorkbenchProps {
  repositories: Repository[];
  employeeConfigProps: ComponentProps<typeof EmployeeConfigModal> | null;
  workflowTemplates?: WorkflowTemplateItem[];
  workflowGraphsByWorkflowId?: Record<string, WorkflowGraph>;
  onEnterChat?: () => void;
  onOpenBot?: (botId?: string) => void;
}

type AgentsTabKey = "agents" | "groups" | "a2a" | "resources" | "terminals";

export const AgentsWorkbench = memo(function AgentsWorkbench({
  repositories,
  employeeConfigProps,
  workflowTemplates = [],
  workflowGraphsByWorkflowId = {},
  onEnterChat,
  onOpenBot,
}: AgentsWorkbenchProps) {
  const { message, modal } = App.useApp();
  const [activeTab, setActiveTab] = useState<AgentsTabKey>("agents");
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [automations, setAutomations] = useState<AgentAutomation[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<AgentScopeFilter>("all");
  const [statusFilter, setStatusFilter] = useState<AgentStatusFilter>("all");
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [a2aConsoleTargetId, setA2aConsoleTargetId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [items, autoList] = await Promise.all([
        listCollabAgents(true),
        listAgentAutomations().catch(() => [] as AgentAutomation[]),
      ]);
      setAgents(items);
      setAutomations(autoList);
      setError(null);
    } catch (e) {
      setError(formatCollabError(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void onCollabChanged((reqId) => {
      if (reqId == null) void load();
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [load]);

  const stats = useMemo(() => summarizeCollabAgents(agents), [agents]);
  const activeAgentCount = stats.total - stats.archived;
  const disabledAgentCount = Math.max(0, activeAgentCount - stats.enabled);
  const activeGlobalCount = useMemo(
    () => agents.filter((a) => a.status !== "archived" && a.scope === "global").length,
    [agents],
  );
  const activeRepoCount = useMemo(
    () => agents.filter((a) => a.status !== "archived" && a.scope !== "global").length,
    [agents],
  );
  const terminalCount = employeeConfigProps?.employees.length ?? 0;

  useEffect(() => {
    updateWiseWorkbenchPulse({
      enabledAgentCount: stats.enabled,
      totalAgentCount: activeAgentCount,
      agentAutomationCount: automations.length,
    });
  }, [activeAgentCount, automations.length, stats.enabled]);

  useEffect(() => {
    const applyPendingIntent = () => {
      const peeked = peekWorkbenchNavigationIntent("agents");
      if (!peeked) return;
      const intent = consumeWorkbenchNavigationIntent("agents", peeked.id);
      if (!intent) return;
      if (
        intent.tab === "agents" ||
        intent.tab === "groups" ||
        intent.tab === "a2a" ||
        intent.tab === "resources" ||
        intent.tab === "terminals"
      ) {
        setActiveTab(intent.tab);
      }
      if (intent.tab === "a2a" && intent.agentId) {
        setActiveTab("a2a");
        setA2aConsoleTargetId(`local:${intent.agentId}`);
      } else if (intent.agentId) {
        setActiveTab("agents");
        setEditingId(intent.agentId);
      }
      if (intent.action === "create") {
        setActiveTab("agents");
        setCreating(true);
      } else if (intent.action === "import") {
        setActiveTab("agents");
        setImporting(true);
      }
    };
    applyPendingIntent();
    return subscribeWorkbenchNavigationIntent(applyPendingIntent);
  }, []);

  const visibleAgents = useMemo(
    () =>
      filterCollabAgents(
        agents,
        { query, scope: scopeFilter, status: statusFilter },
        repositories,
      ),
    [agents, query, scopeFilter, statusFilter, repositories],
  );

  const repoNameById = useMemo(
    () => new Map(repositories.map((repo) => [repo.id, repo.name])),
    [repositories],
  );

  const agentLinksById = useMemo(
    () =>
      indexAgentCapabilityLinks({
        agents,
        templates: workflowTemplates,
        graphsByWorkflowId: workflowGraphsByWorkflowId,
        automations,
      }),
    [agents, automations, workflowGraphsByWorkflowId, workflowTemplates],
  );

  const handleToggleStatus = useCallback(
    async (agent: CollabAgentSummary, enable: boolean) => {
      setBusyId(agent.id);
      try {
        const { profile } = await getCollabAgent(agent.id);
        await setCollabAgentStatus(agent.id, enable ? "enable" : "disable", profile.rowVersion);
        message.success(enable ? `已启用「${agent.name}」` : `已停用「${agent.name}」`);
        await load();
      } catch (e) {
        message.error(formatCollabError(e));
        await load();
      } finally {
        setBusyId(null);
      }
    },
    [load, message],
  );

  const handleArchive = useCallback(
    async (agent: CollabAgentSummary) => {
      setBusyId(agent.id);
      try {
        let { profile } = await getCollabAgent(agent.id);
        if (profile.status === "enabled") {
          profile = await setCollabAgentStatus(agent.id, "disable", profile.rowVersion);
        }
        await setCollabAgentStatus(agent.id, "archive", profile.rowVersion);
        message.success(`已归档「${agent.name}」，历史记录仍可查看`);
        await load();
      } catch (e) {
        message.error(formatCollabError(e));
        await load();
      } finally {
        setBusyId(null);
      }
    },
    [load, message],
  );

  const confirmArchive = useCallback(
    (agent: CollabAgentSummary) => {
      modal.confirm({
        title: `归档「${agent.name}」？`,
        content: "将停用并归档该智能体，历史记录仍可查看。",
        okText: "归档",
        cancelText: "取消",
        okButtonProps: { danger: true },
        onOk: () => handleArchive(agent),
      });
    },
    [handleArchive, modal],
  );

  const handleOpenGlobalWorkspace = useCallback(
    (agentId: string) => {
      if (onOpenBot) {
        onOpenBot(agentId);
        return;
      }
      openGlobalAgent(agentId);
      onEnterChat?.();
    },
    [onEnterChat, onOpenBot],
  );

  const headerMoreMenu = useMemo<MenuProps>(
    () => ({
      items: [
        { key: "import", icon: <UploadOutlined />, label: "导入蓝图" },
        { type: "divider" },
        { key: "skills", icon: <ApiOutlined />, label: "技能中心" },
        { key: "mcp", icon: <ApiOutlined />, label: "MCP 中心" },
        { key: "workflows", icon: <BranchesOutlined />, label: "工作流" },
        { type: "divider" },
        { key: "refresh", icon: <ReloadOutlined />, label: "刷新列表" },
      ],
      onClick: ({ key }) => {
        if (key === "import") setImporting(true);
        else if (key === "skills") navigateWiseAuthor("skills");
        else if (key === "mcp") navigateWiseAuthor("mcp");
        else if (key === "workflows") navigateWiseWorkbench("workflows");
        else if (key === "refresh") void load();
      },
    }),
    [load],
  );

  const showScopeFilter =
    scopeFilter !== "all" || (activeGlobalCount > 0 && activeRepoCount > 0);
  const showStatusFilter =
    statusFilter !== "all" || disabledAgentCount > 0 || stats.archived > 0;
  const showSearch = activeAgentCount > 3 || Boolean(query);
  const showToolbar = showScopeFilter || showStatusFilter || showSearch;

  const statusOptions = useMemo(() => {
    const opts: { label: string; value: AgentStatusFilter }[] = [
      { label: "在用", value: "all" },
    ];
    if (disabledAgentCount > 0 || statusFilter === "enabled" || statusFilter === "disabled") {
      opts.push(
        { label: "已启用", value: "enabled" },
        { label: "已停用", value: "disabled" },
      );
    }
    if (stats.archived > 0 || statusFilter === "archived") {
      opts.push({ label: `已归档 (${stats.archived})`, value: "archived" });
    }
    return opts;
  }, [disabledAgentCount, stats.archived, statusFilter]);

  return (
    <div className="agents-workbench" aria-label="智能体工作台">
      <header className="agents-workbench__header">
        <div className="agents-workbench__header-left">
          <div className="agents-workbench__title-row">
            <span className="agents-workbench__title-icon">
              <CompassOutlined />
            </span>
            <Typography.Title level={4} className="agents-workbench__title">
              智能体
            </Typography.Title>
            {activeAgentCount > 0 ? (
              <span className="agents-workbench__stat-pill">
                已启用 <strong>{stats.enabled}</strong> / {activeAgentCount}
              </span>
            ) : null}
          </div>
        </div>

        <div className="agents-workbench__header-actions">
          <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => setCreating(true)}>
            新建智能体
          </Button>
          <Dropdown trigger={["click"]} menu={headerMoreMenu} placement="bottomRight">
            <Button size="small" icon={<MoreOutlined />} loading={loading} aria-label="更多操作">
              更多
            </Button>
          </Dropdown>
        </div>
      </header>

      <div className="agents-workbench__nav">
        <Segmented<AgentsTabKey>
          value={activeTab}
          onChange={setActiveTab}
          options={[
            {
              value: "agents",
              label: (
                <span className="agents-workbench__tab-label">
                  <CompassOutlined />
                  <span>全部智能体</span>
                  <Badge
                    count={activeAgentCount}
                    showZero
                    size="small"
                    color="var(--ant-color-fill-secondary)"
                    style={{ color: "var(--ant-color-text-secondary)", boxShadow: "none" }}
                  />
                </span>
              ),
            },
            {
              value: "groups",
              label: (
                <span className="agents-workbench__tab-label">
                  <TeamOutlined />
                  <span>智能体群组</span>
                </span>
              ),
            },
            {
              value: "a2a",
              label: (
                <span className="agents-workbench__tab-label">
                  <DeploymentUnitOutlined />
                  <span>A2A 互联</span>
                </span>
              ),
            },
            {
              value: "resources",
              label: (
                <span className="agents-workbench__tab-label">
                  <FolderOpenOutlined />
                  <span>共享资源</span>
                </span>
              ),
            },
            {
              value: "terminals",
              label: (
                <span className="agents-workbench__tab-label">
                  <CodeOutlined />
                  <span>终端角色</span>
                  {terminalCount > 0 ? (
                    <Badge
                      count={terminalCount}
                      size="small"
                      color="var(--ant-color-fill-secondary)"
                      style={{ color: "var(--ant-color-text-secondary)", boxShadow: "none" }}
                    />
                  ) : null}
                </span>
              ),
            },
          ]}
        />
      </div>

      <main className="agents-workbench__body">
        {activeTab === "agents" ? (
          <section className="agents-workbench__section" aria-label="智能体列表">
            {showToolbar ? (
              <div className="agents-workbench__toolbar">
                <Space wrap size={8}>
                  {showScopeFilter ? (
                    <Segmented<AgentScopeFilter>
                      size="small"
                      value={scopeFilter}
                      onChange={setScopeFilter}
                      options={[
                        { label: "全部范围", value: "all" },
                        { label: `全局 (${activeGlobalCount})`, value: "global" },
                        { label: `仓库 (${activeRepoCount})`, value: "repository" },
                      ]}
                    />
                  ) : null}
                  {showStatusFilter ? (
                    <Segmented<AgentStatusFilter>
                      size="small"
                      value={statusFilter}
                      onChange={setStatusFilter}
                      options={statusOptions}
                    />
                  ) : null}
                </Space>

                {showSearch ? (
                  <Input
                    size="small"
                    allowClear
                    className="agents-workbench__search"
                    aria-label="搜索智能体"
                    placeholder="搜索名称、简介、引擎或绑定仓库"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                ) : null}
              </div>
            ) : null}

            {error ? (
              <Alert
                type="error"
                showIcon
                style={{ marginBottom: 12 }}
                message={`加载智能体失败：${error}`}
                action={
                  <Button size="small" onClick={() => void load()}>
                    重试
                  </Button>
                }
              />
            ) : null}

            {visibleAgents.length === 0 && !loading ? (
              <div className="agents-workbench__empty">
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={agents.length === 0 ? "还没有创建智能体" : "没有符合筛选条件的智能体"}
                >
                  {agents.length === 0 ? (
                    <Space>
                      <Button size="small" icon={<UploadOutlined />} onClick={() => setImporting(true)}>
                        从蓝图导入
                      </Button>
                      <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => setCreating(true)}>
                        新建智能体
                      </Button>
                    </Space>
                  ) : null}
                </Empty>
              </div>
            ) : (
              <div className="agents-workbench__grid">
                {visibleAgents.map((agent) => {
                  const status = agentStatusLabel(agent.status);
                  const boundRepoNames = [
                    ...new Set(
                      agent.bindings
                        .filter((b) => b.status === "active")
                        .map((b) => repoNameById.get(b.repositoryId) || `仓库 ${b.repositoryId}`),
                    ),
                  ];
                  const isArchived = agent.status === "archived";
                  const isBusy = busyId === agent.id;
                  const canEnterChat = agent.scope === "global" && !isArchived;
                  const engineLabel = engineDisplayBadge(agent.engineId).label;
                  const scopeLabel =
                    agent.scope === "global"
                      ? "独立工作目录"
                      : boundRepoNames.length > 0
                        ? boundRepoNames.join("、")
                        : "未绑定仓库";

                  return (
                    <article
                      key={agent.id}
                      className={`agents-workbench__card agents-workbench__card--interactive${
                        isArchived ? " agents-workbench__card--archived" : ""
                      }`}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        if (canEnterChat) handleOpenGlobalWorkspace(agent.id);
                        else setEditingId(agent.id);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          if (canEnterChat) handleOpenGlobalWorkspace(agent.id);
                          else setEditingId(agent.id);
                        }
                      }}
                    >
                      <div className="agents-workbench__card-head">
                        <div className="agents-workbench__card-identity">
                          <span
                            className="agents-workbench__dot"
                            style={{ background: agent.avatarColor ?? "var(--ant-color-primary)" }}
                          />
                          <span className="agents-workbench__card-name">{agent.name}</span>
                          {agent.scope !== "global" ? (
                            <Tag bordered={false} color="cyan">
                              仓库
                            </Tag>
                          ) : null}
                          {agent.status === "enabled" ? (
                            <Tooltip title="已加入全局 A2A 网络，点击打开 A2A 交互控制台">
                              <Tag
                                bordered={false}
                                color="geekblue"
                                icon={<DeploymentUnitOutlined />}
                                style={{ cursor: "pointer", margin: 0 }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setA2aConsoleTargetId(`local:${agent.id}`);
                                  setActiveTab("a2a");
                                }}
                              >
                                A2A 联通
                              </Tag>
                            </Tooltip>
                          ) : null}
                          {isArchived ? (
                            <Tag bordered={false} color={status.tone}>
                              {status.label}
                            </Tag>
                          ) : null}
                        </div>

                        {!isArchived ? (
                          <div onClick={(e) => e.stopPropagation()}>
                            <Tooltip title={agent.status === "enabled" ? "停用智能体" : "启用智能体"}>
                              <Switch
                                size="small"
                                checked={agent.status === "enabled"}
                                loading={isBusy}
                                aria-label={`${agent.name} 启用状态`}
                                onChange={(checked) => void handleToggleStatus(agent, checked)}
                              />
                            </Tooltip>
                          </div>
                        ) : null}
                      </div>

                      {agent.description ? (
                        <p className="agents-workbench__card-desc">{agent.description}</p>
                      ) : null}

                      <div className="agents-workbench__card-meta">
                        <span>{engineLabel}</span>
                        <span aria-hidden>·</span>
                        <span>{scopeLabel}</span>
                      </div>

                      {(() => {
                        const links = agentLinksById[agent.id];
                        const wfRefs = links?.workflows ?? [];
                        const autoCount = links?.automations.length ?? 0;
                        if (wfRefs.length === 0 && autoCount === 0) return null;
                        return (
                          <div
                            style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 2 }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            {wfRefs.map((ref) => (
                              <Tooltip
                                key={ref.workflowId}
                                title={`点击在工作流画布中打开「${ref.workflowName}」（节点：${ref.nodeLabels.join("、")}）`}
                              >
                                <Tag
                                  color="blue"
                                  bordered={false}
                                  icon={<BranchesOutlined />}
                                  style={{ cursor: "pointer", margin: 0 }}
                                  onClick={() =>
                                    navigateWiseWorkbench("workflows", {
                                      tab: "workflows",
                                      workflowId: ref.workflowId,
                                    })
                                  }
                                >
                                  工作流：{ref.workflowName}
                                </Tag>
                              </Tooltip>
                            ))}
                            {autoCount > 0 ? (
                              <Tag
                                color="purple"
                                bordered={false}
                                icon={<ClockCircleOutlined />}
                                style={{ cursor: "pointer", margin: 0 }}
                                onClick={() =>
                                  navigateWiseWorkbench("scheduled-tasks", {
                                    tab: "agent",
                                    agentId: agent.id,
                                  })
                                }
                              >
                                自动化规则 {autoCount}
                              </Tag>
                            ) : null}
                          </div>
                        );
                      })()}

                      <div
                        className="agents-workbench__card-actions"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {canEnterChat ? (
                          <Button
                            size="small"
                            type="primary"
                            ghost
                            icon={<MessageOutlined />}
                            onClick={() => handleOpenGlobalWorkspace(agent.id)}
                          >
                            进入对话
                          </Button>
                        ) : null}
                        <Button
                          size="small"
                          type={canEnterChat ? "text" : "default"}
                          icon={<EditOutlined />}
                          onClick={() => setEditingId(agent.id)}
                        >
                          配置
                        </Button>
                        {!isArchived ? (
                          <Dropdown
                            trigger={["click"]}
                            placement="bottomRight"
                            menu={{
                              items: [
                                {
                                  key: "copy-a2a-card",
                                  icon: <CopyOutlined />,
                                  label: "复制 A2A Card 地址",
                                },
                                {
                                  key: "open-a2a",
                                  icon: <DeploymentUnitOutlined />,
                                  label: "通过 A2A 调试调用",
                                },
                                { type: "divider" },
                                {
                                  key: "archive",
                                  icon: <DeleteOutlined />,
                                  label: "归档智能体",
                                  danger: true,
                                },
                              ],
                              onClick: ({ key }) => {
                                if (key === "copy-a2a-card") {
                                  void getA2aServerStatus()
                                    .then((st) =>
                                      navigator.clipboard.writeText(
                                        `${st.baseUrl}/a2a/agents/${agent.id}/.well-known/agent-card.json`,
                                      ),
                                    )
                                    .then(() =>
                                      message.success(`已复制「${agent.name}」的 A2A Card 地址`),
                                    )
                                    .catch(() => message.error("复制 A2A 地址失败"));
                                } else if (key === "open-a2a") {
                                  setA2aConsoleTargetId(`local:${agent.id}`);
                                  setActiveTab("a2a");
                                } else if (key === "archive") {
                                  confirmArchive(agent);
                                }
                              },
                            }}
                          >
                            <Button
                              size="small"
                              type="text"
                              className="agents-workbench__card-more"
                              icon={<MoreOutlined />}
                              loading={isBusy}
                              aria-label={`${agent.name} 更多操作`}
                            />
                          </Dropdown>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        ) : null}

        {activeTab === "groups" ? (
          <section className="agents-workbench__section" aria-label="智能体群组">
            <div className="agents-workbench__panel-card">
              <CollabGroupsHubSection />
            </div>
          </section>
        ) : null}

        {activeTab === "a2a" ? (
          <section className="agents-workbench__section" aria-label="A2A 互联">
            <A2aHubSection
              localAgents={agents}
              initialConsoleTargetId={a2aConsoleTargetId}
              onConsoleTargetConsumed={() => setA2aConsoleTargetId(null)}
            />
          </section>
        ) : null}

        {activeTab === "resources" ? (
          <section className="agents-workbench__section" aria-label="共享资源">
            <div className="agents-workbench__panel-card">
              <CollabResourcesHubSection />
            </div>
          </section>
        ) : null}

        {activeTab === "terminals" ? (
          <section className="agents-workbench__section" aria-label="终端角色">
            {employeeConfigProps ? (
              <div className="agents-workbench__panel-card">
                <EmployeeConfigModal {...employeeConfigProps} open inline />
              </div>
            ) : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="终端角色配置暂不可用" />
            )}
          </section>
        ) : null}
      </main>

      <CollabAgentCreateModal
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(id) => {
          setCreating(false);
          setEditingId(id);
          void load();
        }}
      />
      <BotBlueprintImportModal
        open={importing}
        onClose={() => setImporting(false)}
        onImported={(id) => {
          setImporting(false);
          void load();
          handleOpenGlobalWorkspace(id);
        }}
      />
      <CollabAgentEditorDrawer
        open={editingId != null}
        agentId={editingId}
        onClose={() => {
          setEditingId(null);
          void load();
        }}
        onDuplicated={(id) => {
          void load();
          setEditingId(id);
        }}
      />
    </div>
  );
});
