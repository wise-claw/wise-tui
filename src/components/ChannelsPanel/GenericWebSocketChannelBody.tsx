import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Button, Input, Popconfirm, Space, Tag, Typography, message } from "antd";
import {
  ClearOutlined,
  CopyOutlined,
  DeleteOutlined,
  PoweroffOutlined,
  ReloadOutlined,
  SaveOutlined,
  SendOutlined,
  StopOutlined,
} from "@ant-design/icons";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { safeUnlisten } from "../../utils/safeTauriUnlisten";
import {
  clearGenericWsConfig,
  genericWsSendText,
  genericWsStart,
  genericWsStatus,
  genericWsStop,
  loadGenericWsConfig,
  saveGenericWsConfig,
  type GenericWebSocketConfig,
  type GenericWsInboundEvent,
  type GenericWsStatus,
} from "../../services/remoteChannels";

interface GenericWebSocketChannelBodyProps {
  onConfiguredChange?: (configured: boolean) => void;
  onStatusChange?: (status: GenericWsStatus) => void;
}

interface WsTrafficEntry {
  at: string;
  direction: "in" | "out";
  kind: string;
  text: string;
}

function phaseLabel(phase: string | undefined): string {
  switch (phase) {
    case "connected":
      return "已连接";
    case "connecting":
      return "连接中";
    case "reconnecting":
      return "重连中";
    case "stopped":
    default:
      return "未运行";
  }
}

function phaseColor(status: GenericWsStatus): "success" | "processing" | "error" | "default" {
  if (status.lastError && !status.running) return "error";
  if (status.phase === "connected") return "success";
  if (status.phase === "connecting" || status.phase === "reconnecting") return "processing";
  return "default";
}

function formatTime(value?: string | null): string {
  if (!value) return "无";
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(ts);
}

const MAX_TRAFFIC_LOG = 50;

