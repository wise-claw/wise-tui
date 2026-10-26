import {
  CloseCircleOutlined,
  CloudDownloadOutlined,
  CloudSyncOutlined,
  DeleteOutlined,
  EditOutlined,
  KeyOutlined,
  PlusOutlined,
  ReloadOutlined,
  SyncOutlined,
  SearchOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import { Alert, Button, Empty, Form, Input, Modal, Popconfirm, Space, Tag, Tooltip, Typography, message } from "antd";
import { HoverHint } from "../shared/HoverHint";
import { CopyFeedbackIcon } from "../shared/CopyFeedbackIcon";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  checkAllBuiltinAgentUpdates,
  deleteCustomAgent,
  installBuiltinAgent,
  listAgents,
  refreshAgents,
  saveCustomAgent,
  testCustomAgent,
  updateBuiltinAgent,
  uninstallBuiltinAgent,
} from "../../services/agentRegistry";
import { isAgentKind, type CustomAgentInput, type DetectedAgent, type ProbeResult } from "../../types/detectedAgent";
import {
  canInstallBuiltinAgent,
  canUninstallBuiltinAgent,
  canUpdateBuiltinAgent,
  deriveAgentRegistryStats,
  describeAgentRuntime,
  describeVersionStatus,
  filterAgents,
  formatDetectedAt,
  getAgentKindLabel,
  getAgentPathLabel,
  getBuiltinInstallCommand,
  getBuiltinUninstallCommand,
  getBuiltinUpdateCommand,
  isBuiltinInstallableAgent,
  isBuiltinUninstallableAgent,
  isUpToDateBuiltinAgent,
  isDispatchableAgent,
  getEmptyDescription,
  type AgentRegistryFilter,
  type BuiltinInstallableKind,
  type BuiltinUninstallableKind,
} from "./agentRegistryPresentation";
import {
  getAgentRegistrySnapshot,
  selectUpgradableCount,
  subscribeAgentRegistry,
} from "../../stores/agentRegistryStore";
import {
  AuthorPanelEmptyShell,
  AuthorPanelHubTab,
  AuthorPanelHubTabs,
  AuthorPanelListShell,
  AuthorPanelPageShell,
} from "../AuthorPanel/AuthorPanelPageShell";
import "./index.css";
import { CursorSdkConfigModal } from "./CursorSdkConfigModal";

interface CustomAgentFormValues {
  id?: string;
  name: string;
  command: string;
  argsText: string;
  envText: string;
}

