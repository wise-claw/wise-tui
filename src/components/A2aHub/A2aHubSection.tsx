import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  App,
  Button,
  Descriptions,
  Drawer,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import {
  ApiOutlined,
  ClearOutlined,
  CloudServerOutlined,
  CodeOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  EyeOutlined,
  FileTextOutlined,
  HistoryOutlined,
  MessageOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SendOutlined,
  SettingOutlined,
  StopOutlined,
  SyncOutlined,
} from "@ant-design/icons";
import type { CollabAgentSummary } from "../../types/collaboration";
import type {
  A2aConsoleTarget,
  A2aPushNotificationRecord,
  A2aRemoteAgent,
  A2aServerConfig,
  A2aServerStatus,
  A2aTaskRecord,
  LocalA2aCardsPayload,
} from "../../types/a2a";
import {
  a2aAuthLabel,
  a2aTaskStateMeta,
  buildA2aIntegrationSnippets,
  buildLocalAgentA2aTarget,
  cancelA2aTask,
  clearFinishedA2aTasks,
  deleteA2aRemoteAgent,
  extractTextFromA2aMessage,
  formatA2aDuration,
  formatA2aError,
  getA2aServerConfig,
  getA2aServerStatus,
  getA2aTask,
  getLocalA2aAgentCards,
  listA2aPushConfigs,
  listA2aRemoteAgents,
  listA2aTasks,
  onA2aTaskEvent,
  refreshA2aRemoteAgent,
  saveA2aRemoteAgent,
  startA2aServer,
  stopA2aServer,
} from "../../services/a2a";
import { A2aConsoleDrawer, type A2aConsoleInitialSession } from "./A2aConsoleDrawer";
import { A2aRemoteAgentModal } from "./A2aRemoteAgentModal";
import { A2aServerConfigDrawer } from "./A2aServerConfigDrawer";
import "./A2aHubSection.css";

export interface A2aHubSectionProps {
  localAgents?: CollabAgentSummary[];
  initialConsoleTargetId?: string | null;
  onConsoleTargetConsumed?: () => void;
}

type DirectionFilter = "all" | "outbound" | "inbound";
type TaskStateCategoryFilter = "all" | "active" | "completed" | "failed";

