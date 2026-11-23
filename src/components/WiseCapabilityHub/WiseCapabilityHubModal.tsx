import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  App,
  Button,
  Empty,
  Input,
  Modal,
  Select,
  Space,
  Spin,
  Tag,
  Typography,
} from "antd";
import type { InputRef } from "antd";
import {
  ApiOutlined,
  AppstoreOutlined,
  AuditOutlined,
  BranchesOutlined,
  BugOutlined,
  ClockCircleOutlined,
  CompassOutlined,
  EditOutlined,
  FileSearchOutlined,
  GatewayOutlined,
  InboxOutlined,
  MessageOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SearchOutlined,
  SendOutlined,
  ToolOutlined,
} from "@ant-design/icons";
import { IconAgent } from "../icons/IconAgent";
import type { Repository, WorkflowTaskItem, WorkflowTemplateItem } from "../../types";
import type { CollabAgentSummary } from "../../types/collaboration";
import type { WorkflowNotifyChannel } from "../../types/workflowNodes";
import { openCodeReviewDrawer } from "../../constants/workflowUiEvents";
import { listCollabAgents } from "../../services/collaboration";
import { listAgentAutomations, type AgentAutomation } from "../../services/collaboration/agentAutomations";
import { loadUnifiedScheduledTasks, type UnifiedScheduledTask } from "../../services/unifiedScheduledTasks";
import { getWorktreeInboxSummary } from "../../services/worktreeInbox";
import { getIncidentSummary } from "../../services/incidentPipeline";
import {
  loadWiseAvailableCapabilities,
  summarizeWiseCapabilityOverview,
  type WiseAvailableCapabilities,
} from "../../services/wiseCapabilityGraph";
import {
  executeWorkflowChannelNotify,
  WORKFLOW_NOTIFY_CHANNEL_LABELS,
} from "../../services/workflowChannelNotify";
import { navigateWiseAuthor, navigateWiseWorkbench } from "../../services/wiseUiNavigation";
import { updateWiseWorkbenchPulse } from "../../stores/wiseWorkbenchPulseStore";
import {
  buildWiseCapabilityHubCatalog,
  filterWiseCapabilityHubItems,
  type CapabilityHubAction,
  type CapabilityHubItem,
} from "./wiseCapabilityHubCatalog";
import "./WiseCapabilityHubModal.css";

export interface WiseCapabilityHubModalProps {
  open: boolean;
  initialQuery?: string;
  repositories: Repository[];
  activeRepositoryId: number | null;
  workflowTemplates: WorkflowTemplateItem[];
  workflowGraphStatusByWorkflowId: Record<string, string>;
  workflowTasks: WorkflowTaskItem[];
  onClose: () => void;
}

