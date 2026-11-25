import { useCallback, useEffect, useState } from "react";
import { App as AntApp, Button, Empty, Popconfirm, Space, Tag, Tooltip, Typography } from "antd";
import {
  ClockCircleOutlined,
  CopyOutlined,
  LinkOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SyncOutlined,
} from "@ant-design/icons";
import {
  getWebhookBridgeInfo,
  listAgentAutomations,
  rotateAgentAutomationWebhook,
  runAgentAutomation,
  type AgentAutomation,
} from "../../services/collaboration/agentAutomations";
import { buildWebhookCurlSnippet } from "../../services/collaboration/cronPresets";

export interface LocalWebhookChannelBodyProps {
  onConfiguredChange?: (configured: boolean) => void;
  onStatusChange?: () => void;
  onOpenScheduledTasks?: () => void;
}

function formatRunTime(ts?: number | null): string {
  if (!ts) return "从未触发";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(ts);
}

export function LocalWebhookChannelBody({
  onConfiguredChange,
  onStatusChange,
  onOpenScheduledTasks,
}: LocalWebhookChannelBodyProps) {
  const { message } = AntApp.useApp();
  const [baseUrl, setBaseUrl] = useState<string | null>(null);
  const [port, setPort] = useState<number | null>(null);
  const [rules, setRules] = useState<AgentAutomation[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyRuleId, setBusyRuleId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [bridge, allRules] = await Promise.all([
        getWebhookBridgeInfo().catch(() => null),
        listAgentAutomations().catch(() => [] as AgentAutomation[]),
      ]);
      const nextBaseUrl = bridge?.baseUrl?.trim() || null;
      const webhookRules = allRules.filter((r) => r.triggerKind === "webhook");
      setBaseUrl(nextBaseUrl);
      setPort(bridge?.port ?? null);
      setRules(webhookRules);
      onConfiguredChange?.(Boolean(nextBaseUrl));
    } finally {
      setLoading(false);
    }
  }, [onConfiguredChange]);

  useEffect(() => {
    void load();
  }, [load]);

  const copyText = useCallback(
    async (text: string, label: string) => {
      try {
        await navigator.clipboard.writeText(text);
        message.success(`已复制${label}`);
      } catch {
        message.error("复制失败");
      }
    },
    [message],
  );

  const handleTestTrigger = useCallback(
    async (rule: AgentAutomation) => {
      setBusyRuleId(rule.id);
      try {
        const reqId = `webhook-test-${Date.now()}`;
        await runAgentAutomation(rule.id, reqId);
        message.success(`已触发「${rule.name}」`);
        await load();
        onStatusChange?.();
      } catch (err) {
        message.error(err instanceof Error ? err.message : "触发失败");
      } finally {
        setBusyRuleId(null);
      }
    },
    [load, message, onStatusChange],
  );

  const handleRotateToken = useCallback(
    async (rule: AgentAutomation) => {
      setBusyRuleId(rule.id);
      try {
        await rotateAgentAutomationWebhook(rule.id);
        message.success(`已轮换「${rule.name}」的 Webhook Token`);
        await load();
        onStatusChange?.();
      } catch (err) {
        message.error(err instanceof Error ? err.message : "轮换失败");
      } finally {
        setBusyRuleId(null);
      }
    },
    [load, message, onStatusChange],
  );

  const enabledCount = rules.filter((r) => r.enabled).length;
  const sampleCurl = buildWebhookCurlSnippet(baseUrl, rules[0]?.webhookToken ?? "<your-webhook-token>");

  return (
    <div className="app-channels-body app-channels-body--webhook">
      <div className="app-channels-panel__ops">
        <div className="app-channels-panel__ops-head">
          <div>
            <Typography.Text strong>本地 HTTP Webhook 桥接</Typography.Text>
          </div>
          <Tag color={baseUrl ? "success" : "default"}>{baseUrl ? "运行中" : "未启动"}</Tag>
          <Tag color="blue" bordered={false}>
            本地 HTTP 入站
          </Tag>
          {port ? <Tag bordered={false}>端口 {port}</Tag> : null}
          <Space wrap size={6} className="app-channels-panel__ops-actions">
            {baseUrl ? (
              <Button
                size="small"
                icon={<CopyOutlined />}
                onClick={() => void copyText(baseUrl, "本地 Webhook 基地址")}
              >
                复制基地址
              </Button>
            ) : null}
            {onOpenScheduledTasks ? (
              <Button
                size="small"
                type="primary"
                icon={<ClockCircleOutlined />}
                onClick={onOpenScheduledTasks}
              >
                管理自动化规则
              </Button>
            ) : null}
            <Button
              title="刷新"
              size="small"
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={() => void load()}
            >
              刷新
            </Button>
          </Space>
        </div>

        <Typography.Text className="app-channels-panel__hint">
          {baseUrl ? (
            <>
              外部脚本、CI/CD 或监控告警可通过 <Typography.Text code>{baseUrl}/&lt;token&gt;</Typography.Text>{" "}
              发送 <Typography.Text code>POST</Typography.Text> 请求，直接唤醒对应智能体自动化规则（已启用{" "}
              {enabledCount}/{rules.length} 条）。
            </>
          ) : (
            "本地 Webhook 桥接服务尚未就绪。创建 Webhook 类型的自动化规则或重启应用后会自动监听本机回环端口。"
          )}
        </Typography.Text>
      </div>

      <div className="app-channels-webhook__section">
        <div className="app-channels-webhook__section-head">
          <Typography.Text strong>已配置的 Webhook 触发器（{rules.length}）</Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
            每条规则拥有独立 Token，可单独复制调用地址、立即联调或轮换密钥
          </Typography.Text>
        </div>

        {rules.length === 0 ? (
          <div className="app-channels-webhook__empty">
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="暂无 Webhook 类型自动化规则"
            >
              {onOpenScheduledTasks ? (
                <Button size="small" type="primary" onClick={onOpenScheduledTasks}>
                  去创建 Webhook 规则
                </Button>
              ) : null}
            </Empty>
          </div>
        ) : (
          <div className="app-channels-webhook__list">
            {rules.map((rule) => {
              const endpoint =
                baseUrl && rule.webhookToken
                  ? `${baseUrl}/${rule.webhookToken}`
                  : rule.webhookToken
                    ? `http://127.0.0.1:<端口>/v1/webhooks/${rule.webhookToken}`
                    : null;
              const isBusy = busyRuleId === rule.id;
              return (
                <div key={rule.id} className="app-channels-webhook__item">
                  <div className="app-channels-webhook__item-head">
                    <Space size={6} wrap>
                      <Typography.Text strong>{rule.name}</Typography.Text>
                      <Tag color={rule.enabled ? "success" : "default"} bordered={false}>
                        {rule.enabled ? "已启用" : "已暂停"}
                      </Tag>
                      {rule.lastRun?.error ? (
                        <Tooltip title={rule.lastRun.error}>
                          <Tag color="error" bordered={false}>
                            上次失败
                          </Tag>
                        </Tooltip>
                      ) : rule.lastRun ? (
                        <Tag bordered={false}>上次：{formatRunTime(rule.lastRun.createdAt)}</Tag>
                      ) : null}
                    </Space>
                    <Space size={4} wrap>
                      {endpoint ? (
                        <>
                          <Button
                            size="small"
                            icon={<LinkOutlined />}
                            onClick={() => void copyText(endpoint, "Webhook URL")}
                          >
                            复制 URL
                          </Button>
                          <Button
                            size="small"
                            icon={<CopyOutlined />}
                            onClick={() =>
                              void copyText(
                                buildWebhookCurlSnippet(baseUrl, rule.webhookToken!),
                                "curl 命令",
                              )
                            }
                          >
                            复制 curl
                          </Button>
                        </>
                      ) : null}
                      <Button
                        size="small"
                        icon={<PlayCircleOutlined />}
                        loading={isBusy}
                        onClick={() => void handleTestTrigger(rule)}
                      >
                        立即测试
                      </Button>
                      {rule.webhookToken ? (
                        <Popconfirm
                          title="轮换 Webhook Token？"
                          description="旧地址将立即失效，需同步更新外部调用方。"
                          okText="确认轮换"
                          cancelText="取消"
                          onConfirm={() => void handleRotateToken(rule)}
                        >
                          <Button size="small" icon={<SyncOutlined />} loading={isBusy}>
                            轮换密钥
                          </Button>
                        </Popconfirm>
                      ) : null}
                    </Space>
                  </div>
                  {rule.prompt ? (
                    <Typography.Paragraph
                      type="secondary"
                      ellipsis={{ rows: 2 }}
                      className="app-channels-webhook__item-prompt"
                    >
                      {rule.prompt}
                    </Typography.Paragraph>
                  ) : null}
                  {endpoint ? (
                    <code className="app-channels-webhook__item-url">{endpoint}</code>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="app-channels-body__debug">
        <div className="app-channels-webhook__section-head">
          <Typography.Text strong style={{ fontSize: 12 }}>
            快速调用示例（curl）
          </Typography.Text>
          <Button
            size="small"
            type="link"
            icon={<CopyOutlined />}
            onClick={() => void copyText(sampleCurl, "curl 示例")}
          >
            复制示例
          </Button>
        </div>
        <pre className="app-channels-webhook__code">{sampleCurl}</pre>
      </div>
    </div>
  );
}
