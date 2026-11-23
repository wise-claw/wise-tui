import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { Badge, Button, Empty, Input, Segmented, Space, Typography } from "antd";
import {
  ApartmentOutlined,
  BranchesOutlined,
  BugOutlined,
  DeploymentUnitOutlined,
  HistoryOutlined,
  InboxOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import type {
  Repository,
  WorkflowGraph,
  WorkflowRuntimeStepSnapshot,
  WorkflowTaskItem,
} from "../../types";
import type { CollabAgentSummary } from "../../types/collaboration";
import type { AgentAutomation } from "../../services/collaboration/agentAutomations";
import { listAgentAutomations } from "../../services/collaboration/agentAutomations";
import { listCollabAgents } from "../../services/collaboration";
import { getIncidentSummary } from "../../services/incidentPipeline";
import { getWorktreeInboxSummary } from "../../services/worktreeInbox";
import { loadUnifiedScheduledTasks, type UnifiedScheduledTask } from "../../services/unifiedScheduledTasks";
import {
  indexWorkflowCapabilityLinks,
  loadWiseAvailableCapabilities,
  summarizeWiseCapabilityOverview,
  type WiseAvailableCapabilities,
} from "../../services/wiseCapabilityGraph";
import {
  consumeWorkbenchNavigationIntent,
  peekWorkbenchNavigationIntent,
  subscribeWorkbenchNavigationIntent,
} from "../../stores/workbenchNavigationIntentStore";
import { updateWiseWorkbenchPulse } from "../../stores/wiseWorkbenchPulseStore";
import { WorkflowConfigModal } from "../WorkflowConfigModal";
import type { RunWorkflowNowInput, RunWorkflowNowResult } from "../WorkflowConfigModal/WorkflowRunNowModal";
import { ClaudeHooksConfigPanel, type ClaudeHooksConfigPanelHandle } from "../ClaudeHooksConfigPanel";
import { WorktreeInboxPanel } from "../WorktreeInboxPanel/WorktreeInboxPanel";
import { IncidentPipelinePanel } from "../IncidentPipelinePanel/IncidentPipelinePanel";
import { WiseCapabilityLoopBar } from "./WiseCapabilityLoopBar";
import { WorkflowRunsPanel } from "./WorkflowRunsPanel";
import "./WorkflowsWorkbench.css";

export interface WorkflowsWorkbenchProps {
  workflowConfigProps: ComponentProps<typeof WorkflowConfigModal> | null;
  repositories: Repository[];
  activeRepositoryId: number | null;
  repositoryPath?: string | null;
  workflowTasks?: WorkflowTaskItem[];
  workflowGraphsByWorkflowId?: Record<string, WorkflowGraph>;
  workflowGraphStatusByWorkflowId?: Record<string, string>;
  workflowRuntimeSnapshotsByTaskId?: Record<string, WorkflowRuntimeStepSnapshot[]>;
  onRunWorkflowNow?: (input: RunWorkflowNowInput) => Promise<RunWorkflowNowResult>;
  onOpenSessionInChat?: (sessionId: string) => void;
}

type WorkflowsTabKey = "workflows" | "runs" | "hooks" | "worktree-inbox" | "incident-pipeline";

const VALID_TABS = new Set<WorkflowsTabKey>([
  "workflows",
  "runs",
  "hooks",
  "worktree-inbox",
  "incident-pipeline",
]);

export const WorkflowsWorkbench = memo(function WorkflowsWorkbench({
  workflowConfigProps,
  repositories,
  activeRepositoryId,
  repositoryPath,
  workflowTasks = [],
  workflowGraphsByWorkflowId = {},
  workflowGraphStatusByWorkflowId = {},
  workflowRuntimeSnapshotsByTaskId = {},
  onRunWorkflowNow,
  onOpenSessionInChat,
}: WorkflowsWorkbenchProps) {
  const [activeTab, setActiveTab] = useState<WorkflowsTabKey>("workflows");
  const [hooksSearch, setHooksSearch] = useState("");
  const [focusWorkflowId, setFocusWorkflowId] = useState<string | null>(null);
  const [runWorkflowRequest, setRunWorkflowRequest] = useState<{ workflowId: string; nonce: number } | null>(null);
  const runRequestNonceRef = useRef(0);
  const hooksPanelRef = useRef<ClaudeHooksConfigPanelHandle | null>(null);

  const [scheduledTasks, setScheduledTasks] = useState<UnifiedScheduledTask[]>([]);
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [agentAutomations, setAgentAutomations] = useState<AgentAutomation[]>([]);
  const [capabilities, setCapabilities] = useState<WiseAvailableCapabilities | null>(null);
  const [worktreeSummary, setWorktreeSummary] = useState({ readyForReview: 0, active: 0 });
  const [incidentActiveCount, setIncidentActiveCount] = useState(0);

  const refreshCapabilityOverview = useCallback(async () => {
    const [schedRes, agentList, autoList, availCaps, wtSummary, incSummary] = await Promise.all([
      loadUnifiedScheduledTasks(repositories).catch(() => ({ tasks: [], failures: [] })),
      listCollabAgents(false).catch(() => [] as CollabAgentSummary[]),
      listAgentAutomations().catch(() => [] as AgentAutomation[]),
      loadWiseAvailableCapabilities().catch(() => null),
      getWorktreeInboxSummary(repositoryPath ?? undefined).catch(() => null),
      getIncidentSummary(repositoryPath ?? undefined).catch(() => null),
    ]);
    setScheduledTasks(schedRes.tasks);
    setAgents(agentList);
    setAgentAutomations(autoList);
    if (availCaps) setCapabilities(availCaps);
    if (wtSummary) {
      setWorktreeSummary({
        readyForReview: wtSummary.readyForReview ?? 0,
        active: (wtSummary.running ?? 0) + (wtSummary.healing ?? 0) + (wtSummary.mergeQueued ?? 0),
      });
    }
    if (incSummary) {
      setIncidentActiveCount((incSummary.sensed ?? 0) + (incSummary.active ?? 0) + (incSummary.readyForReview ?? 0));
    }
  }, [repositories, repositoryPath]);

  useEffect(() => {
    void refreshCapabilityOverview();
  }, [refreshCapabilityOverview]);

  useEffect(() => {
    const applyPendingIntent = () => {
      const peeked = peekWorkbenchNavigationIntent("workflows");
      if (!peeked) return;
      const intent = consumeWorkbenchNavigationIntent("workflows", peeked.id);
      if (!intent) return;
      if (intent.tab && VALID_TABS.has(intent.tab as WorkflowsTabKey)) {
        setActiveTab(intent.tab as WorkflowsTabKey);
      } else if (intent.workflowId) {
        setActiveTab("workflows");
      }
      if (intent.workflowId) {
        setFocusWorkflowId(intent.workflowId);
        if (intent.action === "run") {
          runRequestNonceRef.current += 1;
          setRunWorkflowRequest({
            workflowId: intent.workflowId,
            nonce: runRequestNonceRef.current,
          });
        }
      }
    };
    applyPendingIntent();
    return subscribeWorkbenchNavigationIntent(applyPendingIntent);
  }, []);

  const templateCount = workflowConfigProps?.templates.length ?? 0;
  const hooksRepositoryPath = repositoryPath?.trim() || undefined;

  const workflowLinkSummaries = useMemo(
    () =>
      indexWorkflowCapabilityLinks({
        templates: workflowConfigProps?.templates ?? [],
        graphsByWorkflowId: workflowGraphsByWorkflowId,
        scheduledTasks,
        workflowTasks,
      }),
    [workflowConfigProps?.templates, workflowGraphsByWorkflowId, scheduledTasks, workflowTasks],
  );

  const overview = useMemo(
    () =>
      summarizeWiseCapabilityOverview({
        agents,
        employees: workflowConfigProps?.employees ?? [],
        skills: capabilities?.skills ?? [],
        mcpServers: capabilities?.mcpServers ?? [],
        templates: workflowConfigProps?.templates ?? [],
        graphStatusByWorkflowId: workflowGraphStatusByWorkflowId,
        workflowTasks,
        scheduledTasks,
        agentAutomations,
        channels: capabilities?.channels ?? null,
        worktreeReadyForReviewCount: worktreeSummary.readyForReview,
        worktreeActiveCount: worktreeSummary.active,
        incidentActiveCount,
      }),
    [
      agents,
      agentAutomations,
      capabilities,
      incidentActiveCount,
      scheduledTasks,
      workflowConfigProps?.employees,
      workflowConfigProps?.templates,
      workflowGraphStatusByWorkflowId,
      workflowTasks,
      worktreeSummary,
    ],
  );

  const runningRunCount = overview.runningWorkflowTaskCount;

  useEffect(() => {
    updateWiseWorkbenchPulse({
      enabledAgentCount: overview.enabledAgentCount,
      totalAgentCount: overview.agentCount,
      skillCount: overview.skillCount,
      mcpCount: overview.mcpCount,
      workflowCount: overview.workflowCount,
      publishedWorkflowCount: overview.publishedWorkflowCount,
      runningWorkflowCount: overview.runningWorkflowTaskCount,
      scheduledTaskCount: overview.scheduledTaskCount,
      workflowBoundScheduleCount: overview.workflowBoundScheduleCount,
      agentAutomationCount: overview.agentAutomationCount,
      configuredChannelCount: overview.configuredChannelCount,
      connectedGatewayCount: capabilities?.channels.connectedGatewayCount ?? 0,
      webhookBridgeReady: overview.webhookBridgeReady,
      worktreeReadyForReviewCount: overview.worktreeReadyForReviewCount,
      worktreeActiveCount: overview.worktreeActiveCount,
      incidentActiveCount: overview.incidentActiveCount,
    });
  }, [capabilities?.channels.connectedGatewayCount, overview]);

  const activeLoopStage =
    activeTab === "worktree-inbox" || activeTab === "incident-pipeline" ? "delivery" : "workflows";

  return (
    <div className="workflows-workbench" aria-label="工作流工作台">
      <header className="workflows-workbench__header">
        <div className="workflows-workbench__header-left">
          <div className="workflows-workbench__title-row">
            <span className="workflows-workbench__title-icon">
              <BranchesOutlined />
            </span>
            <Typography.Title level={4} className="workflows-workbench__title">
              工作流
            </Typography.Title>
            <div className="workflows-workbench__stats">
              <span className="workflows-workbench__stat-pill">
                工作流模板 <strong>{templateCount}</strong>
              </span>
              <span className="workflows-workbench__stat-pill">
                运行记录 <strong>{workflowTasks.length}</strong>
              </span>
              <span className="workflows-workbench__stat-pill">
                关联仓库 <strong>{repositories.length}</strong>
              </span>
            </div>
          </div>
          <p className="workflows-workbench__subtitle">
            串联智能体、技能与 MCP、可视化工作流编排、定时与远程通道触发、Worktree 并行验收及感知修复闭环。
          </p>
        </div>

        {activeTab === "hooks" ? (
          <div className="workflows-workbench__header-actions">
            <Space size={8} wrap>
              <Input
                allowClear
                size="small"
                className="workflows-workbench__hooks-search"
                prefix={<SearchOutlined />}
                placeholder="搜索事件、匹配器或处理器"
                value={hooksSearch}
                onChange={(event) => setHooksSearch(event.target.value)}
              />
              <Button
                size="small"
                icon={<ReloadOutlined />}
                onClick={() => void hooksPanelRef.current?.refresh()}
              >
                刷新
              </Button>
              <Button
                size="small"
                type="primary"
                icon={<PlusOutlined />}
                onClick={() => hooksPanelRef.current?.openCreateModal()}
              >
                新增触发器
              </Button>
              <Button
                size="small"
                icon={<DeploymentUnitOutlined />}
                onClick={() => window.dispatchEvent(new CustomEvent("wise:open-hooks-flow"))}
              >
                事件流程
              </Button>
            </Space>
          </div>
        ) : (
          <div className="workflows-workbench__header-actions">
            <Button
              size="small"
              icon={<ReloadOutlined />}
              onClick={() => void refreshCapabilityOverview()}
            >
              刷新联动状态
            </Button>
          </div>
        )}
      </header>

      <WiseCapabilityLoopBar
        overview={overview}
        activeStage={activeLoopStage}
        onSelectLocalTab={setActiveTab}
      />

      <div className="workflows-workbench__nav">
        <Segmented<WorkflowsTabKey>
          value={activeTab}
          onChange={setActiveTab}
          options={[
            {
              value: "workflows",
              label: (
                <span className="workflows-workbench__tab-label">
                  <BranchesOutlined />
                  <span>工作流编排</span>
                  <Badge
                    count={templateCount}
                    showZero
                    size="small"
                    color="var(--ant-color-fill-secondary)"
                    style={{ color: "var(--ant-color-text-secondary)", boxShadow: "none" }}
                  />
                </span>
              ),
            },
            {
              value: "runs",
              label: (
                <span className="workflows-workbench__tab-label">
                  <HistoryOutlined />
                  <span>运行监控</span>
                  <Badge
                    count={runningRunCount > 0 ? runningRunCount : workflowTasks.length}
                    showZero
                    size="small"
                    color={runningRunCount > 0 ? "#1677ff" : "var(--ant-color-fill-secondary)"}
                    style={{
                      color: runningRunCount > 0 ? "#fff" : "var(--ant-color-text-secondary)",
                      boxShadow: "none",
                    }}
                  />
                </span>
              ),
            },
            {
              value: "hooks",
              label: (
                <span className="workflows-workbench__tab-label">
                  <ApartmentOutlined />
                  <span>事件钩子</span>
                </span>
              ),
            },
            {
              value: "worktree-inbox",
              label: (
                <span className="workflows-workbench__tab-label">
                  <InboxOutlined />
                  <span>并行与验收</span>
                  {worktreeSummary.readyForReview > 0 ? (
                    <Badge count={worktreeSummary.readyForReview} size="small" />
                  ) : null}
                </span>
              ),
            },
            {
              value: "incident-pipeline",
              label: (
                <span className="workflows-workbench__tab-label">
                  <BugOutlined />
                  <span>感知修复闭环</span>
                  {incidentActiveCount > 0 ? (
                    <Badge count={incidentActiveCount} size="small" />
                  ) : null}
                </span>
              ),
            },
          ]}
        />
      </div>

      <main className="workflows-workbench__body">
        {activeTab === "workflows" ? (
          <section className="workflows-workbench__section" aria-label="工作流编排">
            {workflowConfigProps ? (
              <div className="workflows-workbench__panel-card">
                <WorkflowConfigModal
                  {...workflowConfigProps}
                  open
                  inline
                  initialWorkflowId={focusWorkflowId ?? workflowConfigProps.initialWorkflowId ?? null}
                  runWorkflowRequest={runWorkflowRequest}
                  repositories={repositories}
                  activeRepositoryId={activeRepositoryId}
                  workflowLinkSummaries={workflowLinkSummaries}
                  onRunWorkflowNow={onRunWorkflowNow}
                  onOpenSessionInChat={onOpenSessionInChat}
                  onOpenRunsTab={() => setActiveTab("runs")}
                />
              </div>
            ) : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="工作流配置暂不可用" />
            )}
          </section>
        ) : null}

        {activeTab === "runs" ? (
          <section className="workflows-workbench__section" aria-label="运行监控">
            <WorkflowRunsPanel
              workflowTasks={workflowTasks}
              workflowTemplates={workflowConfigProps?.templates ?? []}
              workflowGraphsByWorkflowId={workflowGraphsByWorkflowId}
              workflowRuntimeSnapshotsByTaskId={workflowRuntimeSnapshotsByTaskId}
              employees={workflowConfigProps?.employees ?? []}
              onOpenSessionInChat={onOpenSessionInChat}
              onOpenWorkflowEditor={(workflowId) => {
                setFocusWorkflowId(workflowId);
                setActiveTab("workflows");
              }}
              onRerunWorkflow={
                onRunWorkflowNow
                  ? (workflowId) => {
                      setFocusWorkflowId(workflowId);
                      setActiveTab("workflows");
                      runRequestNonceRef.current += 1;
                      setRunWorkflowRequest({
                        workflowId,
                        nonce: runRequestNonceRef.current,
                      });
                    }
                  : undefined
              }
              onGoToWorkflows={() => setActiveTab("workflows")}
            />
          </section>
        ) : null}

        {activeTab === "hooks" ? (
          <section className="workflows-workbench__section" aria-label="事件钩子">
            <div className="workflows-workbench__panel-card">
              <ClaudeHooksConfigPanel
                repositoryPath={hooksRepositoryPath}
                active
                listSearch={hooksSearch}
                onBindActions={(actions) => {
                  hooksPanelRef.current = actions;
                }}
              />
            </div>
          </section>
        ) : null}

        {activeTab === "worktree-inbox" ? (
          <section className="workflows-workbench__section workflows-workbench__section--embedded" aria-label="并行与验收">
            <WorktreeInboxPanel
              repositories={repositories}
              activeRepositoryId={activeRepositoryId}
            />
          </section>
        ) : null}

        {activeTab === "incident-pipeline" ? (
          <section className="workflows-workbench__section workflows-workbench__section--embedded" aria-label="感知修复闭环">
            <IncidentPipelinePanel
              repositories={repositories}
              activeRepositoryId={activeRepositoryId}
            />
          </section>
        ) : null}
      </main>
    </div>
  );
});
