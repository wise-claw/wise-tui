import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Button, Collapse, Input, Popconfirm, Select, Space, Tag, Typography, message } from "antd";
import {
  DeleteOutlined,
  ExperimentOutlined,
  SaveOutlined,
  SendOutlined,
  UndoOutlined,
} from "@ant-design/icons";
import { openExternalUrl } from "../../services/openExternal";
import {
  clearWecomConfig,
  loadWecomConfig,
  saveWecomConfig,
  wecomWebhookSend,
  wecomWebhookTest,
  type WecomWebhookConfig,
  type ChannelSendResult,
} from "../../services/remoteChannels";

const DOC_WECOM_BOT = "https://developer.work.weixin.qq.com/document/path/91770";

interface WecomChannelBodyProps {
  onConfiguredChange?: (configured: boolean) => void;
}

function describeResult(result: ChannelSendResult): string {
  if (result.ok) return "发送成功";
  const parts: string[] = [];
  if (result.code) parts.push(`errcode=${result.code}`);
  if (result.message) parts.push(result.message);
  return parts.length > 0 ? parts.join(" · ") : "发送失败";
}

function isLikelyWecomUrl(raw: string): boolean {
  const v = raw.trim();
  if (!v) return true;
  return /^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=.+/i.test(v);
}

export function WecomChannelBody({ onConfiguredChange }: WecomChannelBodyProps) {
  const [webhookUrl, setWebhookUrl] = useState("");
  const [defaultMsgType, setDefaultMsgType] = useState<"text" | "markdown">("markdown");
  const [debugContent, setDebugContent] = useState("**Wise 测试**\n这是一条联通性消息");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [loaded, setLoaded] = useState<WecomWebhookConfig | null>(null);

  const hasUrl = webhookUrl.trim().length > 0;
  const isConfigured = Boolean(loaded?.webhookUrl?.trim());
  const urlLooksValid = isLikelyWecomUrl(webhookUrl);

  useEffect(() => {
    void (async () => {
      const cfg = await loadWecomConfig();
      if (!cfg) {
        onConfiguredChange?.(false);
        return;
      }
      setLoaded(cfg);
      setWebhookUrl(cfg.webhookUrl ?? "");
      setDefaultMsgType(cfg.defaultMsgType ?? "markdown");
      onConfiguredChange?.(Boolean(cfg.webhookUrl?.trim()));
    })();
  }, [onConfiguredChange]);

  const dirty = useMemo(() => {
    if (!loaded) return hasUrl;
    return (
      (loaded.webhookUrl ?? "") !== webhookUrl ||
      (loaded.defaultMsgType ?? "markdown") !== defaultMsgType
    );
  }, [defaultMsgType, hasUrl, loaded, webhookUrl]);

  const handleSave = useCallback(async () => {
    if (!hasUrl) {
      void message.warning("请先填写企业微信 Webhook URL");
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const next: WecomWebhookConfig = {
        webhookUrl: webhookUrl.trim(),
        defaultMsgType,
      };
      await saveWecomConfig(next);
      setLoaded(next);
      onConfiguredChange?.(true);
      setFeedback({ type: "success", text: "企业微信 Webhook 配置已保存" });
      void message.success("企业微信配置已保存");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存失败";
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setSaving(false);
    }
  }, [defaultMsgType, hasUrl, onConfiguredChange, webhookUrl]);

  const handleReset = useCallback(() => {
    setWebhookUrl(loaded?.webhookUrl ?? "");
    setDefaultMsgType(loaded?.defaultMsgType ?? "markdown");
    setFeedback(null);
  }, [loaded]);

  const handleClear = useCallback(async () => {
    setSaving(true);
    setFeedback(null);
    try {
      await clearWecomConfig();
      setLoaded(null);
      setWebhookUrl("");
      setDefaultMsgType("markdown");
      onConfiguredChange?.(false);
      void message.success("已清空企业微信配置");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "清空失败";
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setSaving(false);
    }
  }, [onConfiguredChange]);

  const handleTest = useCallback(async () => {
    if (!hasUrl) {
      void message.warning("请先填写企业微信 Webhook URL");
      return;
    }
    setTesting(true);
    setFeedback(null);
    try {
      const result = await wecomWebhookTest(webhookUrl.trim());
      const text = result.ok ? "联通性测试通过，群内已收到测试消息" : describeResult(result);
      setFeedback({ type: result.ok ? "success" : "error", text });
      if (result.ok) void message.success("企业微信联通性测试通过");
      else void message.error(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setTesting(false);
    }
  }, [hasUrl, webhookUrl]);

  const handleSend = useCallback(async () => {
    if (!hasUrl) {
      void message.warning("请先填写企业微信 Webhook URL");
      return;
    }
    if (!debugContent.trim()) {
      void message.warning("请填写发送内容");
      return;
    }
    setSending(true);
    setFeedback(null);
    try {
      const result = await wecomWebhookSend({
        webhookUrl: webhookUrl.trim(),
        msgType: defaultMsgType,
        content: debugContent,
      });
      const text = result.ok ? "测试消息已发送到企业微信群" : describeResult(result);
      setFeedback({ type: result.ok ? "success" : "error", text });
      if (result.ok) void message.success("已发送到企业微信");
      else void message.error(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setSending(false);
    }
  }, [debugContent, defaultMsgType, hasUrl, webhookUrl]);

  return (
    <div className="app-channels-body app-channels-body--wecom">
      <div className="app-channels-panel__ops">
        <div className="app-channels-panel__ops-head">
          <Typography.Text strong>企业微信群机器人</Typography.Text>
          <Tag color={isConfigured ? "success" : "default"}>{isConfigured ? "已配置" : "未配置"}</Tag>
          <Tag color="blue" bordered={false}>
            单向推送
          </Tag>
          <Space size={8} className="app-channels-panel__ops-actions">
            <Typography.Link
              style={{ fontSize: 12 }}
              onClick={() => void openExternalUrl(DOC_WECOM_BOT)}
            >
              文档：群机器人配置说明
            </Typography.Link>
          </Space>
        </div>
        <Typography.Text className="app-channels-panel__hint">
          企业微信群设置 → 添加群机器人 → 复制 Webhook 地址。支持 Markdown 与纯文本推送。
        </Typography.Text>
      </div>

      <div className="app-channels-body__form">
        <div className="app-channels-body__row">
          <label className="app-channels-body__field">
            <span>Webhook URL</span>
            <Input
              allowClear
              size="small"
              status={urlLooksValid ? undefined : "warning"}
              placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxxxxxxx"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
            />
            {!urlLooksValid ? (
              <Typography.Text type="warning" style={{ fontSize: 11 }}>
                通常以 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key= 开头
              </Typography.Text>
            ) : null}
          </label>
          <label className="app-channels-body__field">
            <span>默认消息类型</span>
            <Select
              size="small"
              value={defaultMsgType}
              onChange={(value) => setDefaultMsgType(value)}
              options={[
                { value: "markdown", label: "Markdown" },
                { value: "text", label: "纯文本" },
              ]}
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
        <Button
          title="联通性测试"
          size="small"
          icon={<ExperimentOutlined />}
          loading={testing}
          disabled={!hasUrl}
          onClick={() => void handleTest()}
        >
          联通性测试
        </Button>
        {dirty && loaded ? (
          <Button size="small" icon={<UndoOutlined />} onClick={handleReset}>
            还原修改
          </Button>
        ) : null}
        {isConfigured ? (
          <Popconfirm
            title="清空企业微信配置？"
            description="清空后将不再向企业微信推送通知。"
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

      <Collapse
        size="small"
        ghost
        className="app-channels-body__collapse-debug"
        items={[
          {
            key: "send",
            label: "发送自定义测试消息",
            children: (
              <div className="app-channels-body__debug">
                <label className="app-channels-body__field">
                  <span>消息内容</span>
                  <Input.TextArea
                    autoSize={{ minRows: 2, maxRows: 5 }}
                    value={debugContent}
                    onChange={(e) => setDebugContent(e.target.value)}
                  />
                </label>
                <Button
                  title="发送到企业微信"
                  size="small"
                  icon={<SendOutlined />}
                  loading={sending}
                  disabled={!hasUrl}
                  onClick={() => void handleSend()}
                >
                  发送到企业微信
                </Button>
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}
