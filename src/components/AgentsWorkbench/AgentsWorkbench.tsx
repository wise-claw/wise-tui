import { memo, useCallback, useEffect, useMemo, useState, type ComponentProps } from "react";
import {
  App,
  Alert,
  Badge,
  Button,
  Empty,
  Input,
  Popconfirm,
  Segmented,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  ApiOutlined,
  BranchesOutlined,
  ClockCircleOutlined,
  CodeOutlined,
  CompassOutlined,
  DeleteOutlined,
  EditOutlined,
  FolderOpenOutlined,
  MessageOutlined,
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
import { WiseCapabilityLoopBar } from "../shared/WiseCapabilityLoopBar";
import {
  agentStatusLabel,
  DISPATCH_MODE_LABELS,
  formatCollabError,
  getCollabAgent,
  listCollabAgents,
  onCollabChanged,
  setCollabAgentStatus,
} from "../../services/collaboration";
import { executionEngineDisplayName } from "../../constants/sessionExecutionEngine";
import { openGlobalAgent } from "../../stores/collabGroupNavigationStore";
import { CollabAgentCreateModal } from "../Collaboration/agents/CollabAgentCreateModal";
import { CollabAgentEditorDrawer } from "../Collaboration/agents/CollabAgentEditorDrawer";
import { BotBlueprintImportModal } from "../Collaboration/agents/BotBlueprintModal";
import { CollabGroupsHubSection } from "../Collaboration/groups/CollabGroupsHubSection";
import { CollabResourcesHubSection } from "../Collaboration/resources/CollabResourcesHubSection";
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

type AgentsTabKey = "agents" | "groups" | "resources" | "terminals";

export const AgentsWorkbench = memo(function AgentsWorkbench({
  repositories,
  employeeConfigProps,
  workflowTemplates = [],
  workflowGraphsByWorkflowId = {},
  onEnterChat,
  onOpenBot,
}: AgentsWorkbenchProps) {
  const { message } = App.useApp();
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
        intent.tab === "resources" ||
        intent.tab === "terminals"
      ) {
        setActiveTab(intent.tab);
      }
      if (intent.agentId) {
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
            <div className="agents-workbench__stats">
              <span className="agents-workbench__stat-pill">
                已启用 <strong>{stats.enabled}</strong> / {activeAgentCount}
              </span>
              <span className="agents-workbench__stat-pill">
                全局 <strong>{stats.globalCount}</strong> · 仓库 <strong>{stats.repoCount}</strong>
              </span>
              <span className="agents-workbench__stat-pill">
                终端角色 <strong>{terminalCount}</strong>
              </span>
            </div>
          </div>
          <p className="agents-workbench__subtitle">
            统一管理全局智能体、仓库智能体、协作群组、共享资源与工作流终端角色。
          </p>
        </div>

        <div className="agents-workbench__header-actions">
          <Button size="small" icon={<ApiOutlined />} onClick={() => navigateWiseAuthor("skills")}>
            技能中心
          </Button>
          <Button size="small" icon={<ApiOutlined />} onClick={() => navigateWiseAuthor("mcp")}>
            MCP 中心
          </Button>
          <Button size="small" icon={<BranchesOutlined />} onClick={() => navigateWiseWorkbench("workflows")}>
            工作流
          </Button>
          <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
            刷新
          </Button>
          <Button size="small" icon={<UploadOutlined />} onClick={() => setImporting(true)}>
            导入蓝图
          </Button>
          <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => setCreating(true)}>
            新建智能体
          </Button>
        </div>
      </header>

      <WiseCapabilityLoopBar activeStage="agents" compact />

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
                  <Badge
                    count={terminalCount}
                    showZero
                    size="small"
                    color="var(--ant-color-fill-secondary)"
                    style={{ color: "var(--ant-color-text-secondary)", boxShadow: "none" }}
                  />
                </span>
              ),
            },
          ]}
        />
      </div>

      <main className="agents-workbench__body">
        {activeTab === "agents" ? (
          <section className="agents-workbench__section" aria-label="智能体列表">
            <div className="agents-workbench__toolbar">
              <Space wrap size={8}>
                <Segmented<AgentScopeFilter>
                  size="small"
                  value={scopeFilter}
                  onChange={setScopeFilter}
                  options={[
                    { label: "全部范围", value: "all" },
                    { label: `全局 (${stats.globalCount})`, value: "global" },
                    { label: `仓库 (${stats.repoCount})`, value: "repository" },
                  ]}
                />
                <Segmented<AgentStatusFilter>
                  size="small"
                  value={statusFilter}
                  onChange={setStatusFilter}
                  options={[
                    { label: "在用", value: "all" },
                    { label: "已启用", value: "enabled" },
                    { label: "已停用", value: "disabled" },
                    { label: `已归档 (${stats.archived})`, value: "archived" },
                  ]}
                />
              </Space>

              <Input
                size="small"
                allowClear
                className="agents-workbench__search"
                aria-label="搜索智能体"
                placeholder="搜索名称、简介、引擎或绑定仓库"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>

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

                  return (
                    <article
                      key={agent.id}
                      className={`agents-workbench__card${isArchived ? " agents-workbench__card--archived" : ""}`}
                    >
                      <div className="agents-workbench__card-head">
                        <div className="agents-workbench__card-identity">
                          <span
                            className="agents-workbench__dot"
                            style={{ background: agent.avatarColor ?? "var(--ant-color-primary)" }}
                          />
                          <button
                            type="button"
                            className="agents-workbench__card-name"
                            onClick={() => setEditingId(agent.id)}
                          >
                            {agent.name}
                          </button>
                          <Tag bordered={false} color={agent.scope === "global" ? "blue" : "cyan"}>
                            {agent.scope === "global" ? "全局" : "仓库"}
                          </Tag>
                          <Tag bordered={false} color={status.tone}>
                            {status.label}
                          </Tag>
                        </div>

                        {!isArchived ? (
                          <Tooltip title={agent.status === "enabled" ? "停用智能体" : "启用智能体"}>
                            <Switch
                              size="small"
                              checked={agent.status === "enabled"}
                              loading={isBusy}
                              aria-label={`${agent.name} 启用状态`}
                              onChange={(checked) => void handleToggleStatus(agent, checked)}
                            />
                          </Tooltip>
                        ) : null}
                      </div>

                      {agent.description ? (
                        <p className="agents-workbench__card-desc">{agent.description}</p>
                      ) : null}

                      <div className="agents-workbench__card-meta">
                        <span>引擎：{executionEngineDisplayName(agent.engineId)}</span>
                        <span>模式：{DISPATCH_MODE_LABELS[agent.defaultMode]?.label ?? agent.defaultMode}</span>
                        <span>
                          范围：
                          {agent.scope === "global"
                            ? "独立工作目录"
                            : boundRepoNames.length > 0
                              ? boundRepoNames.join("、")
                              : "未绑定仓库"}
                        </span>
                      </div>

                      {(() => {
                        const links = agentLinksById[agent.id];
                        const wfRefs = links?.workflows ?? [];
                        const autoCount = links?.automations.length ?? 0;
                        if (wfRefs.length === 0 && autoCount === 0) return null;
                        return (
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                            {wfRefs.map((ref) => (
                              <Tooltip key={ref.workflowId} title={`点击在工作流画布中打开「${ref.workflowName}」（节点：${ref.nodeLabels.join("、")}）`}>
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

                      <div className="agents-workbench__card-actions">
                        {agent.scope === "global" && !isArchived ? (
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
                          icon={<EditOutlined />}
                          onClick={() => setEditingId(agent.id)}
                        >
                          配置
                        </Button>
                        {!isArchived ? (
                          <Popconfirm
                            title={`归档「${agent.name}」？`}
                            description="将停用并归档该智能体，保留历史记录。"
                            okText="归档"
                            cancelText="取消"
                            okButtonProps={{ danger: true }}
                            onConfirm={() => void handleArchive(agent)}
                          >
                            <Button size="small" danger type="text" icon={<DeleteOutlined />} loading={isBusy}>
                              归档
                            </Button>
                          </Popconfirm>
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
