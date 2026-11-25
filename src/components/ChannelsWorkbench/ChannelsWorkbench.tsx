import { memo, useCallback, useEffect, useRef, useState } from "react";
import { App, Button, Space, Tag, Tooltip, Typography } from "antd";
import {
  BranchesOutlined,
  ClockCircleOutlined,
  CompassOutlined,
  CopyOutlined,
  DeploymentUnitOutlined,
  GatewayOutlined,
  LinkOutlined,
  ReloadOutlined,
  RobotOutlined,
} from "@ant-design/icons";
import { navigateWiseWorkbench } from "../../services/wiseUiNavigation";
import { loadWiseChannelStatusSnapshot } from "../../services/wiseCapabilityGraph";
import {
  consumeWorkbenchNavigationIntent,
  peekWorkbenchNavigationIntent,
  subscribeWorkbenchNavigationIntent,
} from "../../stores/workbenchNavigationIntentStore";
import { updateWiseWorkbenchPulse } from "../../stores/wiseWorkbenchPulseStore";
import { ChannelsPanel, type ChannelKey } from "../ChannelsPanel";
import "./ChannelsWorkbench.css";

const VALID_CHANNEL_TABS = new Set<ChannelKey>([
  "collab",
  "dingtalk",
  "feishu",
  "wecom",
  "telegram",
  "websocket",
  "webhook",
]);

export interface ChannelsWorkbenchProps {
  onOpenScheduledTasks?: () => void;
}