function formatShortTime(ms: number | null): string {
  if (!ms || ms <= 0) return "-";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const A2aHubSection = memo(function A2aHubSection({
  localAgents = [],
  initialConsoleTargetId = null,
  onConsoleTargetConsumed,
}: A2aHubSectionProps) {
  const { message } = App.useApp();
  const [serverStatus, setServerStatus] = useState<A2aServerStatus | null>(null);
  const [serverConfig, setServerConfig] = useState<A2aServerConfig | null>(null);
  const [remoteAgents, setRemoteAgents] = useState<A2aRemoteAgent[]>([]);
  const [tasks, setTasks] = useState<A2aTaskRecord[]>([]);
  const [directionFilter, setDirectionFilter] = useState<DirectionFilter>("all");
  const [stateFilter, setStateFilter] = useState<TaskStateCategoryFilter>("all");
  const [taskQuery, setTaskQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [serverBusy, setServerBusy] = useState(false);
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [clearingTasks, setClearingTasks] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [agentModalOpen, setAgentModalOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<A2aRemoteAgent | null>(null);
  const [serverDrawerOpen, setServerDrawerOpen] = useState(false);
  const [consoleAgent, setConsoleAgent] = useState<A2aConsoleTarget | null>(null);
  const [consoleInitialSession, setConsoleInitialSession] =
    useState<A2aConsoleInitialSession | null>(null);
  const [detailTask, setDetailTask] = useState<A2aTaskRecord | null>(null);
  const [detailPushConfigs, setDetailPushConfigs] = useState<A2aPushNotificationRecord[]>([]);
  const [cardsPreviewOpen, setCardsPreviewOpen] = useState(false);
  const [cardsPreview, setCardsPreview] = useState<LocalA2aCardsPayload | null>(null);
  const [cardsLoading, setCardsLoading] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [status, cfg, remotes, taskList] = await Promise.all([
        getA2aServerStatus(),
        getA2aServerConfig(),
        listA2aRemoteAgents(false),
        listA2aTasks({ limit: 80 }),
      ]);
      setServerStatus(status);
      setServerConfig(cfg);
      setRemoteAgents(remotes);
      setTasks(taskList);
      setError(null);
    } catch (e) {
      setError(formatA2aError(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void onA2aTaskEvent((ev) => {
      if (disposed) return;
      if (
        ev.kind === "inbound-created" ||
        ev.kind === "inbound-updated" ||
        ev.kind === "inbound-canceled" ||
        ev.kind === "outbound-started" ||
        ev.kind === "outbound-finished" ||
        ev.kind === "outbound-failed"
      ) {
        void listA2aTasks({ limit: 80 })
          .then((rows) => {
            if (!disposed) setTasks(rows);
          })
          .catch(() => {});
      }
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
  }, [loadAll]);

  useEffect(() => {
    if (!detailTask) {
      setDetailPushConfigs([]);
      return;
    }
    let cancelled = false;
    void listA2aPushConfigs(detailTask.id)
      .then((rows) => {
        if (!cancelled) setDetailPushConfigs(rows);
      })
      .catch(() => {
        if (!cancelled) setDetailPushConfigs([]);
      });
    return () => {
      cancelled = true;
    };
  }, [detailTask]);

  const handleCopy = useCallback(
    (text: string, label: string) => {
      void navigator.clipboard
        .writeText(text)
        .then(() => message.success(`已复制 ${label}`))
        .catch(() => message.error("复制失败"));
    },
    [message],
  );

  const handleToggleServer = useCallback(async () => {
    setServerBusy(true);
    try {
      const next = serverStatus?.running ? await stopA2aServer() : await startA2aServer();
      setServerStatus(next);
      message.success(
        next.running ? `本地 A2A 服务已启动（${next.baseUrl}）` : "本地 A2A 服务已停止",
      );
    } catch (e) {
      message.error(formatA2aError(e));
    } finally {
      setServerBusy(false);
    }
  }, [message, serverStatus?.running]);

  const handleOpenCardsPreview = useCallback(async () => {
    setCardsPreviewOpen(true);
    setCardsLoading(true);
    try {
      const payload = await getLocalA2aAgentCards();
      setCardsPreview(payload);
    } catch (e) {
      message.error(formatA2aError(e));
    } finally {
      setCardsLoading(false);
    }
  }, [message]);

  const handleToggleRemoteEnabled = useCallback(
    async (agent: A2aRemoteAgent, enabled: boolean) => {
      setBusyAgentId(agent.id);
      try {
        await saveA2aRemoteAgent({
          id: agent.id,
          name: agent.name,
          description: agent.description,
          endpointUrl: agent.endpointUrl,
          cardUrl: agent.cardUrl,
          protocolVersion: agent.protocolVersion,
          agentCard: agent.agentCard,
          authType: agent.authType,
          authHeader: agent.authHeader,
          authToken: agent.authToken,
          enabled,
          lastSyncedAt: agent.lastSyncedAt,
          lastStatus: agent.lastStatus,
          lastError: agent.lastError,
        });
        message.success(enabled ? `已启用「${agent.name}」` : `已停用「${agent.name}」`);
        await loadAll();
      } catch (e) {
        message.error(formatA2aError(e));
      } finally {
        setBusyAgentId(null);
      }
    },
    [loadAll, message],
  );

  const handleRefreshRemote = useCallback(
    async (agent: A2aRemoteAgent) => {
      setBusyAgentId(agent.id);
      try {
        const updated = await refreshA2aRemoteAgent(agent.id);
        message.success(`已刷新「${updated.name}」的 Agent Card`);
        await loadAll();
      } catch (e) {
        message.error(formatA2aError(e));
        await loadAll();
      } finally {
        setBusyAgentId(null);
      }
    },
    [loadAll, message],
  );

  const handleDeleteRemote = useCallback(
    async (agent: A2aRemoteAgent) => {
      setBusyAgentId(agent.id);
      try {
        await deleteA2aRemoteAgent(agent.id);
        message.success(`已移除外部智能体「${agent.name}」`);
        await loadAll();
      } catch (e) {
        message.error(formatA2aError(e));
      } finally {
        setBusyAgentId(null);
      }
    },
    [loadAll, message],
  );

  const effectiveBaseUrl = serverStatus?.baseUrl || "http://127.0.0.1:9321";

  const activeLocalAgents = useMemo(
    () => localAgents.filter((a) => a.status !== "archived"),
    [localAgents],
  );

  const isLocalAgentExposed = useCallback(
    (agent: CollabAgentSummary): boolean => {
      if (agent.status !== "enabled") return false;
      if (!serverConfig || serverConfig.exposeAllEnabled) return true;
      return serverConfig.exposedAgentIds.includes(agent.id);
    },
    [serverConfig],
  );

  useEffect(() => {
    if (!initialConsoleTargetId) return;
    const rawId = initialConsoleTargetId.trim();
    const localId = rawId.startsWith("local:") ? rawId.slice(6) : rawId;
    const foundLocal = localAgents.find((a) => a.id === localId);
    if (foundLocal) {
      setConsoleInitialSession(null);
      setConsoleAgent(buildLocalAgentA2aTarget(foundLocal, effectiveBaseUrl));
      onConsoleTargetConsumed?.();
      return;
    }
    const foundRemote = remoteAgents.find((r) => r.id === rawId);
    if (foundRemote) {
      setConsoleInitialSession(null);
      setConsoleAgent(foundRemote);
      onConsoleTargetConsumed?.();
    }
  }, [effectiveBaseUrl, initialConsoleTargetId, localAgents, onConsoleTargetConsumed, remoteAgents]);

  const canContinueTask = useCallback(
    (rec: A2aTaskRecord): boolean => {
      if (rec.direction !== "outbound" || !rec.remoteAgentId) return false;
      if (rec.remoteAgentId.startsWith("local:")) {
        return localAgents.some((a) => `local:${a.id}` === rec.remoteAgentId);
      }
      return remoteAgents.some((a) => a.id === rec.remoteAgentId);
    },
    [localAgents, remoteAgents],
  );

  const handleContinueSession = useCallback(
    (task: A2aTaskRecord) => {
      if (!task.remoteAgentId) {
        message.warning("该任务没有关联目标智能体，无法直接发起续聊");
        return;
      }
      const resumeTaskId =
        task.state === "input-required" || task.state === "auth-required"
          ? task.remoteTaskId || undefined
          : undefined;
      if (task.remoteAgentId.startsWith("local:")) {
        const localId = task.remoteAgentId.slice(6);
        const localFound = localAgents.find((a) => a.id === localId);
        if (!localFound) {
          message.warning("未找到对应的 Wise 本地智能体");
          return;
        }
        setDetailTask(null);
        setConsoleInitialSession({
          contextId: task.contextId,
          taskId: resumeTaskId,
          messages: task.messages,
        });
        setConsoleAgent(buildLocalAgentA2aTarget(localFound, effectiveBaseUrl));
        return;
      }
      const target = remoteAgents.find((a) => a.id === task.remoteAgentId);
      if (!target) {
        message.warning("未找到该外部智能体配置（可能已被移除）");
        return;
      }
      setDetailTask(null);
      setConsoleInitialSession({
        contextId: task.contextId,
        taskId: resumeTaskId,
        messages: task.messages,
      });
      setConsoleAgent(target);
    },
    [effectiveBaseUrl, localAgents, message, remoteAgents],
  );

  const handleRefreshTask = useCallback(
    async (task: A2aTaskRecord) => {
      setBusyTaskId(task.id);
      try {
        const refreshed = await getA2aTask(task.id, task.direction === "outbound");
        setTasks((prev) => prev.map((t) => (t.id === refreshed.id ? refreshed : t)));
        if (detailTask?.id === refreshed.id) setDetailTask(refreshed);
        message.success(`已同步任务状态：${a2aTaskStateMeta(refreshed.state).label}`);
      } catch (e) {
        message.error(formatA2aError(e));
      } finally {
        setBusyTaskId(null);
      }
    },
    [detailTask?.id, message],
  );

  const handleCancelTask = useCallback(
    async (task: A2aTaskRecord) => {
      setBusyTaskId(task.id);
      try {
        const canceled = await cancelA2aTask(task.id);
        setTasks((prev) => prev.map((t) => (t.id === canceled.id ? canceled : t)));
        if (detailTask?.id === canceled.id) setDetailTask(canceled);
        message.success("已取消该 A2A 任务");
      } catch (e) {
        message.error(formatA2aError(e));
      } finally {
        setBusyTaskId(null);
      }
    },
    [detailTask?.id, message],
  );

  const handleClearFinished = useCallback(async () => {
    setClearingTasks(true);
    try {
      const dir = directionFilter === "all" ? undefined : directionFilter;
      const count = await clearFinishedA2aTasks(dir);
      message.success(`已清理 ${count} 条已结束的 A2A 任务记录`);
      await loadAll();
    } catch (e) {
      message.error(formatA2aError(e));
    } finally {
      setClearingTasks(false);
    }
  }, [directionFilter, loadAll, message]);

  const filteredTasks = useMemo(() => {
    const q = taskQuery.trim().toLowerCase();
    return tasks.filter((t) => {
      if (directionFilter !== "all" && t.direction !== directionFilter) return false;
      if (stateFilter === "active" && a2aTaskStateMeta(t.state).terminal) return false;
      if (stateFilter === "completed" && t.state !== "completed") return false;
      if (
        stateFilter === "failed" &&
        t.state !== "failed" &&
        t.state !== "rejected" &&
        t.state !== "canceled"
      ) {
        return false;
      }
      if (q) {
        const hay = [
          t.id,
          t.contextId,
          t.remoteAgentName ?? "",
          t.localAgentId ?? "",
          t.requestText,
          t.responseText,
          t.errorMessage ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [directionFilter, stateFilter, taskQuery, tasks]);

  const hasFinishedTasks = useMemo(
    () => tasks.some((t) => a2aTaskStateMeta(t.state).terminal),
    [tasks],
  );

  const taskColumns: ColumnsType<A2aTaskRecord> = useMemo(
    () => [
      {
        title: "方向",
        dataIndex: "direction",
        width: 108,
        render: (dir: string, rec) => {
          const isInternalPeer = dir === "outbound" && Boolean(rec.remoteAgentId?.startsWith("local:"));
          if (isInternalPeer) {
            return (
              <Tag color="geekblue" variant="filled">
                内部 A2A 互联
              </Tag>
            );
          }
          return (
            <Tag color={dir === "outbound" ? "blue" : "purple"} variant="filled">
              {dir === "outbound" ? "出站调用" : "入站委派"}
            </Tag>
          );
        },
      },
      {
        title: "目标智能体",
        key: "agent",
        width: 150,
        ellipsis: true,
        render: (_, rec) => rec.remoteAgentName || rec.localAgentId || "-",
      },
      {
        title: "状态",
        dataIndex: "state",
        width: 108,
        render: (state: string) => {
          const meta = a2aTaskStateMeta(state);
          return (
            <Tag color={meta.color} variant="filled">
              {meta.label}
            </Tag>
          );
        },
      },
      {
        title: "请求 / 结果摘要",
        key: "summary",
        ellipsis: true,
        render: (_, rec) => (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <Typography.Text ellipsis style={{ fontSize: 12.5 }}>
              {rec.requestText || "-"}
            </Typography.Text>
            {rec.responseText ? (
              <Typography.Text type="secondary" ellipsis style={{ fontSize: 11.5 }}>
                回复：{rec.responseText}
              </Typography.Text>
            ) : rec.errorMessage ? (
              <Typography.Text type="danger" ellipsis style={{ fontSize: 11.5 }}>
                错误：{rec.errorMessage}
              </Typography.Text>
            ) : null}
          </div>
        ),
      },
      {
        title: "耗时",
        dataIndex: "durationMs",
        width: 84,
        render: (ms: number | null) => (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {formatA2aDuration(ms)}
          </Typography.Text>
        ),
      },
      {
        title: "更新时间",
        dataIndex: "updatedAt",
        width: 132,
        render: (ts: number) => (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {formatShortTime(ts)}
          </Typography.Text>
        ),
      },
      {
        title: "操作",
        key: "actions",
        width: 180,
        render: (_, rec) => {
          const stateMeta = a2aTaskStateMeta(rec.state);
          const isBusy = busyTaskId === rec.id;
          const canContinue = canContinueTask(rec);
          return (
            <Space size={2}>
              <Tooltip title="查看消息历史与交付物">
                <Button
                  size="small"
                  type="text"
                  icon={<EyeOutlined />}
                  onClick={() => setDetailTask(rec)}
                />
              </Tooltip>
              {canContinue ? (
                <Tooltip title="沿用此 Context ID 继续多轮对话">
                  <Button
                    size="small"
                    type="text"
                    icon={<MessageOutlined />}
                    onClick={() => handleContinueSession(rec)}
                  />
                </Tooltip>
              ) : null}
              <Tooltip title="通过 tasks/get 同步最新状态">
                <Button
                  size="small"
                  type="text"
                  icon={<SyncOutlined />}
                  loading={isBusy}
                  onClick={() => void handleRefreshTask(rec)}
                />
              </Tooltip>
              {!stateMeta.terminal ? (
                <Popconfirm
                  title="确认取消该 A2A 任务？"
                  okText="取消任务"
                  cancelText="返回"
                  onConfirm={() => void handleCancelTask(rec)}
                >
                  <Tooltip title="发送 tasks/cancel">
                    <Button
                      size="small"
                      type="text"
                      danger
                      icon={<StopOutlined />}
                      loading={isBusy}
                    />
                  </Tooltip>
                </Popconfirm>
              ) : null}
            </Space>
          );
        },
      },
    ],
    [busyTaskId, canContinueTask, handleCancelTask, handleContinueSession, handleRefreshTask],
  );

  const integrationSnippets = useMemo(() => {
    if (!cardsPreview) return null;
    return buildA2aIntegrationSnippets({
      cardUrl: cardsPreview.hubCardUrl,
      rpcUrl: cardsPreview.hubRpcUrl || `${cardsPreview.baseUrl}/a2a`,
      restUrl: cardsPreview.hubRestUrl || `${cardsPreview.baseUrl}/v1`,
      authMode: cardsPreview.authMode || "none",
    });
  }, [cardsPreview]);

  return (
    <div className="a2a-hub" aria-label="A2A 智能体互联">
      {error ? (
        <Alert
          type="error"
          showIcon
          message={`加载 A2A 状态失败：${error}`}
          action={
            <Button size="small" onClick={() => void loadAll()}>
              重试
            </Button>
          }
        />
      ) : null}

      {/* 1. Local A2A Server Card */}
      <section className="a2a-hub__panel" aria-label="本地 A2A 服务端">
        <div className="a2a-hub__panel-head">
          <div className="a2a-hub__panel-head-main">
            <div className="a2a-hub__title-row">
              <span className="a2a-hub__section-icon">
                <CloudServerOutlined />
              </span>
              <span className="a2a-hub__panel-title">本地 A2A 服务端</span>
              <span
                className={`a2a-hub__status-pill ${
                  serverStatus?.running
                    ? "a2a-hub__status-pill--running"
                    : "a2a-hub__status-pill--stopped"
                }`}
              >
                <span className="a2a-hub__status-dot" />
                <span>{serverStatus?.running ? "运行中" : "未启动"}</span>
              </span>
              <span className="a2a-hub__count-pill">
                已暴露 {serverStatus?.exposedAgentCount ?? 0} 个本地智能体
              </span>
            </div>
            <p className="a2a-hub__panel-desc">
              对外发布标准 Agent Card（<code className="a2a-hub__code">/.well-known/agent-card.json</code>）、JSON-RPC 2.0（<code className="a2a-hub__code">/a2a</code>）与 HTTP+JSON REST（<code className="a2a-hub__code">/v1</code>）双协议接口，支持多轮会话、文件/JSON 富载荷与异步 Webhook 推送。
            </p>
            <div className="a2a-hub__meta-chips">
              <span className="a2a-hub__meta-chip a2a-hub__meta-chip--accent">
                JSON-RPC 2.0 + HTTP/REST + SSE
              </span>
              <span className="a2a-hub__meta-chip">Push Webhook</span>
              {serverStatus?.authMode && serverStatus.authMode !== "none" ? (
                <span className="a2a-hub__meta-chip a2a-hub__meta-chip--warn">
                  {a2aAuthLabel(serverStatus.authMode)}
                </span>
              ) : null}
            </div>
          </div>

          <div className="a2a-hub__panel-head-actions">
            <Button
              size="small"
              icon={<FileTextOutlined />}
              onClick={() => void handleOpenCardsPreview()}
            >
              查看 Agent Card
            </Button>
            <Button
              size="small"
              icon={<SettingOutlined />}
              onClick={() => setServerDrawerOpen(true)}
            >
              服务设置
            </Button>
            <Button
              size="small"
              type={serverStatus?.running ? "default" : "primary"}
              danger={Boolean(serverStatus?.running)}
              icon={serverStatus?.running ? <StopOutlined /> : <PlayCircleOutlined />}
              loading={serverBusy}
              onClick={() => void handleToggleServer()}
            >
              {serverStatus?.running ? "停止服务" : "启动服务"}
            </Button>
          </div>
        </div>

        {serverStatus?.lastError ? (
          <Alert type="warning" showIcon message={serverStatus.lastError} />
        ) : null}

        {serverStatus ? (
          <div className="a2a-hub__endpoints">
            <div className="a2a-hub__endpoint-tile">
              <div className="a2a-hub__endpoint-head">
                <span className="a2a-hub__endpoint-label">Agent Card</span>
                <Tooltip title="复制 Agent Card 地址">
                  <Button
                    size="small"
                    type="text"
                    className="a2a-hub__endpoint-copy"
                    icon={<CopyOutlined />}
                    aria-label="复制 Agent Card 地址"
                    onClick={() => handleCopy(serverStatus.cardUrl, "Agent Card 地址")}
                  />
                </Tooltip>
              </div>
              <span className="a2a-hub__endpoint-code" title={serverStatus.cardUrl}>
                {serverStatus.cardUrl}
              </span>
            </div>
            <div className="a2a-hub__endpoint-tile">
              <div className="a2a-hub__endpoint-head">
                <span className="a2a-hub__endpoint-label">JSON-RPC</span>
                <Tooltip title="复制 JSON-RPC 端点">
                  <Button
                    size="small"
                    type="text"
                    className="a2a-hub__endpoint-copy"
                    icon={<CopyOutlined />}
                    aria-label="复制 JSON-RPC 端点"
                    onClick={() => handleCopy(serverStatus.rpcUrl, "JSON-RPC 端点")}
                  />
                </Tooltip>
              </div>
              <span className="a2a-hub__endpoint-code" title={serverStatus.rpcUrl}>
                {serverStatus.rpcUrl}
              </span>
            </div>
            {serverStatus.restUrl ? (
              <div className="a2a-hub__endpoint-tile">
                <div className="a2a-hub__endpoint-head">
                  <span className="a2a-hub__endpoint-label">REST API</span>
                  <Tooltip title="复制 REST 端点">
                    <Button
                      size="small"
                      type="text"
                      className="a2a-hub__endpoint-copy"
                      icon={<CopyOutlined />}
                      aria-label="复制 REST 端点"
                      onClick={() => handleCopy(serverStatus.restUrl, "REST 端点")}
                    />
                  </Tooltip>
                </div>
                <span className="a2a-hub__endpoint-code" title={serverStatus.restUrl}>
                  {serverStatus.restUrl}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* 2. Wise Local Agents A2A Global Interconnection Bus */}
      <section className="a2a-hub__panel" aria-label="Wise 本地智能体 A2A 节点">
        <div className="a2a-hub__panel-head">
          <div className="a2a-hub__panel-head-main">
            <div className="a2a-hub__title-row">
              <span className="a2a-hub__section-icon">
                <CodeOutlined />
              </span>
              <span className="a2a-hub__panel-title">Wise 本地智能体 A2A 节点</span>
              <span className="a2a-hub__count-pill">{activeLocalAgents.length}</span>
            </div>
            <p className="a2a-hub__panel-desc">
              Wise 中创建的智能体（全局 / 仓库）默认自动注册到全局 A2A 网络，支持跨工作区、跨仓库及 CLI（<code className="a2a-hub__code">wise a2a send</code>）标准联通。
            </p>
          </div>
        </div>

        {activeLocalAgents.length === 0 ? (
          <div className="a2a-hub__empty">
            <span className="a2a-hub__empty-icon">
              <CodeOutlined />
            </span>
            <div className="a2a-hub__empty-body">
              <span className="a2a-hub__empty-title">尚未在 Wise 中创建智能体</span>
              <p className="a2a-hub__empty-desc">
                通过右上角「新建智能体」创建并启用后，将自动分配专属 A2A Agent Card 与 JSON-RPC 端点，实现全局联通。
              </p>
            </div>
          </div>
        ) : (
          <div className="a2a-hub__grid">
            {activeLocalAgents.map((local) => {
              const exposed = isLocalAgentExposed(local);
              const rpcUrl = `${effectiveBaseUrl}/a2a/agents/${local.id}`;
              const cardUrl = `${effectiveBaseUrl}/a2a/agents/${local.id}/.well-known/agent-card.json`;
              return (
                <article key={local.id} className="a2a-hub__agent-card">
                  <div className="a2a-hub__agent-head">
                    <div className="a2a-hub__agent-identity">
                      <span
                        className="a2a-hub__agent-dot"
                        style={{ background: local.avatarColor ?? "var(--ant-color-primary)" }}
                      />
                      <span className="a2a-hub__agent-name">{local.name}</span>
                      <Tag color={exposed ? "success" : "default"} variant="filled">
                        {exposed ? "A2A 已联通" : local.status === "enabled" ? "未暴露" : "未启用"}
                      </Tag>
                      <Tag color={local.scope === "global" ? "geekblue" : "cyan"} variant="filled">
                        {local.scope === "global" ? "全局智能体" : "仓库智能体"}
                      </Tag>
                      <Tag color="cyan" variant="filled">
                        SSE
                      </Tag>
                    </div>
                  </div>

                  {local.description ? (
                    <p className="a2a-hub__agent-desc">{local.description}</p>
                  ) : null}

                  <div className="a2a-hub__agent-url" title={rpcUrl}>
                    {rpcUrl}
                  </div>

                  <div className="a2a-hub__agent-actions">
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      icon={<SendOutlined />}
                      disabled={!exposed}
                      onClick={() => {
                        setConsoleInitialSession(null);
                        setConsoleAgent(buildLocalAgentA2aTarget(local, effectiveBaseUrl));
                      }}
                    >
                      A2A 交互调用
                    </Button>
                    <Space size={4}>
                      <Tooltip title="复制该智能体专属 Agent Card URL">
                        <Button
                          size="small"
                          type="text"
                          icon={<FileTextOutlined />}
                          onClick={() => handleCopy(cardUrl, `${local.name} Agent Card URL`)}
                        />
                      </Tooltip>
                      <Tooltip title="复制该智能体专属 JSON-RPC 端点">
                        <Button
                          size="small"
                          type="text"
                          icon={<CopyOutlined />}
                          onClick={() => handleCopy(rpcUrl, `${local.name} JSON-RPC 端点`)}
                        />
                      </Tooltip>
                    </Space>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* 3. External A2A Agents Directory */}
      <section className="a2a-hub__panel" aria-label="外部 A2A 智能体目录">
        <div className="a2a-hub__panel-head a2a-hub__panel-head--center">
          <div className="a2a-hub__panel-head-main">
            <div className="a2a-hub__title-row">
              <span className="a2a-hub__section-icon">
                <ApiOutlined />
              </span>
              <span className="a2a-hub__panel-title">外部 A2A 智能体目录</span>
              <span className="a2a-hub__count-pill">{remoteAgents.length}</span>
            </div>
          </div>
          <div className="a2a-hub__panel-head-actions">
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={() => void loadAll()}
            >
              刷新
            </Button>
            <Button
              size="small"
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => {
                setEditingAgent(null);
                setAgentModalOpen(true);
              }}
            >
              发现并添加外部智能体
            </Button>
          </div>
        </div>

        {remoteAgents.length === 0 && !loading ? (
          <div className="a2a-hub__empty">
            <span className="a2a-hub__empty-icon">
              <ApiOutlined />
            </span>
            <div className="a2a-hub__empty-body">
              <span className="a2a-hub__empty-title">尚未接入外部 A2A 智能体</span>
              <p className="a2a-hub__empty-desc">
                添加后不仅可在控制台调试，还可在「工作流编排」节点执行角色及本地智能体 <code className="a2a-hub__code">wise-collab a2a-send</code> 中直接调用。
              </p>
            </div>
          </div>
        ) : (
          <div className="a2a-hub__grid">
            {remoteAgents.map((agent) => {
              const isBusy = busyAgentId === agent.id;
              const skills = agent.agentCard?.skills ?? [];
              const statusColor =
                agent.lastStatus === "online"
                  ? "success"
                  : agent.lastStatus === "error"
                    ? "error"
                    : "default";
              const statusText =
                agent.lastStatus === "online"
                  ? "在线"
                  : agent.lastStatus === "error"
                    ? "异常"
                    : "未检测";
              return (
                <article key={agent.id} className="a2a-hub__agent-card">
                  <div className="a2a-hub__agent-head">
                    <div className="a2a-hub__agent-identity">
                      <span className="a2a-hub__agent-name">{agent.name}</span>
                      <Tag color={statusColor} variant="filled">
                        {statusText}
                      </Tag>
                      {agent.agentCard?.capabilities?.streaming ? (
                        <Tag color="cyan" variant="filled">
                          SSE
                        </Tag>
                      ) : null}
                      {agent.agentCard?.capabilities?.pushNotifications ? (
                        <Tag color="purple" variant="filled">
                          Push
                        </Tag>
                      ) : null}
                      {agent.authType !== "none" ? (
                        <Tag variant="filled">{a2aAuthLabel(agent.authType)}</Tag>
                      ) : null}
                    </div>
                    <Switch
                      size="small"
                      checked={agent.enabled}
                      loading={isBusy}
                      aria-label={`${agent.name} 启用状态`}
                      onChange={(checked) => void handleToggleRemoteEnabled(agent, checked)}
                    />
                  </div>

                  {agent.description ? (
                    <p className="a2a-hub__agent-desc">{agent.description}</p>
                  ) : null}

                  <div className="a2a-hub__agent-url" title={agent.endpointUrl}>
                    {agent.endpointUrl}
                  </div>

                  {skills.length > 0 ? (
                    <div className="a2a-hub__skills">
                      {skills.slice(0, 5).map((s) => (
                        <Tag key={s.id} variant="filled">
                          {s.name || s.id}
                        </Tag>
                      ))}
                      {skills.length > 5 ? (
                        <Tag variant="filled">+{skills.length - 5}</Tag>
                      ) : null}
                    </div>
                  ) : null}

                  {agent.lastError ? (
                    <Typography.Text
                      type="danger"
                      style={{ fontSize: 11.5 }}
                      ellipsis={{ tooltip: agent.lastError }}
                    >
                      最近错误：{agent.lastError}
                    </Typography.Text>
                  ) : null}

                  <div className="a2a-hub__agent-actions">
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      icon={<SendOutlined />}
                      disabled={!agent.enabled}
                      onClick={() => {
                        setConsoleInitialSession(null);
                        setConsoleAgent(agent);
                      }}
                    >
                      交互调试
                    </Button>
                    <Space size={4}>
                      <Tooltip title="重新拉取 Agent Card">
                        <Button
                          size="small"
                          type="text"
                          icon={<SyncOutlined />}
                          loading={isBusy}
                          onClick={() => void handleRefreshRemote(agent)}
                        />
                      </Tooltip>
                      <Tooltip title="编辑配置">
                        <Button
                          size="small"
                          type="text"
                          icon={<EditOutlined />}
                          onClick={() => {
                            setEditingAgent(agent);
                            setAgentModalOpen(true);
                          }}
                        />
                      </Tooltip>
                      <Popconfirm
                        title={`移除外部智能体「${agent.name}」？`}
                        okText="移除"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => void handleDeleteRemote(agent)}
                      >
                        <Button
                          size="small"
                          type="text"
                          danger
                          icon={<DeleteOutlined />}
                          loading={isBusy}
                        />
                      </Popconfirm>
                    </Space>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* 4. Unified A2A Tasks Ledger */}
      <section className="a2a-hub__panel" aria-label="A2A 协作任务记录">
        <div className="a2a-hub__panel-head a2a-hub__panel-head--center">
          <div className="a2a-hub__panel-head-main">
            <div className="a2a-hub__title-row">
              <span className="a2a-hub__section-icon">
                <HistoryOutlined />
              </span>
              <span className="a2a-hub__panel-title">A2A 协作任务记录</span>
              <span className="a2a-hub__count-pill">{filteredTasks.length}</span>
            </div>
          </div>
          <div className="a2a-hub__panel-head-actions">
            <Input.Search
              size="small"
              allowClear
              placeholder="搜索任务、Context ID 或内容"
              value={taskQuery}
              onChange={(e) => setTaskQuery(e.target.value)}
              style={{ width: 200 }}
            />
            <Segmented<DirectionFilter>
              size="small"
              value={directionFilter}
              onChange={setDirectionFilter}
              options={[
                { label: "全部", value: "all" },
                { label: "出站调用", value: "outbound" },
                { label: "入站委派", value: "inbound" },
              ]}
            />
            <Segmented<TaskStateCategoryFilter>
              size="small"
              value={stateFilter}
              onChange={setStateFilter}
              options={[
                { label: "全部状态", value: "all" },
                { label: "进行中", value: "active" },
                { label: "已完成", value: "completed" },
                { label: "异常/取消", value: "failed" },
              ]}
            />
            {hasFinishedTasks ? (
              <Popconfirm
                title="清理所有已结束（完成/失败/取消）的任务记录？"
                okText="确认清理"
                cancelText="取消"
                onConfirm={() => void handleClearFinished()}
              >
                <Button size="small" icon={<ClearOutlined />} loading={clearingTasks}>
                  清理记录
                </Button>
              </Popconfirm>
            ) : null}
          </div>
        </div>

        <div className="a2a-hub__table-wrap">
          <Table<A2aTaskRecord>
            rowKey="id"
            size="small"
            columns={taskColumns}
            dataSource={filteredTasks}
            loading={loading}
            pagination={{ pageSize: 8, hideOnSinglePage: true }}
            locale={{
              emptyText: (
                <div className="a2a-hub__table-empty">暂无 A2A 协作任务记录</div>
              ),
            }}
          />
        </div>
      </section>

      {/* Modals & Drawers */}
      <A2aRemoteAgentModal
        open={agentModalOpen}
        editing={editingAgent}
        onClose={() => setAgentModalOpen(false)}
        onSaved={() => {
          setAgentModalOpen(false);
          void loadAll();
        }}
      />

      <A2aServerConfigDrawer
        open={serverDrawerOpen}
        config={serverConfig}
        localAgents={localAgents}
        onClose={() => setServerDrawerOpen(false)}
        onSaved={() => {
          setServerDrawerOpen(false);
          void loadAll();
        }}
      />

      <A2aConsoleDrawer
        open={consoleAgent != null}
        agent={consoleAgent}
        initialSession={consoleInitialSession}
        onClose={() => {
          setConsoleAgent(null);
          setConsoleInitialSession(null);
        }}
        onTaskUpdated={() => void loadAll()}
      />

      {/* Local Agent Cards & Snippets Preview Modal */}
      <Modal
        open={cardsPreviewOpen}
        title="Wise 本地标准 Agent Card 与接入示例"
        width={780}
        footer={<Button onClick={() => setCardsPreviewOpen(false)}>关闭</Button>}
        onCancel={() => setCardsPreviewOpen(false)}
      >
        {cardsLoading ? (
          <Typography.Text type="secondary">正在生成 Agent Card…</Typography.Text>
        ) : cardsPreview ? (
          <Tabs
            size="small"
            items={[
              {
                key: "hub",
                label: "Wise 网关总卡 (Hub)",
                children: (
                  <Space direction="vertical" size={8} style={{ width: "100%" }}>
                    <Space wrap>
                      <Typography.Text code>{cardsPreview.hubCardUrl}</Typography.Text>
                      <Button
                        size="small"
                        icon={<CopyOutlined />}
                        onClick={() => handleCopy(cardsPreview.hubCardUrl, "Hub Card URL")}
                      >
                        复制 Card URL
                      </Button>
                      <Button
                        size="small"
                        icon={<CopyOutlined />}
                        onClick={() =>
                          handleCopy(JSON.stringify(cardsPreview.hubCard, null, 2), "Agent Card JSON")
                        }
                      >
                        复制 JSON
                      </Button>
                    </Space>
                    <pre className="a2a-hub__json-pre">
                      {JSON.stringify(cardsPreview.hubCard, null, 2)}
                    </pre>
                  </Space>
                ),
              },
              {
                key: "agents",
                label: `独立智能体端点 (${cardsPreview.agents.length})`,
                children:
                  cardsPreview.agents.length === 0 ? (
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description="当前没有已启用且暴露的本地智能体"
                    />
                  ) : (
                    <Space direction="vertical" size={12} style={{ width: "100%" }}>
                      {cardsPreview.agents.map((item) => (
                        <div key={item.agentId} className="a2a-hub__subcard">
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              flexWrap: "wrap",
                              gap: 8,
                            }}
                          >
                            <strong>{item.name}</strong>
                            <Space size={4} wrap>
                              <Button
                                size="small"
                                icon={<CopyOutlined />}
                                onClick={() => handleCopy(item.cardUrl, `${item.name} Card URL`)}
                              >
                                Card URL
                              </Button>
                              <Button
                                size="small"
                                icon={<CopyOutlined />}
                                onClick={() => handleCopy(item.rpcUrl, `${item.name} JSON-RPC URL`)}
                              >
                                JSON-RPC
                              </Button>
                              {item.restUrl ? (
                                <Button
                                  size="small"
                                  icon={<CopyOutlined />}
                                  onClick={() => handleCopy(item.restUrl, `${item.name} REST URL`)}
                                >
                                  REST API
                                </Button>
                              ) : null}
                            </Space>
                          </div>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            Card: <code>{item.cardUrl}</code>
                          </Typography.Text>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            JSON-RPC: <code>{item.rpcUrl}</code>
                          </Typography.Text>
                          {item.restUrl ? (
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              REST: <code>{item.restUrl}</code>
                            </Typography.Text>
                          ) : null}
                        </div>
                      ))}
                    </Space>
                  ),
              },
              {
                key: "snippets",
                label: (
                  <Space size={4}>
                    <CodeOutlined />
                    <span>接入调用示例 (cURL)</span>
                  </Space>
                ),
                children: integrationSnippets ? (
                  <Space direction="vertical" size={12} style={{ width: "100%" }}>
                    <div>
                      <Space style={{ marginBottom: 4 }}>
                        <Typography.Text strong style={{ fontSize: 12.5 }}>
                          1. 发现 Agent Card
                        </Typography.Text>
                        <Button
                          size="small"
                          type="link"
                          icon={<CopyOutlined />}
                          onClick={() => handleCopy(integrationSnippets.discoverCurl, "发现命令")}
                        >
                          复制
                        </Button>
                      </Space>
                      <pre className="a2a-hub__json-pre">{integrationSnippets.discoverCurl}</pre>
                    </div>
                    <div>
                      <Space style={{ marginBottom: 4 }}>
                        <Typography.Text strong style={{ fontSize: 12.5 }}>
                          2. JSON-RPC 2.0 同步调用 (message/send)
                        </Typography.Text>
                        <Button
                          size="small"
                          type="link"
                          icon={<CopyOutlined />}
                          onClick={() => handleCopy(integrationSnippets.rpcSendCurl, "JSON-RPC 命令")}
                        >
                          复制
                        </Button>
                      </Space>
                      <pre className="a2a-hub__json-pre">{integrationSnippets.rpcSendCurl}</pre>
                    </div>
                    <div>
                      <Space style={{ marginBottom: 4 }}>
                        <Typography.Text strong style={{ fontSize: 12.5 }}>
                          3. SSE 流式调用 (message/stream)
                        </Typography.Text>
                        <Button
                          size="small"
                          type="link"
                          icon={<CopyOutlined />}
                          onClick={() => handleCopy(integrationSnippets.rpcStreamCurl, "SSE 流式命令")}
                        >
                          复制
                        </Button>
                      </Space>
                      <pre className="a2a-hub__json-pre">{integrationSnippets.rpcStreamCurl}</pre>
                    </div>
                    <div>
                      <Space style={{ marginBottom: 4 }}>
                        <Typography.Text strong style={{ fontSize: 12.5 }}>
                          4. HTTP+JSON REST 绑定调用 (/v1/message:send)
                        </Typography.Text>
                        <Button
                          size="small"
                          type="link"
                          icon={<CopyOutlined />}
                          onClick={() => handleCopy(integrationSnippets.restSendCurl, "REST 调用命令")}
                        >
                          复制
                        </Button>
                      </Space>
                      <pre className="a2a-hub__json-pre">{integrationSnippets.restSendCurl}</pre>
                    </div>
                  </Space>
                ) : null,
              },
            ]}
          />
        ) : null}
      </Modal>

      {/* Task Detail Drawer */}
      <Drawer
        open={detailTask != null}
        title="A2A 任务详情"
        styles={{ wrapper: { width: 580 } }}
        onClose={() => setDetailTask(null)}
        extra={
          detailTask && canContinueTask(detailTask) ? (
            <Button
              size="small"
              type="primary"
              ghost
              icon={<MessageOutlined />}
              onClick={() => handleContinueSession(detailTask)}
            >
              继续此会话
            </Button>
          ) : null
        }
      >
        {detailTask ? (
          <Space direction="vertical" size={14} style={{ width: "100%" }}>
            <Descriptions size="small" column={2} bordered>
              <Descriptions.Item label="任务 ID" span={2}>
                <code>{detailTask.id}</code>
              </Descriptions.Item>
              <Descriptions.Item label="方向">
                {detailTask.direction === "outbound" ? "出站调用" : "入站委派"}
              </Descriptions.Item>
              <Descriptions.Item label="状态">
                <Tag color={a2aTaskStateMeta(detailTask.state).color} variant="filled">
                  {a2aTaskStateMeta(detailTask.state).label}
                </Tag>
              </Descriptions.Item>
              <Descriptions.Item label="执行耗时">
                {formatA2aDuration(detailTask.durationMs)}
              </Descriptions.Item>
              <Descriptions.Item label="更新时间">
                {formatShortTime(detailTask.updatedAt)}
              </Descriptions.Item>
              <Descriptions.Item label="Context ID" span={2}>
                <code>{detailTask.contextId}</code>
              </Descriptions.Item>
              {detailTask.remoteTaskId ? (
                <Descriptions.Item label="远端 Task ID" span={2}>
                  <code>{detailTask.remoteTaskId}</code>
                </Descriptions.Item>
              ) : null}
              {detailTask.requirementId ? (
                <Descriptions.Item label="关联协作需求" span={2}>
                  <code>{detailTask.requirementId}</code>
                </Descriptions.Item>
              ) : null}
            </Descriptions>

            {detailTask.errorMessage ? (
              <Alert type="error" showIcon message={detailTask.errorMessage} />
            ) : null}

            {detailPushConfigs.length > 0 ? (
              <div>
                <Typography.Text strong style={{ fontSize: 12.5 }}>
                  关联推送通知配置（Push Notification Webhooks · {detailPushConfigs.length}）
                </Typography.Text>
                <Space direction="vertical" size={6} style={{ width: "100%", marginTop: 6 }}>
                  {detailPushConfigs.map((pc) => (
                    <div key={pc.id} className="a2a-hub__msg">
                      <div className="a2a-hub__msg-meta">
                        <code>{pc.url}</code>
                        <Tag
                          color={
                            pc.lastDeliveryStatus === "delivered"
                              ? "success"
                              : pc.lastDeliveryStatus === "error"
                                ? "error"
                                : "default"
                          }
                          variant="filled"
                          style={{ margin: 0 }}
                        >
                          {pc.lastDeliveryStatus === "delivered"
                            ? "已投递"
                            : pc.lastDeliveryStatus === "error"
                              ? "投递失败"
                              : "待触发"}
                        </Tag>
                      </div>
                      {pc.lastDeliveryError ? (
                        <Typography.Text type="danger" style={{ fontSize: 11.5 }}>
                          {pc.lastDeliveryError}
                        </Typography.Text>
                      ) : null}
                    </div>
                  ))}
                </Space>
              </div>
            ) : null}

            <div>
              <Typography.Text strong style={{ fontSize: 12.5 }}>
                消息历史（{detailTask.messages.length}）
              </Typography.Text>
              <div className="a2a-hub__console-messages" style={{ marginTop: 6 }}>
                {detailTask.messages.map((m) => (
                  <div
                    key={m.messageId}
                    className={`a2a-hub__msg${m.role === "user" ? " a2a-hub__msg--user" : ""}`}
                  >
                    <div className="a2a-hub__msg-meta">
                      <span>{m.role === "user" ? "用户 / 调用方" : "智能体回复"}</span>
                      <code>{m.messageId}</code>
                    </div>
                    <p className="a2a-hub__msg-body">{extractTextFromA2aMessage(m) || "-"}</p>
                  </div>
                ))}
              </div>
            </div>

            {detailTask.artifacts.length > 0 ? (
              <div>
                <Typography.Text strong style={{ fontSize: 12.5 }}>
                  交付物（Artifacts · {detailTask.artifacts.length}）
                </Typography.Text>
                <pre className="a2a-hub__json-pre" style={{ marginTop: 6 }}>
                  {JSON.stringify(detailTask.artifacts, null, 2)}
                </pre>
              </div>
            ) : null}
          </Space>
        ) : null}
      </Drawer>
    </div>
  );
});
