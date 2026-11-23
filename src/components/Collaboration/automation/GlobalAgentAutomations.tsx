import "./AgentAutomationCards.css";
import { AgentAutomationEditor } from "./AgentAutomationEditor";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useState } from "react";
import {
  App,
  Alert,
  Button,
  Dropdown,
  Empty,
  Form,
  Input,
  List,
  Modal,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  ApiOutlined,
  CalendarOutlined,
  ClockCircleOutlined,
  CopyOutlined,
  HistoryOutlined,
  MoreOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import type { CollabAgentSummary } from "../../../types/collaboration";
import { formatCollabError, listCollabAgents, newCollabRequestId, onCollabChanged } from "../../../services/collaboration";
import {
  deleteAgentAutomation,
  emitAgentEvent,
  getWebhookBridgeInfo,
  listAgentAutomationRuns,
  listAgentAutomations,
  runAgentAutomation,
  saveAgentAutomation,
  type AgentAutomation,
  type AgentAutomationRunRecord,
} from "../../../services/collaboration/agentAutomations";
import { describeCronExpression } from "../../../services/collaboration/cronPresets";
import { openCollabRequirementDetail } from "../../../stores/collabUiStore";
import { CollabAgentCreateModal } from "../agents/CollabAgentCreateModal";
import { CollabAgentEditorDrawer } from "../agents/CollabAgentEditorDrawer";
import { formatAutomationIntervalLabel } from "../agents/globalAgentWorkspaceState";

export const createEmptyAutomationRule = (agentId = ""): AgentAutomation => ({
  id: "",
  name: "",
  agentId,
  prompt: "",
  triggerKind: "cron",
  intervalMinutes: 60,
  scheduleExpr: "0 9 * * *",
  eventName: "",
  webhookToken: null,
  skillId: null,
  isolateThread: true,
  enabled: true,
  nextRunAt: 0,
  revision: 0,
  lastRun: null,
});

function triggerIcon(kind: AgentAutomation["triggerKind"]) {
  switch (kind) {
    case "cron":
      return <CalendarOutlined />;
    case "event":
      return <ThunderboltOutlined />;
    case "webhook":
      return <ApiOutlined />;
    default:
      return <ClockCircleOutlined />;
  }
}

function triggerSummary(rule: AgentAutomation): string {
  switch (rule.triggerKind) {
    case "cron":
      return describeCronExpression(rule.scheduleExpr);
    case "event":
      return `事件 · ${rule.eventName}`;
    case "webhook":
      return rule.webhookToken ? `Webhook · ${rule.webhookToken.slice(0, 12)}…` : "Webhook 触发";
    default:
      return formatAutomationIntervalLabel(rule.intervalMinutes);
  }
}

function nextRunSummary(rule: AgentAutomation): string {
  if (!rule.enabled) return "已暂停";
  if (rule.triggerKind === "event") return "等待匹配事件";
  if (rule.triggerKind === "webhook") return "等待 HTTP 请求";
  if (!rule.nextRunAt) return "待计算";
  return new Date(rule.nextRunAt).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function GlobalAgentAutomations({
  agentId,
  actionsTargetId,
  presetDraft,
  onPresetConsumed,
  onOpenThread,
}: {
  agentId?: string;
  actionsTargetId?: string;
  presetDraft?: Partial<AgentAutomation> | null;
  onPresetConsumed?: () => void;
  onOpenThread?: (threadId: string) => void;
} = {}) {
  const { message, modal } = App.useApp();
  const [rules, setRules] = useState<AgentAutomation[]>([]);
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [editor, setEditor] = useState<AgentAutomation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [editingAgent, setEditingAgent] = useState<string | null>(null);
  const [event, setEvent] = useState<{ name: string; payload: string } | null>(null);
  const [webhookBaseUrl, setWebhookBaseUrl] = useState<string | null>(null);
  const [runsModal, setRunsModal] = useState<{ rule: AgentAutomation; runs: AgentAutomationRunRecord[] } | null>(null);

  const reload = useCallback(async () => {
    try {
      const [allRules, allAgents] = await Promise.all([listAgentAutomations(), listCollabAgents()]);
      setRules(agentId ? allRules.filter((rule) => rule.agentId === agentId) : allRules);
      setAgents(allAgents);
      setError(null);
    } catch (e) {
      setError(formatCollabError(e));
    }
  }, [agentId]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void reload();
    void getWebhookBridgeInfo()
      .then((info) => {
        if (!disposed) setWebhookBaseUrl(info.baseUrl);
      })
      .catch(() => {});
    void onCollabChanged(() => void reload()).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [reload]);

  useEffect(() => {
    if (!presetDraft) return;
    setEditor({
      ...createEmptyAutomationRule(agentId ?? ""),
      ...presetDraft,
      agentId: presetDraft.agentId ?? agentId ?? "",
    });
    onPresetConsumed?.();
  }, [agentId, onPresetConsumed, presetDraft]);

  const mutate = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
      await reload();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(false);
    }
  };

  const [actionsTarget, setActionsTarget] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setActionsTarget(actionsTargetId ? document.getElementById(actionsTargetId) : null);
  }, [actionsTargetId]);

  const handleOpenRuns = async (rule: AgentAutomation) => {
    try {
      const runs = await listAgentAutomationRuns(rule.id, 30);
      setRunsModal({ rule, runs });
    } catch (e) {
      message.error(formatCollabError(e));
    }
  };

  const handleTestRun = async (r: AgentAutomation) => {
    await mutate(async () => {
      const reqId = await runAgentAutomation(r.id, newCollabRequestId("manual"));
      if (reqId) {
        const latestRuns = await listAgentAutomationRuns(r.id, 1).catch(() => []);
        const tid = latestRuns[0]?.threadId;
        if (tid && onOpenThread) {
          message.success(`已试运行「${r.name}」，已切换到独立线程`);
          onOpenThread(tid);
        } else if (agentId) {
          message.success(`已试运行「${r.name}」，正在执行`);
        } else {
          openCollabRequirementDetail(reqId);
        }
      } else {
        message.error("未能派发，请查看最近执行中的错误");
      }
    });
  };

  const addButton = (
    <Button size="small" icon={<PlusOutlined />} onClick={() => setEditor(createEmptyAutomationRule(agentId ?? ""))}>
      新建 Routine
    </Button>
  );

  const globalAgents = agents.filter((a) => (!agentId || a.id === agentId) && a.activeRevision > 0);

  return (
    <section
      className="global-agent-automations"
      aria-label="智能体自动化"
      style={agentId ? { flexShrink: 0 } : { marginBottom: 24 }}
    >
      {actionsTarget ? createPortal(addButton, actionsTarget) : null}
      {!actionsTarget && (
        <Space wrap style={{ width: "100%", justifyContent: "space-between", marginBottom: 12 }}>
          <Typography.Title level={5} style={{ margin: 0 }}>
            {agentId ? "自动化 Routines" : "智能体自动化"}
          </Typography.Title>
          <Space wrap>
            {!agentId && (
              <Button size="small" onClick={() => setCreatingAgent(true)}>
                创建全局智能体
              </Button>
            )}
            <Button size="small" onClick={() => setEvent({ name: "", payload: "{}" })}>
              发送事件
            </Button>
            <Button
              size="small"
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => setEditor(createEmptyAutomationRule(agentId ?? ""))}
            >
              新建 Routine
            </Button>
          </Space>
        </Space>
      )}
      {!agentId && (
        <p>
          支持固定计划（Cron）、周期轮询、事件与本地 Webhook 触发。每次自动运行默认进入独立会话线程，便于复盘与追问。
        </p>
      )}
      {error && (
        <Alert
          type="error"
          showIcon
          message={error}
          action={<Button onClick={() => void reload()}>重试</Button>}
        />
      )}
      {rules.length > 0 ? (
        <div className="agent-automation-cards">
          {rules.map((r) => (
            <article
              key={r.id}
              className={`agent-automation-card${r.enabled ? "" : " agent-automation-card--paused"}`}
            >
              <header>
                <span className="agent-automation-card__icon">{triggerIcon(r.triggerKind)}</span>
                <button className="agent-automation-card__title" onClick={() => setEditor(r)} title={r.name}>
                  {r.name}
                </button>
                <Tooltip title="试运行一次（Test Run）">
                  <Button
                    type="text"
                    size="small"
                    icon={<PlayCircleOutlined />}
                    aria-label={`立即执行${r.name}`}
                    disabled={busy}
                    onClick={() => void handleTestRun(r)}
                  />
                </Tooltip>
                <Tooltip title="查看运行记录">
                  <Button
                    type="text"
                    size="small"
                    icon={<HistoryOutlined />}
                    aria-label={`${r.name}运行记录`}
                    onClick={() => void handleOpenRuns(r)}
                  />
                </Tooltip>
                <Switch
                  size="small"
                  aria-label={`${r.name}自动化启用状态`}
                  checked={r.enabled}
                  disabled={busy}
                  onChange={(enabled) => void mutate(() => saveAgentAutomation({ ...r, enabled }))}
                />
                <Dropdown
                  trigger={["click"]}
                  menu={{
                    items: [
                      { key: "edit", label: "编辑 Routine" },
                      { key: "duplicate", label: "复制为新 Routine", icon: <CopyOutlined /> },
                      { key: "run", label: "试运行（Test Run）", disabled: busy },
                      { key: "runs", label: "查看运行历史" },
                      ...(r.triggerKind === "webhook" && r.webhookToken
                        ? [{ key: "copy-webhook", label: "复制 Webhook 地址", icon: <CopyOutlined /> }]
                        : []),
                      ...(r.lastRun?.threadId && onOpenThread
                        ? [{ key: "open-thread", label: "打开最近运行线程" }]
                        : []),
                      ...(r.lastRun?.requirementId ? [{ key: "history", label: "查看最近执行详情" }] : []),
                      { key: "delete", label: "删除 Routine", danger: true, disabled: busy },
                    ],
                    onClick: ({ key }) => {
                      if (key === "edit") setEditor(r);
                      if (key === "duplicate") {
                        setEditor({
                          ...r,
                          id: "",
                          name: `${r.name}（副本）`,
                          enabled: false,
                          webhookToken: null,
                          nextRunAt: 0,
                          revision: 0,
                          lastRun: null,
                        });
                      }
                      if (key === "runs") void handleOpenRuns(r);
                      if (key === "copy-webhook" && r.webhookToken) {
                        const url = webhookBaseUrl
                          ? `${webhookBaseUrl}/${r.webhookToken}`
                          : `http://127.0.0.1:<端口>/v1/webhooks/${r.webhookToken}`;
                        void navigator.clipboard
                          .writeText(url)
                          .then(() => message.success("已复制 Webhook 地址"))
                          .catch(() => message.error("复制失败"));
                      }
                      if (key === "open-thread" && r.lastRun?.threadId && onOpenThread) {
                        onOpenThread(r.lastRun.threadId);
                      }
                      if (key === "history" && r.lastRun?.requirementId) {
                        openCollabRequirementDetail(r.lastRun.requirementId);
                      }
                      if (key === "run") void handleTestRun(r);
                      if (key === "delete") {
                        modal.confirm({
                          title: `删除自动化「${r.name}」？`,
                          content: "已产生的执行记录与线程仍会保留。",
                          okText: "删除",
                          cancelText: "取消",
                          onOk: () => mutate(() => deleteAgentAutomation(r.id)),
                        });
                      }
                    },
                  }}
                >
                  <Button type="text" size="small" icon={<MoreOutlined />} aria-label={`${r.name}更多操作`} />
                </Dropdown>
              </header>
              {!agentId && (
                <div className="agent-automation-card__agent">
                  {agents.find((a) => a.id === r.agentId)?.name ?? r.agentId}
                </div>
              )}
              <dl>
                <div>
                  <dt>触发规则</dt>
                  <dd>
                    {triggerSummary(r)}
                    {r.skillId ? <Tag style={{ marginInlineStart: 6 }}>技能: {r.skillId}</Tag> : null}
                  </dd>
                </div>
                <div>
                  <dt>下次触发</dt>
                  <dd>{nextRunSummary(r)}</dd>
                </div>
              </dl>
              {r.lastRun?.error && (
                <div className="agent-automation-card__error" role="status">
                  最近执行失败：{r.lastRun.error}
                </div>
              )}
            </article>
          ))}
        </div>
      ) : (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={agentId ? "暂无 Routine，可新建定时计划、事件或 Webhook 触发" : "还没有智能体自动化任务"}
        >
          <Button
            size="small"
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => setEditor(createEmptyAutomationRule(agentId ?? ""))}
          >
            新建第一个 Routine
          </Button>
        </Empty>
      )}

      <AgentAutomationEditor
        rule={editor}
        agents={globalAgents}
        scoped={!!agentId}
        busy={busy}
        onCancel={() => setEditor(null)}
        onSave={async (rule) => {
          await mutate(async () => {
            await saveAgentAutomation(rule);
            setEditor(null);
          });
        }}
      />

      <Modal
        title={runsModal ? `${runsModal.rule.name} · 运行记录` : "运行记录"}
        open={runsModal != null}
        footer={null}
        onCancel={() => setRunsModal(null)}
        width={620}
      >
        <List
          size="small"
          dataSource={runsModal?.runs ?? []}
          locale={{ emptyText: "暂无运行记录" }}
          renderItem={(run) => (
            <List.Item
              actions={[
                ...(run.threadId && onOpenThread
                  ? [
                      <Button
                        key="thr"
                        size="small"
                        type="link"
                        onClick={() => {
                          setRunsModal(null);
                          onOpenThread(run.threadId!);
                        }}
                      >
                        打开线程
                      </Button>,
                    ]
                  : []),
                ...(run.requirementId
                  ? [
                      <Button
                        key="det"
                        size="small"
                        type="link"
                        onClick={() => {
                          setRunsModal(null);
                          openCollabRequirementDetail(run.requirementId!);
                        }}
                      >
                        执行详情
                      </Button>,
                    ]
                  : []),
              ]}
            >
              <Space direction="vertical" size={2}>
                <Space size={6} wrap>
                  <Tag color={run.error ? "error" : "success"}>{run.error ? "派发失败" : "已派发"}</Tag>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {new Date(run.createdAt).toLocaleString("zh-CN")}
                  </Typography.Text>
                  <Typography.Text code style={{ fontSize: 11 }}>
                    {run.triggerKey.slice(0, 32)}
                  </Typography.Text>
                </Space>
                {run.error && <Typography.Text type="danger">{run.error}</Typography.Text>}
              </Space>
            </List.Item>
          )}
        />
      </Modal>

      <Modal
        title="发送智能体事件"
        open={event != null}
        okText="发送"
        cancelText="取消"
        confirmLoading={busy}
        onCancel={() => setEvent(null)}
        onOk={() =>
          event &&
          void mutate(async () => {
            if (!event.name.trim()) throw new Error("请填写事件名称");
            const payload: unknown = JSON.parse(event.payload);
            await emitAgentEvent(newCollabRequestId("event"), event.name.trim(), payload);
            setEvent(null);
            message.success("事件已入队，将触发匹配的已启用任务");
          })
        }
      >
        {event && (
          <Form layout="vertical">
            <Form.Item label="事件名称" required>
              <Input value={event.name} onChange={(e) => setEvent({ ...event, name: e.target.value })} />
            </Form.Item>
            <Form.Item label="事件数据（JSON）">
              <Input.TextArea
                rows={5}
                value={event.payload}
                onChange={(e) => setEvent({ ...event, payload: e.target.value })}
              />
            </Form.Item>
          </Form>
        )}
      </Modal>

      <CollabAgentCreateModal
        open={creatingAgent}
        onClose={() => setCreatingAgent(false)}
        onCreated={(id) => {
          setCreatingAgent(false);
          setEditingAgent(id);
          void reload();
        }}
      />
      {editingAgent && (
        <CollabAgentEditorDrawer
          open
          agentId={editingAgent}
          onClose={() => {
            setEditingAgent(null);
            void reload();
          }}
        />
      )}
    </section>
  );
}

export function AgentAutomationHeader({ agentId, actionsTargetId }: { agentId: string; actionsTargetId?: string }) {
  return <GlobalAgentAutomations agentId={agentId} actionsTargetId={actionsTargetId} />;
}