export function AgentRegistrySection() {
  const [agents, setAgents] = useState<DetectedAgent[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<AgentRegistryFilter>("all");
  const [modalOpen, setModalOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<DetectedAgent<"custom"> | null>(null);
  const [savingAgent, setSavingAgent] = useState(false);
  const [testingAgent, setTestingAgent] = useState(false);
  const [testResult, setTestResult] = useState<ProbeResult | null>(null);
  const [testedFingerprint, setTestedFingerprint] = useState<string | null>(null);
  const [draftFingerprint, setDraftFingerprint] = useState("");
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [uninstallingId, setUninstallingId] = useState<string | null>(null);
  const [cursorModalOpen, setCursorModalOpen] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  // 用 ref 持有「正在检查」标志位,避免 handleCheckUpdates 因 state 变化
  // 产生新闭包引用,进而导致启动 useEffect 重复触发(表现为按钮一直转)。
  const checkingUpdatesRef = useRef(false);
  const [form] = Form.useForm<CustomAgentFormValues>();
  const aliveRef = useRef(true);

  // 订阅 latest 版本信息,触发卡片 metadata 重渲染。
  const registrySnap = useSyncExternalStore(
    subscribeAgentRegistry,
    getAgentRegistrySnapshot,
    getAgentRegistrySnapshot,
  );
  const upgradableCount = selectUpgradableCount(registrySnap);

  const reload = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const next = force ? await refreshAgents(true) : await listAgents();
      if (!aliveRef.current) return;
      setAgents(next);
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, []);

  const handleCheckUpdates = useCallback(async (force = false) => {
    if (checkingUpdatesRef.current) return;
    checkingUpdatesRef.current = true;
    setCheckingUpdates(true);
    try {
      await checkAllBuiltinAgentUpdates(force);
    } catch (e) {
      // 启动时或网络挂掉时静默,避免每次开面板都弹错;手动按按钮时也只提示一次。
      if (force) {
        message.error(e instanceof Error ? e.message : String(e));
      }
    } finally {
      checkingUpdatesRef.current = false;
      if (aliveRef.current) setCheckingUpdates(false);
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    void reload(false);
    // 启动静默检查一次最新版本(force=false 走后端 5min 缓存)。
    void handleCheckUpdates(false);
    return () => {
      aliveRef.current = false;
    };
  }, [reload, handleCheckUpdates]);

  const openCreateModal = useCallback(() => {
    setEditingAgent(null);
    setTestResult(null);
    setTestedFingerprint(null);
    const values: CustomAgentFormValues = { name: "", command: "", argsText: "", envText: "" };
    form.setFieldsValue(values);
    setDraftFingerprint(fingerprintFormValues(values));
    setModalOpen(true);
  }, [form]);

  const openEditModal = useCallback(
    (agent: DetectedAgent<"custom">) => {
      setEditingAgent(agent);
      setTestResult(null);
      setTestedFingerprint(null);
      const values: CustomAgentFormValues = {
        id: agent.id,
        name: agent.name,
        command: agent.command,
        argsText: agent.args.join("\n"),
        envText: Object.entries(agent.env)
          .map(([key, value]) => `${key}=${value}`)
          .join("\n"),
      };
      form.setFieldsValue(values);
      setDraftFingerprint(fingerprintFormValues(values));
      setModalOpen(true);
    },
    [form],
  );

  const handleValuesChange = useCallback(() => {
    const values = form.getFieldsValue();
    setDraftFingerprint(fingerprintFormValues(values));
    setTestResult(null);
    setTestedFingerprint(null);
  }, [form]);

  const handleTest = useCallback(async () => {
    try {
      const values = await form.validateFields();
      const input = customAgentInputFromForm(values, editingAgent?.id);
      const fingerprint = fingerprintFormValues(values);
      setTestingAgent(true);
      const result = await testCustomAgent(input);
      setTestResult(result);
      setTestedFingerprint(result.ok ? fingerprint : null);
      if (result.ok) {
      } else {
        message.error(result.error ?? "运行命令探测失败");
      }
    } catch (e) {
      if (e instanceof Error) message.error(e.message);
    } finally {
      if (aliveRef.current) setTestingAgent(false);
    }
  }, [editingAgent?.id, form]);

  const handleSave = useCallback(async () => {
    if (!testResult?.ok || testedFingerprint !== draftFingerprint) {
      message.warning("保存前请先探测当前命令");
      return;
    }
    try {
      const values = await form.validateFields();
      const input = customAgentInputFromForm(values, editingAgent?.id);
      setSavingAgent(true);
      await saveCustomAgent(input);
      if (!aliveRef.current) return;
      setModalOpen(false);
      setTestResult(null);
      setTestedFingerprint(null);
      await reload(true);
    } catch (e) {
      if (e instanceof Error) message.error(e.message);
    } finally {
      if (aliveRef.current) setSavingAgent(false);
    }
  }, [draftFingerprint, editingAgent?.id, form, reload, testResult?.ok, testedFingerprint]);

  const handleDelete = useCallback(
    async (id: string) => {
      setLoading(true);
      try {
        await deleteCustomAgent(id);
        if (!aliveRef.current) return;
        await reload(true);
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e));
      } finally {
        if (aliveRef.current) setLoading(false);
      }
    },
    [reload],
  );

  const handleInstall = useCallback(
    async (agent: DetectedAgent<BuiltinInstallableKind>) => {
      setInstallingId(agent.id);
      try {
        const next = await installBuiltinAgent(agent.kind);
        if (!aliveRef.current) return;
        setAgents(next);
        const refreshed = next.find((entry) => entry.id === agent.id);
        if (refreshed?.available) {
        } else {
          message.warning("安装已完成，但命令仍未探测到，请检查 PATH 后重新探测");
        }
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e));
      } finally {
        if (aliveRef.current) setInstallingId(null);
      }
    },
    [],
  );

  const handleUpdate = useCallback(
    async (agent: DetectedAgent<BuiltinInstallableKind>) => {
      setUpdatingId(agent.id);
      try {
        const next = await updateBuiltinAgent(agent.kind);
        if (!aliveRef.current) return;
        setAgents(next);
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e));
      } finally {
        if (aliveRef.current) setUpdatingId(null);
      }
    },
    [],
  );

  const handleUninstall = useCallback(
    async (agent: DetectedAgent<BuiltinUninstallableKind>) => {
      setUninstallingId(agent.id);
      try {
        const next = await uninstallBuiltinAgent(agent.kind);
        if (!aliveRef.current) return;
        setAgents(next);
        const refreshed = next.find((entry) => entry.id === agent.id);
        if (!refreshed?.available) {
        } else {
          message.warning("卸载命令执行完成，但入口仍可用，请手动检查本机环境");
        }
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e));
      } finally {
        if (aliveRef.current) setUninstallingId(null);
      }
    },
    [],
  );

  const canSave = Boolean(testResult?.ok && testedFingerprint === draftFingerprint && draftFingerprint);
  const stats = useMemo(() => deriveAgentRegistryStats(agents), [agents]);
  const filteredAgents = useMemo(() => filterAgents(agents, filter, query), [agents, filter, query]);

  return (
    <AuthorPanelPageShell
      className="app-agent-registry-section"
      icon={<ThunderboltOutlined />}
      title="执行环境"
      subtitle="本机 Agent 供给、能力探测与预留入口管理"
      actions={
        <Space size={8} wrap>
          <Input
            allowClear
            size="small"
            className="app-agent-registry-section__search"
            prefix={<SearchOutlined />}
            placeholder="搜索运行入口、命令或路径"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <Button title="新增预留入口" type="primary" size="small" className="app-agent-registry-btn-add" icon={<PlusOutlined />} onClick={openCreateModal}>
            新增预留入口
          </Button>
          <Tooltip title={upgradableCount > 0 ? `当前 ${upgradableCount} 个运行入口可更新` : "检查 npm 上的最新版本"}>
            <Button
              size="small"
              className="app-agent-registry-btn-check-updates"
              icon={<CloudSyncOutlined />}
              loading={checkingUpdates}
              onClick={() => void handleCheckUpdates(true)}
            >
              {upgradableCount > 0 ? `检查全部更新 · ${upgradableCount} 项可更新` : "检查全部更新"}
            </Button>
          </Tooltip>
          <Button title="重新探测" size="small" className="app-agent-registry-btn-reload" icon={<ReloadOutlined />} loading={loading} onClick={() => void reload(true)}>
            重新探测
          </Button>
        </Space>
      }
      toolbar={
        <AuthorPanelHubTabs aria-label="执行环境筛选">
          <AuthorPanelHubTab
            active={filter === "all"}
            label="全部"
            count={stats.total}
            onClick={() => setFilter("all")}
          />
          <AuthorPanelHubTab
            active={filter === "available"}
            label="可派发"
            count={stats.dispatchable}
            onClick={() => setFilter("available")}
          />
          <AuthorPanelHubTab
            active={filter === "custom"}
            label="自定义"
            count={stats.custom}
            onClick={() => setFilter("custom")}
          />
          <AuthorPanelHubTab
            active={filter === "errors"}
            label="异常"
            count={stats.unavailable}
            onClick={() => setFilter("errors")}
          />
        </AuthorPanelHubTabs>
      }
    >
      {/* 顶部紧凑运行状态仪表盘 */}
      <div className="app-agent-registry-dashboard">
        <div className="app-agent-registry-metric-card app-agent-registry-metric-card--total">
          <div className="app-agent-registry-metric-card__icon">
            <ThunderboltOutlined />
          </div>
          <div className="app-agent-registry-metric-card__content">
            <strong>{stats.total}</strong>
            <small>总运行入口</small>
          </div>
        </div>
        <div className="app-agent-registry-metric-card app-agent-registry-metric-card--available">
          <div className="app-agent-registry-metric-card__icon">
            <span className="app-agent-registry-metric-card__dot-pulsing" />
          </div>
          <div className="app-agent-registry-metric-card__content">
            <strong>{stats.dispatchable}</strong>
            <small>就绪可派发</small>
          </div>
        </div>
        <div className="app-agent-registry-metric-card app-agent-registry-metric-card--custom">
          <div className="app-agent-registry-metric-card__icon">
            <PlusOutlined />
          </div>
          <div className="app-agent-registry-metric-card__content">
            <strong>{stats.detectedReserved}</strong>
            <small>已探测预留</small>
          </div>
        </div>
        <div className="app-agent-registry-metric-card app-agent-registry-metric-card--errors">
          <div className="app-agent-registry-metric-card__icon">
            <CloseCircleOutlined />
          </div>
          <div className="app-agent-registry-metric-card__content">
            <strong>{stats.unavailable}</strong>
            <small>异常待排查</small>
          </div>
        </div>
      </div>

      <Alert
        type="info"
        showIcon
        title="自定义入口目前仅探测本机命令，尚不能派发会话或自动化任务；远程 Agent 需要接入执行协议。"
      />

      <AuthorPanelListShell className="app-agent-registry-section__list" aria-busy={loading}>
        {filteredAgents.length === 0 && !loading ? (
          <AuthorPanelEmptyShell>
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={getEmptyDescription(filter, query)} />
          </AuthorPanelEmptyShell>
        ) : (
          <div className="app-agent-registry-grid">
            {filteredAgents.map((agent) => (
              <AgentRegistryRow
                key={agent.id}
                agent={agent}
                latest={registrySnap.latestByKind.get(agent.id)}
                busy={loading}
                installing={installingId === agent.id}
                updating={updatingId === agent.id}
                uninstalling={uninstallingId === agent.id}
                onEdit={openEditModal}
                onDelete={(id) => void handleDelete(id)}
                onInstall={(entry) => void handleInstall(entry)}
                onUpdate={(entry) => void handleUpdate(entry)}
                onUninstall={(entry) => void handleUninstall(entry)}
                onConfigureCursor={() => setCursorModalOpen(true)}
              />
            ))}
          </div>
        )}
      </AuthorPanelListShell>

      <Modal
        title={editingAgent ? "编辑自定义运行入口" : "新增自定义运行入口"}
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        footer={[
          <Button key="cancel" onClick={() => setModalOpen(false)}>
            取消
          </Button>,
          <Button key="test" loading={testingAgent} onClick={() => void handleTest()}>
            探测
          </Button>,
          <Button key="save" type="primary" loading={savingAgent} disabled={!canSave} onClick={() => void handleSave()}>
            保存
          </Button>,
        ]}
        destroyOnHidden
      >
        <Form
          form={form}
          layout="vertical"
          className="app-agent-registry-form"
          onValuesChange={handleValuesChange}
          initialValues={{ name: "", command: "", argsText: "", envText: "" }}
        >
          <Form.Item name="name" label="名称" rules={[{ required: true, message: "请输入名称" }]}>
            <Input placeholder="备用 CLI 入口" autoComplete="off" />
          </Form.Item>
          <Form.Item name="command" label="命令" rules={[{ required: true, message: "请输入命令" }]}>
            <Input placeholder="/usr/local/bin/my-agent 或 my-agent" autoComplete="off" />
          </Form.Item>
          <Form.Item name="argsText" label="参数">
            <Input.TextArea rows={3} placeholder="每行一个参数" style={{ fontFamily: "monospace" }} />
          </Form.Item>
          <Form.Item
            name="envText"
            label="环境变量"
            rules={[
              {
                validator: async (_, value: unknown) => {
                  parseEnvText(typeof value === "string" ? value : "");
                },
              },
            ]}
          >
            <Input.TextArea rows={3} placeholder="KEY=value，每行一个" style={{ fontFamily: "monospace" }} />
          </Form.Item>
        </Form>
        {testResult ? (
          <Alert
            className="app-agent-registry-form__probe"
            type={testResult.ok ? "success" : "error"}
            showIcon
            title={testResult.ok ? "探测通过" : "探测失败"}
            description={
              <div style={{ fontFamily: "monospace", fontSize: "11px", whiteSpace: "pre-wrap" }}>
                {testResult.ok ? testResult.resolvedPath : testResult.error}
              </div>
            }
          />
        ) : null}
      </Modal>

      <CursorSdkConfigModal
        open={cursorModalOpen}
        onClose={() => setCursorModalOpen(false)}
        onSaved={() => reload(true)}
      />
    </AuthorPanelPageShell>
  );
}

