import { memo, useCallback, useEffect, useState } from "react";
import { App, Button, Space, Tag, Tooltip, Typography } from "antd";
import {
  ClockCircleOutlined,
  CopyOutlined,
  GatewayOutlined,
  LinkOutlined,
  ReloadOutlined,
} from "@ant-design/icons";
import { getWebhookBridgeInfo } from "../../services/collaboration/agentAutomations";
import { dingtalkStreamGatewayStatus, type DingTalkStreamGatewayStatus } from "../../services/dingtalkStreamGateway";
import { genericWsStatus, type GenericWsStatus } from "../../services/remoteChannels";
import { ChannelsPanel } from "../ChannelsPanel";
import "./ChannelsWorkbench.css";

export interface ChannelsWorkbenchProps {
  onOpenScheduledTasks?: () => void;
}

export const ChannelsWorkbench = memo(function ChannelsWorkbench({
  onOpenScheduledTasks,
}: ChannelsWorkbenchProps) {
  const { message } = App.useApp();
  const [webhookBaseUrl, setWebhookBaseUrl] = useState<string | null>(null);
  const [dingtalkStatus, setDingtalkStatus] = useState<DingTalkStreamGatewayStatus | null>(null);
  const [wsStatus, setWsStatus] = useState<GenericWsStatus | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const refreshStatus = useCallback(async () => {
    setRefreshing(true);
    try {
      const [bridge, dingtalk, ws] = await Promise.all([
        getWebhookBridgeInfo().catch(() => null),
        dingtalkStreamGatewayStatus().catch(() => null),
        genericWsStatus().catch(() => null),
      ]);
      setWebhookBaseUrl(bridge?.baseUrl ?? null);
      setDingtalkStatus(dingtalk);
      setWsStatus(ws);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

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
              <Tag color={dingtalkStatus?.running ? "success" : "default"} bordered={false}>
                钉钉网关：{dingtalkStatus?.running ? "已连接" : "未运行"}
              </Tag>
              <Tag color={wsStatus?.running ? "success" : "default"} bordered={false}>
                WebSocket：{wsStatus?.running ? "已连接" : "未运行"}
              </Tag>
              {webhookBaseUrl ? (
                <Tooltip title={`本地 HTTP Webhook 桥接：${webhookBaseUrl}`}>
                  <button
                    type="button"
                    className="channels-workbench__webhook-pill"
                    onClick={handleCopyWebhookBase}
                  >
                    <LinkOutlined />
                    <span>Webhook 桥接已就绪</span>
                    <CopyOutlined />
                  </button>
                </Tooltip>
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
            onClick={() => void refreshStatus()}
          >
            刷新状态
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
          <ChannelsPanel />
        </div>
      </main>
    </div>
  );
});
