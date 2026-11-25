import {
  ApiOutlined,
  CloudServerOutlined,
  DingdingOutlined,
  GatewayOutlined,
  InboxOutlined,
  LinkOutlined,
  MessageOutlined,
  ReloadOutlined,
  SendOutlined,
} from "@ant-design/icons";
import { Button, Empty, Space, Tabs, Tag, Typography, message } from "antd";
import { AuthorPanelListShell, AuthorPanelPageShell } from "../AuthorPanel/AuthorPanelPageShell";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { DingTalkEnterpriseBotPopoverBody } from "../DingTalkEnterpriseBotPopoverBody";
import { loadDingTalkEnterpriseBotConfig } from "../../services/dingtalkEnterpriseBot";
import {
  dingtalkStreamGatewayIsRunning,
  dingtalkStreamGatewayStart,
  dingtalkStreamGatewayStatus,
  dingtalkStreamGatewayStop,
  type DingTalkStreamGatewayStatus,
} from "../../services/dingtalkStreamGateway";
import {
  genericWsStatus,
  loadFeishuConfig,
  loadGenericWsConfig,
  loadTelegramConfig,
  loadWecomConfig,
  type GenericWsStatus,
} from "../../services/remoteChannels";
import { getWebhookBridgeInfo } from "../../services/collaboration/agentAutomations";
import { startAdaptiveInterval } from "../../utils/adaptivePoll";
import { FeishuChannelBody } from "./FeishuChannelBody";
import { WecomChannelBody } from "./WecomChannelBody";
import { TelegramChannelBody } from "./TelegramChannelBody";
import { GenericWebSocketChannelBody } from "./GenericWebSocketChannelBody";
import { LocalWebhookChannelBody } from "./LocalWebhookChannelBody";
import { CollabInboxChannelBody } from "../Collaboration/channel/CollabInboxChannelBody";
import "./index.css";

export type ChannelKey =
  | "collab"
  | "dingtalk"
  | "feishu"
  | "wecom"
  | "telegram"
  | "websocket"
  | "webhook";

export interface ChannelsPanelProps {
  requestedChannelKey?: ChannelKey | null;
  requestedChannelNonce?: number;
  refreshNonce?: number;
  onStatusSnapshotDirty?: () => void;
  onOpenScheduledTasks?: () => void;
}

interface ChannelDefinition {
  key: ChannelKey;
  title: string;
  icon: ReactNode;
}

const CHANNELS: ChannelDefinition[] = [
  { key: "collab", title: "协作收件箱", icon: <InboxOutlined /> },
  { key: "dingtalk", title: "钉钉", icon: <DingdingOutlined /> },
  { key: "feishu", title: "飞书", icon: <MessageOutlined /> },
  { key: "wecom", title: "企业微信", icon: <SendOutlined /> },
  { key: "telegram", title: "Telegram", icon: <ApiOutlined /> },
  { key: "websocket", title: "通用 WebSocket", icon: <CloudServerOutlined /> },
  { key: "webhook", title: "本地 Webhook", icon: <LinkOutlined /> },
];

