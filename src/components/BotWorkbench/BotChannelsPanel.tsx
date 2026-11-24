import { memo, useCallback, useEffect, useState } from "react";
import { App as AntApp, Button, Divider, Empty, Space, Tag, Typography } from "antd";
import {
  ApiOutlined,
  CopyOutlined,
  GatewayOutlined,
  LinkOutlined,
  ReloadOutlined,
  ScheduleOutlined,
} from "@ant-design/icons";
import {
  getWebhookBridgeInfo,
  listAgentAutomations,
  type AgentAutomation,
} from "../../services/collaboration/agentAutomations";
import { dingtalkStreamGatewayStatus, type DingTalkStreamGatewayStatus } from "../../services/dingtalkStreamGateway";
import { genericWsStatus, type GenericWsStatus } from "../../services/remoteChannels";
import { getA2aServerStatus } from "../../services/a2a";
import type { A2aServerStatus } from "../../types/a2a";
import { buildWebhookCurlSnippet } from "../../services/collaboration/cronPresets";

export interface BotChannelsPanelProps {
  agentId: string;
  refreshKey?: number;
  onOpenChannelsWorkbench?: () => void;
  onOpenRoutinesTab?: () => void;
}

export const BotChannelsPanel = memo(function BotChannelsPanel({
  agentId,
  refreshKey = 0,
  onOpenChannelsWorkbench,
  onOpenRoutinesTab,
}: BotChannelsPanelProps) {
  const { message } = AntApp.useApp();
  const [webhookBaseUrl, setWebhookBaseUrl] = useState<string | null>(null);
  const [dingtalk, setDingtalk] = useState<DingTalkStreamGatewayStatus | null>(null);
  const [ws, setWs] = useState<GenericWsStatus | null>(null);
  const [a2aStatus, setA2aStatus] = useState<A2aServerStatus | null>(null);
  const [webhookRules, setWebhookRules] = useState<AgentAutomation[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [bridge, dt, generic, a2a, allRules] = await Promise.all([
        getWebhookBridgeInfo().catch(() => null),
        dingtalkStreamGatewayStatus().catch(() => null),
        genericWsStatus().catch(() => null),
        getA2aServerStatus().catch(() => null),
        listAgentAutomations().catch(() => [] as AgentAutomation[]),
      ]);
      setWebhookBaseUrl(bridge?.baseUrl ?? null);
      setDingtalk(dt);
      setWs(generic);
      setA2aStatus(a2a);
      setWebhookRules(allRules.filter((r) => r.agentId === agentId && r.triggerKind === "webhook"));
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      message.success(`已复制${label}`);
    } catch {
      message.error("复制失败");
    }
  };

  return (
    <div className="bot-inspector-section">
      <div className="bot-inspector-toolbar" style={{ justifyContent: "space-between" }}>
        <Typography.Text strong>
          <GatewayOutlined style={{ marginRight: 6 }} />
          全渠道入口与远程网关
        </Typography.Text>
        <Space size={4}>
          <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void load()} />
          {onOpenChannelsWorkbench && (
            <Button size="small" type="primary" ghost onClick={onOpenChannelsWorkbench}>
              管理远程入口
            </Button>
          )}
        </Space>
      </div>

      <Typography.Text type="secondary" style={{ display: "block", fontSize: 12, marginBottom: 10 }}>
        将 Bot 接入外部聊天与监控生态（钉钉、飞书、企业微信、Telegram、通用 WebSocket 与本地 HTTP Webhook）。
      </Typography.Text>

      <div className="bot-channel-status-grid">
        <div className="bot-channel-status-card">
          <div className="bot-channel-status-card__head">
            <strong>标准 A2A 协议网关</strong>
            <Tag color={a2aStatus?.running ? "success" : "default"}>
              {a2aStatus?.running ? "全局已联通" : "按需自启"}
            </Tag>
          </div>
          <div className="bot-channel-status-card__desc">
            <Space size={4} wrap>
              <code>{`${a2aStatus?.baseUrl ?? "http://127.0.0.1:9321"}/a2a/agents/${agentId}`}</code>
              <Button
                size="small"
                type="link"
                icon={<CopyOutlined />}
                style={{ paddingInline: 2 }}
                onClick={() =>
                  void copyText(
                    `${a2aStatus?.baseUrl ?? "http://127.0.0.1:9321"}/a2a/agents/${agentId}`,
                    "A2A 端点地址",
                  )
                }
              >
                复制
              </Button>
            </Space>
          </div>
        </div>

        <div className="bot-channel-status-card">
          <div className="bot-channel-status-card__head">
            <strong>钉钉 Stream 网关</strong>
            <Tag color={dingtalk?.running ? "success" : "default"}>
              {dingtalk?.running ? "已连接" : "未运行"}
            </Tag>
          </div>
          <div className="bot-channel-status-card__desc">
            接收钉钉群 @机器人 消息并路由到 Wise 智能体。
          </div>
        </div>

        <div className="bot-channel-status-card">
          <div className="bot-channel-status-card__head">
            <strong>通用 WebSocket / 多平台网关</strong>
            <Tag color={ws?.running ? "success" : "default"}>
              {ws?.running ? "已连接" : "未运行"}
            </Tag>
          </div>
          <div className="bot-channel-status-card__desc">
            支持飞书、企业微信、Telegram、Slack 等外部通道桥接。
          </div>
        </div>

        <div className="bot-channel-status-card">
          <div className="bot-channel-status-card__head">
            <strong>本地 HTTP Webhook 桥</strong>
            <Tag color={webhookBaseUrl ? "processing" : "default"}>
              {webhookBaseUrl ? "已就绪" : "待启动"}
            </Tag>
          </div>
          <div className="bot-channel-status-card__desc">
            {webhookBaseUrl ? (
              <Space size={4} wrap>
                <code>{webhookBaseUrl}</code>
                <Button
                  size="small"
                  type="link"
                  icon={<CopyOutlined />}
                  style={{ paddingInline: 2 }}
                  onClick={() => void copyText(webhookBaseUrl, "Webhook 基地址")}
                >
                  复制
                </Button>
              </Space>
            ) : (
              "发送一次任务或配置 Webhook Routine 后自动启动。"
            )}
          </div>
        </div>
      </div>

      <Divider style={{ margin: "14px 0 10px" }} />

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
        <Typography.Text strong>
          <ApiOutlined style={{ marginRight: 6 }} />
          本 Bot 专属 Webhook 触发器（{webhookRules.length}）
        </Typography.Text>
        {onOpenRoutinesTab && (
          <Button size="small" type="link" icon={<ScheduleOutlined />} onClick={onOpenRoutinesTab}>
            新建 Webhook
          </Button>
        )}
      </div>

      {webhookRules.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="尚未为当前 Bot 配置 Webhook 触发器"
        />
      ) : (
        <div className="bot-skill-cards">
          {webhookRules.map((rule) => {
            const url = webhookBaseUrl && rule.webhookToken ? `${webhookBaseUrl}/${rule.webhookToken}` : null;
            return (
              <div key={rule.id} className="bot-skill-card">
                <div className="bot-skill-card__head">
                  <strong>{rule.name}</strong>
                  <Tag color={rule.enabled ? "success" : "default"}>
                    {rule.enabled ? "已启用" : "已暂停"}
                  </Tag>
                </div>
                <div className="bot-skill-card__desc">{rule.prompt}</div>
                {url && (
                  <div className="bot-skill-card__footer">
                    <Space size={4}>
                      <Button
                        size="small"
                        icon={<LinkOutlined />}
                        onClick={() => void copyText(url, "Webhook URL")}
                      >
                        复制 URL
                      </Button>
                      <Button
                        size="small"
                        icon={<CopyOutlined />}
                        onClick={() =>
                          void copyText(
                            buildWebhookCurlSnippet(webhookBaseUrl, rule.webhookToken!),
                            "curl 测试命令",
                          )
                        }
                      >
                        复制 curl
                      </Button>
                    </Space>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