interface AgentRegistryRowProps {
  agent: DetectedAgent;
  latest?: import("../../types/detectedAgent").LatestVersionInfo;
  busy: boolean;
  installing: boolean;
  updating: boolean;
  uninstalling: boolean;
  onEdit: (agent: DetectedAgent<"custom">) => void;
  onDelete: (id: string) => void;
  onInstall: (agent: DetectedAgent<BuiltinInstallableKind>) => void;
  onUpdate: (agent: DetectedAgent<BuiltinInstallableKind>) => void;
  onUninstall: (agent: DetectedAgent<BuiltinUninstallableKind>) => void;
  onConfigureCursor: () => void;
}

function AgentRegistryRow({
  agent,
  latest,
  busy,
  installing,
  updating,
  uninstalling,
  onEdit,
  onDelete,
  onInstall,
  onUpdate,
  onUninstall,
  onConfigureCursor,
}: AgentRegistryRowProps) {
  const pathText = getAgentPathLabel(agent);
  const versionStatus = describeVersionStatus(agent.installedVersion, latest);

  const { copied, copy } = useCopyToClipboard();

  const handleCopy = useCallback(() => {
    void copy(pathText);
  }, [copy, pathText]);

  const brandClass = `app-agent-registry-card--${agent.kind}`;

  return (
    <article className={`app-agent-registry-card ${brandClass} ${agent.available ? "" : "app-agent-registry-card--error"}`}>
      {/* 头部：Avatar 品牌图标与引擎状态灯 */}
      <div className="app-agent-registry-card__header">
        <span className={`app-agent-registry-card__avatar app-agent-registry-card__avatar--${agent.kind}`}>
          <ThunderboltOutlined />
        </span>
        <div className="app-agent-registry-card__title-area">
          <Typography.Text className="app-agent-registry-card__title" strong>
            {agent.name}
          </Typography.Text>
          <div className="app-agent-registry-card__subtitle">
            {getAgentKindLabel(agent.kind)} · {agent.backend}
          </div>
        </div>

        <div className="app-agent-registry-card__status">
          {isDispatchableAgent(agent) ? (
            <Tag color="success" className="app-agent-registry-card__status-tag">
              <span className="app-agent-registry-card__status-indicator app-agent-registry-card__status-indicator--ok" />
              可派发
            </Tag>
          ) : agent.available ? (
            <HoverHint title="命令已探测，但当前没有对应的会话派发适配器">
              <Tag color="warning" className="app-agent-registry-card__status-tag">已探测 · 暂不可派发</Tag>
            </HoverHint>
          ) : (
            <HoverHint title={agent.failureReason ?? "当前环境尚未配置就绪"}>
              <Tag color="error" className="app-agent-registry-card__status-tag">
                <span className="app-agent-registry-card__status-indicator app-agent-registry-card__status-indicator--error" />
                等待就绪
              </Tag>
            </HoverHint>
          )}
        </div>
      </div>

      {/* 命令/路径 Monospace 显示区 */}
      <div className="app-agent-registry-card__path-box">
        <span className="app-agent-registry-card__path-icon">💻</span>
        <code className="app-agent-registry-card__path-code" title={pathText}>
          {pathText}
        </code>
        <HoverHint title={copied ? "已复制" : "复制路径"}>
          <Button
            type="text"
            size="small"
            className="app-agent-registry-card__copy-btn"
            icon={<CopyFeedbackIcon copied={copied} style={{ fontSize: "11px" }} />}
            onClick={handleCopy}
          />
        </HoverHint>
      </div>

      {/* 中部 Meta 运行时介绍 */}
      <div className="app-agent-registry-card__runtime-desc">
        {describeAgentRuntime(agent)}
      </div>

      {/* 版本 metadata 行:本机已装版本 + npm 最新版本(若已知)。 */}
      {versionStatus ? (
        <div
          className={`app-agent-registry-card__version app-agent-registry-card__version--${versionStatus.tone}`}
        >
          <span className="app-agent-registry-card__version-text">{versionStatus.text}</span>
        </div>
      ) : null}

      {/* 底部 actions 和时间戳 */}
      <div className="app-agent-registry-card__footer">
        <span className="app-agent-registry-card__timestamp">
          探测于 {formatDetectedAt(agent.detectedAt)}
        </span>

        {isAgentKind(agent, "custom") ? (
          <Space size={4} className="app-agent-registry-card__actions">
            <Button title="编辑" size="small" type="text" icon={<EditOutlined />} disabled={busy} onClick={() => onEdit(agent)}>
              编辑
            </Button>
            <Popconfirm
              title="删除自定义运行入口"
              description="将移除这条已保存的运行入口配置。"
              okText="删除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={() => onDelete(agent.id)}
            >
              <Button title="删除" size="small" type="text" danger icon={<DeleteOutlined />} disabled={busy}>
                删除
              </Button>
            </Popconfirm>
          </Space>
        ) : isAgentKind(agent, "cursor") ? (
          <Space size={4} className="app-agent-registry-card__actions">
            <Button
              title="配置 API Key"
              size="small"
              type="primary"
              ghost
              icon={<KeyOutlined />}
              disabled={busy}
              onClick={onConfigureCursor}
            >
              配置 API Key
            </Button>
            {isBuiltinUninstallableAgent(agent) ? (
              <Popconfirm
                title={`卸载 ${agent.name}`}
                description="将清除本地保存的 Cursor API Key，卸载后该入口会回到待就绪状态。"
                okText="确认卸载"
                cancelText="取消"
                okButtonProps={{ danger: true, loading: uninstalling }}
                onConfirm={() => onUninstall(agent)}
              >
                <Button title="一键卸载" size="small" danger icon={<DeleteOutlined />} disabled={busy || uninstalling}>
                  一键卸载
                </Button>
              </Popconfirm>
            ) : null}
          </Space>
        ) : isBuiltinInstallableAgent(agent) && canInstallBuiltinAgent(agent) ? (
          <Space size={4} className="app-agent-registry-card__actions">
            <HoverHint title={getBuiltinInstallCommand(agent.kind)}>
              <Button
                size="small"
                type="primary"
                ghost
                icon={<CloudDownloadOutlined />}
                loading={installing}
                disabled={busy || installing}
                onClick={() => onInstall(agent)}
              >
                一键安装
              </Button>
            </HoverHint>
          </Space>
        ) : isBuiltinUninstallableAgent(agent) && canUninstallBuiltinAgent(agent) ? (
          <Space size={4} className="app-agent-registry-card__actions">
            {isBuiltinInstallableAgent(agent) && canUpdateBuiltinAgent(agent) ? (
              <HoverHint
                title={
                  isUpToDateBuiltinAgent(latest)
                    ? "已是最新版本"
                    : getBuiltinUpdateCommand(agent.kind)
                }
              >
                <Button
                  size="small"
                  type="primary"
                  ghost
                  icon={<SyncOutlined />}
                  loading={updating}
                  disabled={busy || updating || uninstalling || isUpToDateBuiltinAgent(latest)}
                  onClick={() => onUpdate(agent)}
                >
                  一键更新
                </Button>
              </HoverHint>
            ) : null}
            <HoverHint title={getBuiltinUninstallCommand(agent.kind)}>
              <Popconfirm
                title={`卸载 ${agent.name}`}
                description="将执行全局 npm 卸载命令，卸载后该入口会回到待就绪状态。"
                okText="确认卸载"
                cancelText="取消"
                okButtonProps={{ danger: true, loading: uninstalling }}
                onConfirm={() => onUninstall(agent)}
              >
                <Button size="small" danger icon={<DeleteOutlined />} disabled={busy || uninstalling || updating}>
                  一键卸载
                </Button>
              </Popconfirm>
            </HoverHint>
          </Space>
        ) : null}
      </div>
    </article>
  );
}

function customAgentInputFromForm(values: CustomAgentFormValues, fallbackId: string | undefined): CustomAgentInput {
  return {
    id: values.id?.trim() || fallbackId || null,
    name: values.name.trim(),
    command: values.command.trim(),
    args: parseArgsText(values.argsText),
    env: parseEnvText(values.envText),
  };
}

function parseArgsText(raw: string | undefined): string[] {
  return (raw ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseEnvText(raw: string | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of (raw ?? "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) {
      throw new Error("环境变量必须使用 KEY=value 格式");
    }
    const key = trimmed.slice(0, index).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`环境变量名无效：${key}`);
    }
    env[key] = trimmed.slice(index + 1);
  }
  return env;
}

function fingerprintFormValues(values: Partial<CustomAgentFormValues>): string {
  return JSON.stringify({
    id: values.id?.trim() ?? "",
    name: values.name?.trim() ?? "",
    command: values.command?.trim() ?? "",
    args: parseArgsText(values.argsText),
    envText: values.envText ?? "",
  });
}