export function ChannelsPanel({
  requestedChannelKey = null,
  requestedChannelNonce = 0,
  refreshNonce = 0,
  onStatusSnapshotDirty,
  onOpenScheduledTasks,
}: ChannelsPanelProps = {}) {
  const [activeKey, setActiveKey] = useState<ChannelKey>(requestedChannelKey ?? "dingtalk");

  useEffect(() => {
    if (requestedChannelKey) {
      setActiveKey(requestedChannelKey);
    }
  }, [requestedChannelKey, requestedChannelNonce]);

  // 钉钉 Stream 网关状态
  const [dingTalkConfigured, setDingTalkConfigured] = useState(false);
  const [streamRunning, setStreamRunning] = useState(false);
  const [streamStatus, setStreamStatus] = useState<DingTalkStreamGatewayStatus | null>(null);
  const [streamBusy, setStreamBusy] = useState(false);

  // 其它渠道的「已配置」状态（挂载时预加载，之后由各自 Body 回调实时同步）
  const [feishuConfigured, setFeishuConfigured] = useState(false);
  const [wecomConfigured, setWecomConfigured] = useState(false);
  const [telegramConfigured, setTelegramConfigured] = useState(false);
  const [wsConfigured, setWsConfigured] = useState(false);
  const [wsStatus, setWsStatus] = useState<GenericWsStatus>({ running: false, phase: "stopped" });
  const [webhookReady, setWebhookReady] = useState(false);
  const dingtalkRefreshSequenceRef = useRef(0);

  const refreshDingtalk = useCallback(async () => {
    const sequence = ++dingtalkRefreshSequenceRef.current;
    const [config, status] = await Promise.all([
      loadDingTalkEnterpriseBotConfig().catch(() => null),
      dingtalkStreamGatewayStatus().catch(async () => {
        const running = await dingtalkStreamGatewayIsRunning().catch(() => false);
        return {
          running,
          phase: running ? "connected" : "stopped",
        } satisfies DingTalkStreamGatewayStatus;
      }),
    ]);
    if (sequence !== dingtalkRefreshSequenceRef.current) return;
    setDingTalkConfigured(
      Boolean(config?.appKey?.trim() && config.appSecret?.trim() && config.robotCode?.trim()),
    );
    setStreamRunning(status.running);
    setStreamStatus(status);
  }, []);

  const refreshAllChannelMeta = useCallback(async () => {
    const [feishu, wecom, telegram, wsCfg, wsLive, bridge] = await Promise.all([
      loadFeishuConfig().catch(() => null),
      loadWecomConfig().catch(() => null),
      loadTelegramConfig().catch(() => null),
      loadGenericWsConfig().catch(() => null),
      genericWsStatus().catch(() => null),
      getWebhookBridgeInfo().catch(() => null),
    ]);
    setFeishuConfigured(Boolean(feishu?.webhookUrl?.trim()));
    setWecomConfigured(Boolean(wecom?.webhookUrl?.trim()));
    setTelegramConfigured(Boolean(telegram?.botToken?.trim()));
    setWsConfigured(Boolean(wsCfg?.url?.trim()));
    if (wsLive) setWsStatus(wsLive);
    setWebhookReady(Boolean(bridge?.baseUrl?.trim()));
  }, []);

  useEffect(() => {
    void refreshAllChannelMeta();
    void refreshDingtalk();
  }, [refreshAllChannelMeta, refreshDingtalk, refreshNonce]);

  useEffect(() => {
    if (activeKey !== "dingtalk") return;
    void refreshDingtalk();
    return startAdaptiveInterval(refreshDingtalk, 5000, 20000);
  }, [activeKey, refreshDingtalk]);

  const handleToggleDingTalk = useCallback(
    async (next: boolean) => {
      if (next && !dingTalkConfigured) {
        const cfg = await loadDingTalkEnterpriseBotConfig().catch(() => null);
        const ready = Boolean(cfg?.appKey?.trim() && cfg.appSecret?.trim() && cfg.robotCode?.trim());
        if (!ready) return;
        setDingTalkConfigured(true);
      }
      setStreamBusy(true);
      try {
        if (next) {
          await dingtalkStreamGatewayStart();
        } else {
          await dingtalkStreamGatewayStop();
        }
        await refreshDingtalk();
        onStatusSnapshotDirty?.();
      } catch (err) {
        await refreshDingtalk();
        onStatusSnapshotDirty?.();
        void message.error(err instanceof Error ? err.message : "钉钉远程入口切换失败");
      } finally {
        setStreamBusy(false);
      }
    },
    [dingTalkConfigured, onStatusSnapshotDirty, refreshDingtalk],
  );

  const handleDingTalkConfigChange = useCallback(
    (configured: boolean) => {
      setDingTalkConfigured(configured);
      void refreshDingtalk();
      onStatusSnapshotDirty?.();
    },
    [onStatusSnapshotDirty, refreshDingtalk],
  );

  const handleFeishuConfiguredChange = useCallback(
    (configured: boolean) => {
      setFeishuConfigured(configured);
      onStatusSnapshotDirty?.();
    },
    [onStatusSnapshotDirty],
  );

  const handleWecomConfiguredChange = useCallback(
    (configured: boolean) => {
      setWecomConfigured(configured);
      onStatusSnapshotDirty?.();
    },
    [onStatusSnapshotDirty],
  );

  const handleTelegramConfiguredChange = useCallback(
    (configured: boolean) => {
      setTelegramConfigured(configured);
      onStatusSnapshotDirty?.();
    },
    [onStatusSnapshotDirty],
  );

  const handleWsConfiguredChange = useCallback(
    (configured: boolean) => {
      setWsConfigured(configured);
      onStatusSnapshotDirty?.();
    },
    [onStatusSnapshotDirty],
  );

  const handleWsStatusChange = useCallback(
    (next: GenericWsStatus) => {
      setWsStatus(next);
      onStatusSnapshotDirty?.();
    },
    [onStatusSnapshotDirty],
  );

  const handleWebhookConfiguredChange = useCallback(
    (ready: boolean) => {
      setWebhookReady(ready);
    },
    [],
  );

  const cardMeta = useCallback(
    (
      channel: ChannelDefinition,
    ): { label: string; configured: boolean; running?: boolean; hasError?: boolean } => {
      switch (channel.key) {
        case "collab":
          return { configured: true, label: "多仓库协作通知与投递" };
        case "dingtalk":
          return {
            configured: dingTalkConfigured,
            running: streamRunning,
            hasError: Boolean(streamStatus?.lastError && !streamRunning),
            label: dingtalkRowMeta({ configured: dingTalkConfigured, status: streamStatus }),
          };
        case "feishu":
          return {
            configured: feishuConfigured,
            label: feishuConfigured ? "Webhook 已配置" : "未配置",
          };
        case "wecom":
          return {
            configured: wecomConfigured,
            label: wecomConfigured ? "Webhook 已配置" : "未配置",
          };
        case "telegram":
          return {
            configured: telegramConfigured,
            label: telegramConfigured ? "Bot 已配置" : "未配置",
          };
        case "websocket":
          return {
            configured: wsConfigured,
            running: wsStatus.running,
            hasError: Boolean(wsStatus.lastError && !wsStatus.running),
            label: wsConfigured ? `已配置 · ${phaseLabel(wsStatus.phase)}` : "未配置",
          };
        case "webhook":
          return {
            configured: webhookReady,
            running: webhookReady,
            label: webhookReady ? "本地 HTTP 桥接已就绪" : "待启动",
          };
      }
    },
    [
      dingTalkConfigured,
      feishuConfigured,
      streamRunning,
      streamStatus,
      telegramConfigured,
      webhookReady,
      wecomConfigured,
      wsConfigured,
      wsStatus.lastError,
      wsStatus.phase,
      wsStatus.running,
    ],
  );

  return (
    <AuthorPanelPageShell
      className="app-channels-panel"
      icon={<GatewayOutlined />}
      title="远程入口"
      subtitle="移动端通知、回执与远程控制"
    >
      <AuthorPanelListShell className="app-channels-panel__list-shell">
        <div className="app-channels-hub__grid" aria-label="渠道网关">
          {CHANNELS.map((channel) => {
            const meta = cardMeta(channel);
            const isActive = activeKey === channel.key;
            const statusClass = meta.hasError
              ? " app-channels-hub__status--error"
              : meta.running
                ? " app-channels-hub__status--running"
                : meta.configured
                  ? " app-channels-hub__status--ready"
                  : "";
            return (
              <button
                title={`${channel.title}：${meta.label}`}
                aria-pressed={isActive}
                key={channel.key}
                type="button"
                className={`app-channels-hub__card${isActive ? " app-channels-hub__card--active" : ""}${!meta.configured ? " app-channels-hub__card--unconfigured" : ""}`}
                onClick={() => setActiveKey(channel.key)}
              >
                <span className={`app-channels-hub__card-icon app-channels-hub__card-icon--${channel.key}`} aria-hidden>
                  {channel.icon}
                </span>
                <span className="app-channels-hub__card-title">{channel.title}</span>
                <span
                  className={`app-channels-hub__status${statusClass}`}
                  title={meta.label}
                  aria-label={meta.label}
                />
              </button>
            );
          })}
        </div>

        <div className="app-channels-hub__detail">
          {activeKey === "collab" ? (
            <CollabInboxChannelBody
              externalConfigured={{
                feishu: feishuConfigured,
                wecom: wecomConfigured,
                telegram: telegramConfigured,
              }}
              onNavigateChannel={(target) => setActiveKey(target)}
            />
          ) : activeKey === "dingtalk" ? (
            <DingtalkChannelBody
              dingTalkConfigured={dingTalkConfigured}
              streamStatus={streamStatus}
              streamBusy={streamBusy}
              onRefreshStatus={refreshDingtalk}
              onToggleDingTalk={handleToggleDingTalk}
              onConfigChange={handleDingTalkConfigChange}
            />
          ) : activeKey === "feishu" ? (
            <FeishuChannelBody onConfiguredChange={handleFeishuConfiguredChange} />
          ) : activeKey === "wecom" ? (
            <WecomChannelBody onConfiguredChange={handleWecomConfiguredChange} />
          ) : activeKey === "telegram" ? (
            <TelegramChannelBody onConfiguredChange={handleTelegramConfiguredChange} />
          ) : activeKey === "websocket" ? (
            <GenericWebSocketChannelBody
              onConfiguredChange={handleWsConfiguredChange}
              onStatusChange={handleWsStatusChange}
            />
          ) : activeKey === "webhook" ? (
            <LocalWebhookChannelBody
              onConfiguredChange={handleWebhookConfiguredChange}
              onStatusChange={onStatusSnapshotDirty}
              onOpenScheduledTasks={onOpenScheduledTasks}
            />
          ) : (
            <Empty
              className="app-channels-panel__placeholder"
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="该渠道暂未实现"
            />
          )}
        </div>
      </AuthorPanelListShell>
    </AuthorPanelPageShell>
  );
}