export function GenericWebSocketChannelBody({
  onConfiguredChange,
  onStatusChange,
}: GenericWebSocketChannelBodyProps) {
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [protocol, setProtocol] = useState("");
  const [debugContent, setDebugContent] = useState(() => `{"type":"ping","ts":${Date.now()}}`);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<GenericWsStatus>({ running: false, phase: "stopped" });
  const [trafficLog, setTrafficLog] = useState<WsTrafficEntry[]>([]);
  const [loaded, setLoaded] = useState<GenericWebSocketConfig | null>(null);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const hasUrl = url.trim().length > 0;
  const isConfigured = Boolean(loaded?.url?.trim());
  const urlLooksValid = !hasUrl || /^(wss?:\/\/).+/i.test(url.trim());

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const cfg = await loadGenericWsConfig();
      if (cancelled) return;
      if (cfg) {
        setLoaded(cfg);
        setUrl(cfg.url ?? "");
        setToken(cfg.bearerToken ?? "");
        setProtocol(cfg.protocol ?? "");
        onConfiguredChange?.(Boolean(cfg.url?.trim()));
      } else {
        onConfiguredChange?.(false);
      }
      try {
        const live = await genericWsStatus();
        if (cancelled) return;
        setStatus(live);
        onStatusChange?.(live);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [onConfiguredChange, onStatusChange]);

  useEffect(() => {
    let statusUnlisten: UnlistenFn | null = null;
    let messageUnlisten: UnlistenFn | null = null;
    let cancelled = false;
    void (async () => {
      const u1 = await listen<GenericWsStatus>("wise:generic-ws:status", (event) => {
        setStatus(event.payload);
        onStatusChange?.(event.payload);
      });
      if (cancelled) {
        safeUnlisten(u1);
        return;
      }
      statusUnlisten = u1;

      const u2 = await listen<GenericWsInboundEvent>("wise:generic-ws:message", (event) => {
        const payload = event.payload;
        const entry: WsTrafficEntry = {
          at: payload.at,
          direction: "in",
          kind: payload.kind,
          text:
            payload.kind === "text"
              ? payload.text ?? ""
              : `[binary ${payload.binarySize ?? 0} bytes]`,
        };
        setTrafficLog((prev) => [entry, ...prev].slice(0, MAX_TRAFFIC_LOG));
      });
      if (cancelled) {
        safeUnlisten(u2);
        return;
      }
      messageUnlisten = u2;
    })();
    return () => {
      cancelled = true;
      if (statusUnlisten) safeUnlisten(statusUnlisten);
      if (messageUnlisten) safeUnlisten(messageUnlisten);
    };
  }, [onStatusChange]);

  const dirty = useMemo(() => {
    if (!loaded) return hasUrl;
    return (
      (loaded.url ?? "") !== url ||
      (loaded.bearerToken ?? "") !== token ||
      (loaded.protocol ?? "") !== protocol
    );
  }, [hasUrl, loaded, protocol, token, url]);

  const buildConfig = useCallback(
    (): GenericWebSocketConfig => ({
      url: url.trim(),
      bearerToken: token.trim() || undefined,
      protocol: protocol.trim() || undefined,
    }),
    [protocol, token, url],
  );

  const handleSave = useCallback(async () => {
    if (!hasUrl) {
      void message.warning("请先填写 WebSocket URL");
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const next = buildConfig();
      await saveGenericWsConfig(next);
      setLoaded(next);
      onConfiguredChange?.(true);
      setFeedback({ type: "success", text: "WebSocket 配置已保存" });
      void message.success("WebSocket 配置已保存");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存失败";
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setSaving(false);
    }
  }, [buildConfig, hasUrl, onConfiguredChange]);

  const handleStart = useCallback(async () => {
    if (!hasUrl) {
      void message.warning("请先填写 WebSocket URL");
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const cfg = buildConfig();
      if (dirty || !loaded) {
        await saveGenericWsConfig(cfg);
        setLoaded(cfg);
        onConfiguredChange?.(true);
      }
      const next = await genericWsStart(cfg);
      setStatus(next);
      onStatusChange?.(next);
      setFeedback({ type: "success", text: "已发起 WebSocket 连接" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "启动失败";
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setBusy(false);
    }
  }, [buildConfig, dirty, hasUrl, loaded, onConfiguredChange, onStatusChange]);

  const handleStop = useCallback(async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const next = await genericWsStop();
      setStatus(next);
      onStatusChange?.(next);
      setFeedback({ type: "success", text: "WebSocket 已断开" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "停止失败";
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setBusy(false);
    }
  }, [onStatusChange]);

  const handleClear = useCallback(async () => {
    setSaving(true);
    setFeedback(null);
    try {
      if (status.running) {
        const stopped = await genericWsStop();
        setStatus(stopped);
        onStatusChange?.(stopped);
      }
      await clearGenericWsConfig();
      setLoaded(null);
      setUrl("");
      setToken("");
      setProtocol("");
      onConfiguredChange?.(false);
      void message.success("已清空 WebSocket 配置");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "清空失败";
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setSaving(false);
    }
  }, [onConfiguredChange, onStatusChange, status.running]);

  const handleSend = useCallback(async () => {
    if (!status.running) {
      void message.warning("WebSocket 未运行，无法发送");
      return;
    }
    if (!debugContent.trim()) {
      void message.warning("请填写发送内容");
      return;
    }
    try {
      await genericWsSendText(debugContent);
      setTrafficLog((prev) =>
        [
          {
            at: new Date().toISOString(),
            direction: "out" as const,
            kind: "text",
            text: debugContent,
          },
          ...prev,
        ].slice(0, MAX_TRAFFIC_LOG),
      );
      void message.success("文本帧已发送");
    } catch (err) {
      void message.error(err instanceof Error ? err.message : "发送失败");
    }
  }, [debugContent, status.running]);

  const handleCopyEntry = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      void message.success("已复制帧内容");
    } catch {
      void message.error("复制失败");
    }
  }, []);

  return (
    <div className="app-channels-body app-channels-body--generic-ws">
      <div className="app-channels-panel__ops">
        <div className="app-channels-panel__ops-head">
          <Typography.Text strong>通用 WebSocket 网关</Typography.Text>
          <Tag color={phaseColor(status)}>{phaseLabel(status.phase)}</Tag>
          <Tag color="blue" bordered={false}>
            双向长连接
          </Tag>
          <Space wrap className="app-channels-panel__ops-actions">
            <Button
              title="启动"
              type="primary"
              size="small"
              icon={<PoweroffOutlined />}
              loading={busy}
              disabled={!hasUrl || status.running}
              onClick={() => void handleStart()}
            >
              {dirty && hasUrl && !status.running ? "保存并连接" : "启动"}
            </Button>
            <Button
              title="停止"
              size="small"
              icon={<StopOutlined />}
              loading={busy}
              disabled={!status.running}
              onClick={() => void handleStop()}
            >
              停止
            </Button>
            <Button
              title="刷新"
              size="small"
              icon={<ReloadOutlined />}
              onClick={async () => {
                const live = await genericWsStatus();
                setStatus(live);
                onStatusChange?.(live);
              }}
            >
              刷新
            </Button>
          </Space>
        </div>

        <Typography.Text className="app-channels-panel__hint">
          Wise 作为客户端连接到指定 ws/wss 地址，支持 Bearer Token 与自定义子协议，适合对接自建中继或事件总线。
        </Typography.Text>

        {status.lastError ? (
          <Typography.Text type="danger" className="app-channels-panel__error">
            最近错误：{status.lastError}（{formatTime(status.lastErrorAt)}）
          </Typography.Text>
        ) : null}

        <details className="app-channels-panel__connection-details">
          <summary>连接详情</summary>
          <div className="app-channels-panel__metrics">
            <span>启动：{formatTime(status.startedAt)}</span>
            <span>连接：{formatTime(status.connectedAt)}</span>
            <span>入站：{formatTime(status.lastInboundAt)}</span>
            <span>停止：{formatTime(status.lastStoppedAt)}</span>
          </div>
        </details>
      </div>

      <div className="app-channels-body__form">
        <label className="app-channels-body__field">
          <span>WebSocket URL</span>
          <Input
            allowClear
            size="small"
            status={urlLooksValid ? undefined : "warning"}
            placeholder="wss://example.com/ws"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          {!urlLooksValid ? (
            <Typography.Text type="warning" style={{ fontSize: 11 }}>
              URL 必须以 ws:// 或 wss:// 开头
            </Typography.Text>
          ) : null}
        </label>
        <div className="app-channels-body__row">
          <label className="app-channels-body__field">
            <span>Bearer Token（可选）</span>
            <Input.Password
              allowClear
              size="small"
              autoComplete="off"
              placeholder="作为 Authorization: Bearer ... 发送"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </label>
          <label className="app-channels-body__field">
            <span>Sec-WebSocket-Protocol（可选）</span>
            <Input
              allowClear
              size="small"
              placeholder="例如 mqtt 或 自定义子协议"
              value={protocol}
              onChange={(e) => setProtocol(e.target.value)}
            />
          </label>
        </div>
      </div>

      <Space wrap size={8} className="app-channels-body__actions">
        <Button
          title="保存配置"
          type="primary"
          size="small"
          icon={<SaveOutlined />}
          loading={saving}
          disabled={!dirty}
          onClick={() => void handleSave()}
        >
          保存配置
        </Button>
        {isConfigured ? (
          <Popconfirm
            title="清空 WebSocket 配置？"
            description="若当前正在运行，将同时断开连接。"
            okText="确认清空"
            cancelText="取消"
            onConfirm={() => void handleClear()}
          >
            <Button size="small" danger type="text" icon={<DeleteOutlined />} loading={saving}>
              清空配置
            </Button>
          </Popconfirm>
        ) : null}
      </Space>

      {feedback ? <Alert type={feedback.type} showIcon message={feedback.text} /> : null}

      <div className="app-channels-body__debug">
        <div className="app-channels-webhook__section-head">
          <Typography.Text strong style={{ fontSize: 12 }}>
            发送文本帧
          </Typography.Text>
          <Button
            size="small"
            type="link"
            onClick={() => setDebugContent(`{"type":"ping","ts":${Date.now()}}`)}
          >
            填充 Ping
          </Button>
        </div>
        <Input.TextArea
          autoSize={{ minRows: 2, maxRows: 5 }}
          value={debugContent}
          onChange={(e) => setDebugContent(e.target.value)}
        />
        <Button
          title="发送一帧"
          size="small"
          icon={<SendOutlined />}
          disabled={!status.running}
          onClick={() => void handleSend()}
        >
          发送一帧
        </Button>
      </div>

      <div className="app-channels-body__inbound">
        <div className="app-channels-webhook__section-head">
          <Typography.Text strong style={{ fontSize: 12 }}>
            收发记录（最多保留 {MAX_TRAFFIC_LOG} 条）
          </Typography.Text>
          {trafficLog.length > 0 ? (
            <Button
              size="small"
              type="text"
              icon={<ClearOutlined />}
              onClick={() => setTrafficLog([])}
            >
              清空记录
            </Button>
          ) : null}
        </div>
        {trafficLog.length === 0 ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            尚未收发消息
          </Typography.Text>
        ) : (
          <ul className="app-channels-body__inbound-list">
            {trafficLog.map((item, idx) => (
              <li key={`${item.at}-${idx}`}>
                <span className="app-channels-body__inbound-time">{formatTime(item.at)}</span>
                <span className={`app-channels-body__inbound-kind app-channels-body__inbound-kind--${item.direction}`}>
                  {item.direction === "out" ? "出站" : "入站"} · {item.kind}
                </span>
                <span className="app-channels-body__inbound-text">{item.text}</span>
                <Button
                  size="small"
                  type="text"
                  icon={<CopyOutlined />}
                  title="复制帧内容"
                  onClick={() => void handleCopyEntry(item.text)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