export const WiseCapabilityHubModal = memo(function WiseCapabilityHubModal({
  open,
  initialQuery = "",
  repositories,
  activeRepositoryId,
  workflowTemplates,
  workflowGraphStatusByWorkflowId,
  workflowTasks,
  onClose,
}: WiseCapabilityHubModalProps) {
  const { message } = App.useApp();
  const inputRef = useRef<InputRef | null>(null);
  const [query, setQuery] = useState(initialQuery);
  const [activeIndex, setActiveIndex] = useState(0);
  const [loading, setLoading] = useState(false);

  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [scheduledTasks, setScheduledTasks] = useState<UnifiedScheduledTask[]>([]);
  const [agentAutomations, setAgentAutomations] = useState<AgentAutomation[]>([]);
  const [capabilities, setCapabilities] = useState<WiseAvailableCapabilities | null>(null);
  const [worktreeReadyCount, setWorktreeReadyCount] = useState(0);
  const [worktreeActiveCount, setWorktreeActiveCount] = useState(0);
  const [incidentActiveCount, setIncidentActiveCount] = useState(0);

  // 内置「全通道即时广播」面板
  const [broadcastMode, setBroadcastMode] = useState(false);
  const [broadcastChannel, setBroadcastChannel] = useState<WorkflowNotifyChannel>("all");
  const [broadcastTitle, setBroadcastTitle] = useState("Wise 工作台通知");
  const [broadcastBody, setBroadcastBody] = useState("");
  const [broadcastSending, setBroadcastSending] = useState(false);

  const activeRepository = useMemo(
    () => repositories.find((r) => r.id === activeRepositoryId) ?? repositories[0] ?? null,
    [activeRepositoryId, repositories],
  );

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    try {
      const repoPath = activeRepository?.path.trim() || undefined;
      const [agentList, schedRes, autoList, availCaps, wtSummary, incSummary] = await Promise.all([
        listCollabAgents(false).catch(() => [] as CollabAgentSummary[]),
        loadUnifiedScheduledTasks(repositories).catch(() => ({ tasks: [], failures: [] })),
        listAgentAutomations().catch(() => [] as AgentAutomation[]),
        loadWiseAvailableCapabilities().catch(() => null),
        getWorktreeInboxSummary(repoPath).catch(() => null),
        getIncidentSummary(repoPath).catch(() => null),
      ]);
      setAgents(agentList);
      setScheduledTasks(schedRes.tasks);
      setAgentAutomations(autoList);
      if (availCaps) setCapabilities(availCaps);
      const wtReady = wtSummary?.readyForReview ?? 0;
      const wtActive = (wtSummary?.running ?? 0) + (wtSummary?.healing ?? 0) + (wtSummary?.mergeQueued ?? 0);
      const incActive = (incSummary?.sensed ?? 0) + (incSummary?.active ?? 0) + (incSummary?.readyForReview ?? 0);
      setWorktreeReadyCount(wtReady);
      setWorktreeActiveCount(wtActive);
      setIncidentActiveCount(incActive);

      const enabledAgents = agentList.filter((a) => a.status === "enabled").length;
      const totalAgents = agentList.filter((a) => a.status !== "archived").length;
      const runningWf = workflowTasks.filter((t) => t.status === "in_progress").length;
      const publishedWf = workflowTemplates.filter(
        (t) => (workflowGraphStatusByWorkflowId[t.id] ?? "").toLowerCase() === "published",
      ).length;
      updateWiseWorkbenchPulse({
        enabledAgentCount: enabledAgents,
        totalAgentCount: totalAgents,
        skillCount: availCaps?.skills.length ?? 0,
        mcpCount: availCaps?.mcpServers.filter((s) => s.enabled).length ?? 0,
        workflowCount: workflowTemplates.length,
        publishedWorkflowCount: publishedWf,
        runningWorkflowCount: runningWf,
        scheduledTaskCount: schedRes.tasks.length,
        workflowBoundScheduleCount: schedRes.tasks.filter((e) => Boolean(e.task.workflowId?.trim())).length,
        agentAutomationCount: autoList.length,
        configuredChannelCount:
          (availCaps?.channels.configuredOutboundCount ?? 0) +
          (availCaps?.channels.connectedGatewayCount ?? 0),
        connectedGatewayCount: availCaps?.channels.connectedGatewayCount ?? 0,
        webhookBridgeReady: Boolean(availCaps?.channels.webhookBaseUrl),
        worktreeReadyForReviewCount: wtReady,
        worktreeActiveCount: wtActive,
        incidentActiveCount: incActive,
      });
    } finally {
      setLoading(false);
    }
  }, [activeRepository?.path, repositories, workflowGraphStatusByWorkflowId, workflowTasks, workflowTemplates]);

  useEffect(() => {
    if (!open) return;
    setQuery(initialQuery);
    setActiveIndex(0);
    setBroadcastMode(false);
    void loadSnapshot();
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 40);
    return () => window.clearTimeout(timer);
  }, [initialQuery, loadSnapshot, open]);

  const overview = useMemo(
    () =>
      summarizeWiseCapabilityOverview({
        agents,
        skills: capabilities?.skills ?? [],
        mcpServers: capabilities?.mcpServers ?? [],
        templates: workflowTemplates,
        graphStatusByWorkflowId: workflowGraphStatusByWorkflowId,
        workflowTasks,
        scheduledTasks,
        agentAutomations,
        channels: capabilities?.channels ?? null,
        worktreeReadyForReviewCount: worktreeReadyCount,
        worktreeActiveCount,
        incidentActiveCount,
      }),
    [
      agentAutomations,
      agents,
      capabilities,
      incidentActiveCount,
      scheduledTasks,
      workflowGraphStatusByWorkflowId,
      workflowTasks,
      workflowTemplates,
      worktreeActiveCount,
      worktreeReadyCount,
    ],
  );

  const catalog = useMemo(
    () =>
      buildWiseCapabilityHubCatalog({
        agents,
        workflows: workflowTemplates,
        workflowStatusById: workflowGraphStatusByWorkflowId,
        scheduledTasks,
        agentAutomations,
        channels: capabilities?.channels ?? null,
        overview,
        hasActiveRepository: Boolean(activeRepository?.path.trim()),
      }),
    [
      activeRepository?.path,
      agentAutomations,
      agents,
      capabilities?.channels,
      overview,
      scheduledTasks,
      workflowGraphStatusByWorkflowId,
      workflowTemplates,
    ],
  );

  const filteredItems = useMemo(
    () => filterWiseCapabilityHubItems(catalog, query),
    [catalog, query],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const executeAction = useCallback(
    (action: CapabilityHubAction) => {
      if (action.kind === "broadcast") {
        setBroadcastMode(true);
        return;
      }
      if (action.kind === "code-review") {
        if (!activeRepository?.path.trim()) {
          onClose();
          navigateWiseAuthor("code-review");
          return;
        }
        onClose();
        openCodeReviewDrawer({
          repositoryPath: activeRepository.path.trim(),
          repositoryName: activeRepository.name,
          executionEngine: activeRepository.executionEngine,
          autoStart: true,
          initialScope: "uncommitted",
        });
        return;
      }
      onClose();
      if (action.kind === "author") {
        navigateWiseAuthor(action.pane, action.query);
        return;
      }
      navigateWiseWorkbench(action.workbench, {
        tab: action.tab,
        workflowId: action.workflowId,
        agentId: action.agentId,
        action: action.action,
        query: action.query,
      });
    },
    [activeRepository, onClose],
  );

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!query.trim()) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (filteredItems.length === 0 ? 0 : (prev + 1) % filteredItems.length));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) =>
        filteredItems.length === 0 ? 0 : (prev - 1 + filteredItems.length) % filteredItems.length,
      );
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target: CapabilityHubItem | undefined = filteredItems[activeIndex];
      if (target) executeAction(target.primaryAction);
    }
  };

  const handleSendBroadcast = async () => {
    const body = broadcastBody.trim();
    if (!body) {
      message.warning("请输入要推送的消息内容");
      return;
    }
    setBroadcastSending(true);
    try {
      const res = await executeWorkflowChannelNotify(
        {
          channel: broadcastChannel,
          title: broadcastTitle.trim() || "Wise 工作台通知",
          message: body,
          continueOnError: true,
        },
        {},
      );
      if (res.ok) {
        message.success(res.summary || "消息已推送");
        setBroadcastBody("");
        setBroadcastMode(false);
      } else {
        message.warning(res.summary || "推送未成功，请检查远程入口配置");
      }
    } finally {
      setBroadcastSending(false);
    }
  };

  const showSearchResults = query.trim().length > 0;

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width={820}
      zIndex={1300}
      className="wise-cap-hub-modal"
      title={
        <Space size={8}>
          <AppstoreOutlined style={{ color: "var(--ant-color-primary)" }} />
          <span>Wise 能力指挥台</span>
          <Tag bordered={false} color="blue" style={{ margin: 0, fontSize: 11 }}>
            一体化全景入口
          </Tag>
        </Space>
      }
      destroyOnHidden
    >
      <div className="wise-cap-hub__search-bar">
        <Input
          ref={inputRef}
          allowClear
          size="middle"
          prefix={<SearchOutlined />}
          placeholder="搜索任意能力：工作台、Bot、智能体、工作流、定时任务、钉钉/飞书/企微、Skills、MCP、Worktree…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            if (broadcastMode) setBroadcastMode(false);
          }}
          onKeyDown={handleSearchKeyDown}
        />
        <Button
          size="middle"
          icon={<ReloadOutlined />}
          loading={loading}
          onClick={() => void loadSnapshot()}
          title="刷新全局能力状态"
        />
      </div>

      {broadcastMode ? (
        <div className="wise-cap-hub__broadcast">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <Space size={6}>
              <SendOutlined style={{ color: "var(--ant-color-primary)" }} />
              <Typography.Text strong>全通道即时推送</Typography.Text>
            </Space>
            <Button size="small" type="text" onClick={() => setBroadcastMode(false)}>
              返回能力全景
            </Button>
          </div>
          <Space wrap size={8}>
            <Select<WorkflowNotifyChannel>
              size="small"
              style={{ width: 180 }}
              value={broadcastChannel}
              onChange={setBroadcastChannel}
              options={(Object.keys(WORKFLOW_NOTIFY_CHANNEL_LABELS) as WorkflowNotifyChannel[]).map((ch) => ({
                value: ch,
                label: WORKFLOW_NOTIFY_CHANNEL_LABELS[ch],
              }))}
            />
            <Input
              size="small"
              style={{ width: 260 }}
              value={broadcastTitle}
              onChange={(e) => setBroadcastTitle(e.target.value)}
              placeholder="消息标题"
            />
            <Button
              size="small"
              type="link"
              onClick={() => executeAction({ kind: "workbench", workbench: "channels" })}
            >
              配置通道
            </Button>
          </Space>
          <Input.TextArea
            rows={4}
            value={broadcastBody}
            onChange={(e) => setBroadcastBody(e.target.value)}
            placeholder="输入要推送到钉钉 / 飞书 / 企业微信 / Telegram 的通知内容（支持 Markdown）…"
          />
          <Space>
            <Button
              type="primary"
              size="small"
              icon={<SendOutlined />}
              loading={broadcastSending}
              onClick={() => void handleSendBroadcast()}
            >
              立即发送
            </Button>
            <Button size="small" onClick={() => setBroadcastMode(false)}>
              取消
            </Button>
          </Space>
        </div>
      ) : showSearchResults ? (
        <div className="wise-cap-hub__results" role="listbox" aria-label="能力搜索结果">
          {filteredItems.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={`未找到与「${query.trim()}」匹配的 Wise 能力`}
            />
          ) : (
            filteredItems.map((item, idx) => (
              <div
                key={item.id}
                role="option"
                aria-selected={idx === activeIndex}
                className={`wise-cap-hub__result-row${idx === activeIndex ? " wise-cap-hub__result-row--active" : ""}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => executeAction(item.primaryAction)}
              >
                <div className="wise-cap-hub__result-main">
                  <div className="wise-cap-hub__result-title">
                    <span>{item.title}</span>
                    <Tag bordered={false} style={{ margin: 0, fontSize: 11 }}>
                      {item.categoryLabel}
                    </Tag>
                    {item.badge ? (
                      <Tag
                        bordered={false}
                        color={item.badgeTone ?? "default"}
                        style={{ margin: 0, fontSize: 11 }}
                      >
                        {item.badge}
                      </Tag>
                    ) : null}
                  </div>
                  <div className="wise-cap-hub__result-sub">{item.subtitle}</div>
                </div>
                {item.secondaryLabel && item.secondaryAction ? (
                  <Button
                    size="small"
                    type="default"
                    onClick={(e) => {
                      e.stopPropagation();
                      executeAction(item.secondaryAction!);
                    }}
                  >
                    {item.secondaryLabel}
                  </Button>
                ) : null}
              </div>
            ))
          )}
        </div>
      ) : (
        <Spin spinning={loading && !capabilities}>
          <div className="wise-cap-hub__panorama">
            {/* 1. 对话与研发工作区 */}
            <section className="wise-cap-hub__domain-card">
              <div className="wise-cap-hub__domain-head">
                <span className="wise-cap-hub__domain-title">
                  <span className="wise-cap-hub__domain-icon">
                    <MessageOutlined />
                  </span>
                  <span>1. 工作区对话与审查</span>
                </span>
                <Tag bordered={false} color="blue" style={{ margin: 0 }}>
                  {repositories.length} 仓库
                </Tag>
              </div>
              <p className="wise-cap-hub__domain-desc">
                多引擎 AI 对话、文件编辑、终端、Git 与代码审查，作为所有自动化与工作流的起点与归宿。
              </p>
              <div className="wise-cap-hub__domain-actions">
                <Button size="small" type="primary" ghost onClick={() => executeAction({ kind: "workbench", workbench: "chat" })}>
                  进入对话
                </Button>
                <Button size="small" icon={<AuditOutlined />} onClick={() => executeAction({ kind: "code-review" })}>
                  代码审查
                </Button>
                <Button size="small" icon={<FileSearchOutlined />} onClick={() => executeAction({ kind: "author", pane: "artifacts" })}>
                  产物检查台
                </Button>
              </div>
            </section>

            {/* 2. Bot 搭档与智能体供给 */}
            <section className="wise-cap-hub__domain-card">
              <div className="wise-cap-hub__domain-head">
                <span className="wise-cap-hub__domain-title">
                  <span className="wise-cap-hub__domain-icon">
                    <IconAgent />
                  </span>
                  <span>2. Bot 搭档与能力供给</span>
                </span>
                <Tag bordered={false} color="cyan" style={{ margin: 0 }}>
                  {overview.enabledAgentCount} 智能体 · {overview.skillCount} 技能 · {overview.mcpCount} MCP
                </Tag>
              </div>
              <p className="wise-cap-hub__domain-desc">
                持久化自主 Bot 搭档、仓库智能体、协作群组，并统一挂载 Skills、MCP 工具与多引擎执行环境。
              </p>
              <div className="wise-cap-hub__domain-actions">
                <Button size="small" type="primary" ghost icon={<IconAgent />} onClick={() => executeAction({ kind: "workbench", workbench: "bot" })}>
                  Bot 搭档
                </Button>
                <Button size="small" icon={<CompassOutlined />} onClick={() => executeAction({ kind: "workbench", workbench: "agents" })}>
                  智能体中心
                </Button>
                <Button size="small" icon={<ToolOutlined />} onClick={() => executeAction({ kind: "author", pane: "skills" })}>
                  Skills
                </Button>
                <Button size="small" icon={<ApiOutlined />} onClick={() => executeAction({ kind: "author", pane: "mcp" })}>
                  MCP
                </Button>
              </div>
            </section>

            {/* 3. 工作流编排与运行 */}
            <section className="wise-cap-hub__domain-card">
              <div className="wise-cap-hub__domain-head">
                <span className="wise-cap-hub__domain-title">
                  <span className="wise-cap-hub__domain-icon">
                    <BranchesOutlined />
                  </span>
                  <span>3. 工作流编排与运行</span>
                </span>
                <Tag bordered={false} color={overview.runningWorkflowTaskCount > 0 ? "processing" : "default"} style={{ margin: 0 }}>
                  {overview.publishedWorkflowCount}/{overview.workflowCount} 已发布 · {overview.runningWorkflowTaskCount} 运行中
                </Tag>
              </div>
              <p className="wise-cap-hub__domain-desc">
                将智能体、助手、Skills/MCP、条件分支、人工审批与通道通知串联为可复用的可视化执行流。
              </p>
              <div className="wise-cap-hub__domain-actions">
                <Button size="small" type="primary" ghost icon={<BranchesOutlined />} onClick={() => executeAction({ kind: "workbench", workbench: "workflows", tab: "workflows" })}>
                  工作流画布
                </Button>
                <Button size="small" icon={<PlayCircleOutlined />} onClick={() => executeAction({ kind: "workbench", workbench: "workflows", tab: "runs" })}>
                  运行监控
                </Button>
                <Button size="small" onClick={() => executeAction({ kind: "workbench", workbench: "workflows", tab: "hooks" })}>
                  事件钩子
                </Button>
              </div>
            </section>

            {/* 4. 定时与事件自动化 */}
            <section className="wise-cap-hub__domain-card">
              <div className="wise-cap-hub__domain-head">
                <span className="wise-cap-hub__domain-title">
                  <span className="wise-cap-hub__domain-icon">
                    <ClockCircleOutlined />
                  </span>
                  <span>4. 定时与事件自动化</span>
                </span>
                <Tag bordered={false} color="purple" style={{ margin: 0 }}>
                  {overview.scheduledTaskCount} 定时 · {overview.agentAutomationCount} 规则
                </Tag>
              </div>
              <p className="wise-cap-hub__domain-desc">
                通过 Cron 计划、内部事件与本地 HTTP Webhook 桥接，无人值守地触发工作流与智能体任务。
              </p>
              <div className="wise-cap-hub__domain-actions">
                <Button size="small" type="primary" ghost icon={<ClockCircleOutlined />} onClick={() => executeAction({ kind: "workbench", workbench: "scheduled-tasks", tab: "directory" })}>
                  目录定时任务
                </Button>
                <Button size="small" onClick={() => executeAction({ kind: "workbench", workbench: "scheduled-tasks", tab: "agent" })}>
                  智能体自动化
                </Button>
                <Button size="small" onClick={() => executeAction({ kind: "workbench", workbench: "scheduled-tasks", tab: "control" })}>
                  调度总控
                </Button>
              </div>
            </section>

            {/* 5. 远程入口与全通道推送 */}
            <section className="wise-cap-hub__domain-card">
              <div className="wise-cap-hub__domain-head">
                <span className="wise-cap-hub__domain-title">
                  <span className="wise-cap-hub__domain-icon">
                    <GatewayOutlined />
                  </span>
                  <span>5. 远程入口与全通道推送</span>
                </span>
                <Tag bordered={false} color={overview.configuredChannelCount > 0 ? "success" : "default"} style={{ margin: 0 }}>
                  {overview.configuredChannelCount} 通道就绪
                </Tag>
              </div>
              <p className="wise-cap-hub__domain-desc">
                统一接入钉钉、飞书、企业微信、Telegram、WebSocket 与 Webhook，实现远程触发与结果回执。
              </p>
              <div className="wise-cap-hub__domain-actions">
                <Button size="small" type="primary" ghost icon={<GatewayOutlined />} onClick={() => executeAction({ kind: "workbench", workbench: "channels" })}>
                  管理通道
                </Button>
                <Button size="small" icon={<SendOutlined />} onClick={() => setBroadcastMode(true)}>
                  即时推送
                </Button>
                <Button size="small" onClick={() => executeAction({ kind: "workbench", workbench: "channels", tab: "dingtalk" })}>
                  钉钉
                </Button>
                <Button size="small" onClick={() => executeAction({ kind: "workbench", workbench: "channels", tab: "feishu" })}>
                  飞书
                </Button>
              </div>
            </section>

            {/* 6. 质量闭环与内容创作 */}
            <section className="wise-cap-hub__domain-card">
              <div className="wise-cap-hub__domain-head">
                <span className="wise-cap-hub__domain-title">
                  <span className="wise-cap-hub__domain-icon">
                    <BugOutlined />
                  </span>
                  <span>6. 质量闭环与内容交付</span>
                </span>
                <Tag
                  bordered={false}
                  color={overview.worktreeReadyForReviewCount + overview.incidentActiveCount > 0 ? "warning" : "default"}
                  style={{ margin: 0 }}
                >
                  {overview.worktreeReadyForReviewCount} 待验收 · {overview.incidentActiveCount} 异常
                </Tag>
              </div>
              <p className="wise-cap-hub__domain-desc">
                Worktree 多路并行验收、Chrome 异常感知修复闭环与 AI 写作工坊，将产出直接沉淀并分发。
              </p>
              <div className="wise-cap-hub__domain-actions">
                <Button size="small" type="primary" ghost icon={<InboxOutlined />} onClick={() => executeAction({ kind: "workbench", workbench: "workflows", tab: "worktree-inbox" })}>
                  并行验收
                </Button>
                <Button size="small" icon={<BugOutlined />} onClick={() => executeAction({ kind: "workbench", workbench: "workflows", tab: "incident-pipeline" })}>
                  感知修复
                </Button>
                <Button size="small" icon={<EditOutlined />} onClick={() => executeAction({ kind: "workbench", workbench: "writing" })}>
                  写作工坊
                </Button>
              </div>
            </section>
          </div>
        </Spin>
      )}

      <div className="wise-cap-hub__footer">
        <span>输入关键词快速检索工作台、Bot、工作流、定时任务与远程通道</span>
        <Space size={6}>
          <span className="wise-cap-hub__kbd">↑ / ↓ 选择</span>
          <span className="wise-cap-hub__kbd">Enter 直达</span>
          <span className="wise-cap-hub__kbd">⌘⇧K 唤起</span>
        </Space>
      </div>
    </Modal>
  );
});