interface DingtalkChannelBodyProps {
  dingTalkConfigured: boolean;
  streamStatus: DingTalkStreamGatewayStatus | null;
  streamBusy: boolean;
  onRefreshStatus: () => void | Promise<void>;
  onToggleDingTalk: (next: boolean) => void | Promise<void>;
  onConfigChange: (configured: boolean) => void;
}

function formatStatusTime(value?: string | null): string {
  if (!value) return "无";
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(ts);
}

function phaseLabel(phase?: string | null): string {
  if (phase === "connected") return "已连接";
  if (phase === "connecting") return "连接中";
  if (phase === "reconnecting") return "重连中";
  return "未运行";
}

function dingtalkRowMeta({
  configured,
  status,
}: {
  configured: boolean;
  status: DingTalkStreamGatewayStatus | null;
}): string {
  const configLabel = configured ? "已配置" : "未配置";
  const phase = status?.lastError ? "网关异常" : phaseLabel(status?.phase);
  return `${configLabel} · ${phase}`;
}

function DingtalkChannelBody({
  dingTalkConfigured,
  streamStatus,
  streamBusy,
  onRefreshStatus,
  onToggleDingTalk,
  onConfigChange,
}: DingtalkChannelBodyProps) {
  const status: DingTalkStreamGatewayStatus = streamStatus ?? { running: false, phase: "stopped" };
  return (
    <div className="app-channels-panel__body">
      <div className="app-channels-panel__ops">
        <div className="app-channels-panel__ops-head">
          <div>
            <Typography.Text strong>钉钉 Stream 网关</Typography.Text>
          </div>
          <Tag color={status.running ? "success" : status.lastError ? "error" : "default"}>
            {phaseLabel(status.phase)}
          </Tag>
          <Tag color="blue" bordered={false}>
            双向长连接
          </Tag>
          <Space wrap className="app-channels-panel__ops-actions">
            <Button
              type="primary"
              size="small"
              loading={streamBusy}
              disabled={!dingTalkConfigured || status.running}
              onClick={() => void onToggleDingTalk(true)}
            >
              启动
            </Button>
            <Button
              size="small"
              loading={streamBusy}
              disabled={!status.running}
              onClick={() => void onToggleDingTalk(false)}
            >
              停止
            </Button>
            <Button title="刷新" size="small" icon={<ReloadOutlined />} onClick={() => void onRefreshStatus()}>
              刷新
            </Button>
          </Space>
        </div>
        {status.lastError ? (
          <Typography.Text type="danger" className="app-channels-panel__error">
            {status.lastError}
          </Typography.Text>
        ) : null}
        {dingTalkConfigured ? null : (
          <Typography.Text className="app-channels-panel__hint">
            填写 AppKey、AppSecret 与 robotCode 后，可直接点击下方「保存并启动网关」一步接入。
          </Typography.Text>
        )}

        <details className="app-channels-panel__connection-details">
          <summary>连接详情</summary>
          <div className="app-channels-panel__metrics">
            <span>连接：{formatStatusTime(status.connectedAt)}</span>
            <span>入站：{formatStatusTime(status.lastInboundAt)}</span>
            <span>错误：{formatStatusTime(status.lastErrorAt)}</span>
          </div>
        </details>
      </div>
      <Tabs
        size="small"
        className="app-channels-panel__dingtalk-tabs"
        items={[
          {
            key: "config",
            label: "配置",
            children: (
              <DingTalkEnterpriseBotPopoverBody
                compact
                streamRunning={status.running}
                onConfigChange={onConfigChange}
                onSaveAndStart={() => onToggleDingTalk(true)}
              />
            ),
          },
          {
            key: "debug",
            label: "联调",
            children: <DingTalkEnterpriseBotPopoverBody compact initialSection="debug" />,
          },
          {
            key: "push",
            label: "中继",
            children: <DingTalkEnterpriseBotPopoverBody compact initialSection="push" />,
          },
          {
            key: "docs",
            label: "指南与指令",
            children: <DingTalkEnterpriseBotPopoverBody compact initialSection="docs" />,
          },
        ]}
      />
    </div>
  );
}