export const ChannelsWorkbench = memo(function ChannelsWorkbench({
  onOpenScheduledTasks,
}: ChannelsWorkbenchProps) {
  const { message } = App.useApp();
  const [webhookBaseUrl, setWebhookBaseUrl] = useState<string | null>(null);
  const [dingtalkRunning, setDingtalkRunning] = useState(false);
  const [wsRunning, setWsRunning] = useState(false);
  const [outboundCount, setOutboundCount] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [requestedChannel, setRequestedChannel] = useState<{ key: ChannelKey; nonce: number } | null>(null);
  const channelNonceRef = useRef(0);

  const selectChannel = useCallback((key: ChannelKey) => {
    channelNonceRef.current += 1;
    setRequestedChannel({ key, nonce: channelNonceRef.current });
  }, []);

  const refreshStatus = useCallback(async (syncChildren = false) => {
    setRefreshing(true);
    try {
      if (syncChildren) {
        setRefreshNonce((prev) => prev + 1);
      }
      const snap = await loadWiseChannelStatusSnapshot().catch(() => null);
      if (!snap) return;
      setWebhookBaseUrl(snap.webhookBaseUrl);
      setDingtalkRunning(snap.dingtalkRunning);
      setWsRunning(snap.genericWsRunning);
      setOutboundCount(snap.configuredOutboundCount);
      updateWiseWorkbenchPulse({
        configuredChannelCount: snap.configuredOutboundCount + snap.connectedGatewayCount,
        connectedGatewayCount: snap.connectedGatewayCount,
        webhookBridgeReady: Boolean(snap.webhookBaseUrl),
      });
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus(false);
  }, [refreshStatus]);

  useEffect(() => {
    const applyPendingIntent = () => {
      const peeked = peekWorkbenchNavigationIntent("channels");
      if (!peeked) return;
      const intent = consumeWorkbenchNavigationIntent("channels", peeked.id);
      if (!intent) return;
      if (intent.tab && VALID_CHANNEL_TABS.has(intent.tab as ChannelKey)) {
        selectChannel(intent.tab as ChannelKey);
      }
    };
    applyPendingIntent();
    return subscribeWorkbenchNavigationIntent(applyPendingIntent);
  }, [selectChannel]);

  const handleCopyWebhookBase = useCallback(() => {
    if (!webhookBaseUrl) return;
    void navigator.clipboard
      .writeText(webhookBaseUrl)
      .then(() => message.success("已复制本地 Webhook 桥接地址"))
      .catch(() => message.error("复制失败"));
  }, [message, webhookBaseUrl]);

  return (
    <div className="channels-workbench" aria-label="远程入口工作台">
      <header className="channels-workbench__header">
        <div className="channels-workbench__header-left">
          <div className="channels-workbench__title-row">
            <span className="channels-workbench__title-icon">
              <GatewayOutlined />
            </span>
            <Typography.Title level={4} className="channels-workbench__title">
              远程入口
            </Typography.Title>
            <div className="channels-workbench__stats">
              <button
                type="button"
                className="channels-workbench__stat-btn"
                onClick={() => selectChannel("dingtalk")}
              >
                <Tag color={dingtalkRunning ? "success" : "default"} bordered={false}>
                  钉钉网关：{dingtalkRunning ? "已连接" : "未运行"}
                </Tag>
              </button>
              <button
                type="button"
                className="channels-workbench__stat-btn"
                onClick={() => selectChannel("websocket")}
              >
                <Tag color={wsRunning ? "success" : "default"} bordered={false}>
                  WebSocket：{wsRunning ? "已连接" : "未运行"}
                </Tag>
              </button>
              <button
                type="button"
                className="channels-workbench__stat-btn"
                onClick={() => selectChannel("feishu")}
              >
                <Tag color={outboundCount > 0 ? "blue" : "default"} bordered={false}>
                  推送通道：{outboundCount} 已配置
                </Tag>
              </button>
              {webhookBaseUrl ? (
                <Space size={4}>
                  <Tooltip title="查看本地 Webhook 桥接与触发器列表">
                    <button
                      type="button"
                      className="channels-workbench__webhook-pill"
                      onClick={() => selectChannel("webhook")}
                    >
                      <LinkOutlined />
                      <span>Webhook 桥接已就绪</span>
                    </button>
                  </Tooltip>
                  <Tooltip title={`复制基地址：${webhookBaseUrl}`}>
                    <button
                      type="button"
                      className="channels-workbench__webhook-copy"
                      aria-label="复制本地 Webhook 桥接地址"
                      onClick={handleCopyWebhookBase}
                    >
                      <CopyOutlined />
                    </button>
                  </Tooltip>
                </Space>
              ) : null}
            </div>
          </div>
          <p className="channels-workbench__subtitle">
            统一管理协作收件箱、钉钉、飞书、企业微信、Telegram、通用 WebSocket 与本地 Webhook 远程接入。
          </p>
        </div>

        <Space size={8} wrap>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={refreshing}
            onClick={() => void refreshStatus(true)}
          >
            刷新状态
          </Button>
          <Button
            size="small"
            icon={<RobotOutlined />}
            onClick={() => navigateWiseWorkbench("bot")}
          >
            Bot 搭档
          </Button>
          <Button
            size="small"
            icon={<BranchesOutlined />}
            onClick={() => navigateWiseWorkbench("workflows")}
          >
            工作流编排
          </Button>
          <Button
            size="small"
            icon={<CompassOutlined />}
            onClick={() => navigateWiseWorkbench("agents")}
          >
            智能体
          </Button>
          <Button
            size="small"
            icon={<DeploymentUnitOutlined />}
            onClick={() => navigateWiseWorkbench("agents", { tab: "a2a" })}
          >
            A2A 互联
          </Button>
          {onOpenScheduledTasks ? (
            <Button
              size="small"
              icon={<ClockCircleOutlined />}
              onClick={onOpenScheduledTasks}
            >
              Webhook / 事件自动化
            </Button>
          ) : null}
        </Space>
      </header>

      <main className="channels-workbench__body">
        <div className="channels-workbench__stage">
          <ChannelsPanel
            requestedChannelKey={requestedChannel?.key ?? null}
            requestedChannelNonce={requestedChannel?.nonce ?? 0}
            refreshNonce={refreshNonce}
            onStatusSnapshotDirty={() => void refreshStatus(false)}
            onOpenScheduledTasks={onOpenScheduledTasks}
          />
        </div>
      </main>
    </div>
  );
});
