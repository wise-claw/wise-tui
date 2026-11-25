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
  clearFeishuConfig,
  feishuWebhookSend,
  feishuWebhookTest,
  loadFeishuConfig,
  saveFeishuConfig,
  type FeishuWebhookConfig,
  type ChannelSendResult,
} from "../../services/remoteChannels";

const DOC_FEISHU_CUSTOM_BOT = "https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot";

interface FeishuChannelBodyProps {
  /** 父组件通过此回调感知「已配置」状态变化，用于渠道卡片标签更新 */
  onConfiguredChange?: (configured: boolean) => void;
}

function describeResult(result: ChannelSendResult): string {
  if (result.ok) return "发送成功";
  const parts: string[] = [];
  if (result.code) parts.push(`code=${result.code}`);
  if (result.message) parts.push(result.message);
  return parts.length > 0 ? parts.join(" · ") : "发送失败";
}

function isLikelyFeishuUrl(raw: string): boolean {
  const v = raw.trim();
  if (!v) return true;
  return /^https:\/\/open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/.+/i.test(v);
}

export function FeishuChannelBody({ onConfiguredChange }: FeishuChannelBodyProps) {
  const [webhookUrl, setWebhookUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [defaultMsgType, setDefaultMsgType] = useState<"text" | "post">("text");
  const [defaultTitle, setDefaultTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [sending, setSending] = useState(false);
  const [debugContent, setDebugContent] = useState("Wise 测试消息");
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [loaded, setLoaded] = useState<FeishuWebhookConfig | null>(null);

  const hasUrl = webhookUrl.trim().length > 0;
  const isConfigured = Boolean(loaded?.webhookUrl?.trim());
  const urlLooksValid = isLikelyFeishuUrl(webhookUrl);

  useEffect(() => {
    void (async () => {
      const cfg = await loadFeishuConfig();
      if (!cfg) {
        onConfiguredChange?.(false);
        return;
      }
      setLoaded(cfg);
      setWebhookUrl(cfg.webhookUrl ?? "");
      setSecret(cfg.secret ?? "");
      setDefaultMsgType(cfg.defaultMsgType ?? "text");
      setDefaultTitle(cfg.defaultTitle ?? "");
      onConfiguredChange?.(Boolean(cfg.webhookUrl?.trim()));
    })();
  }, [onConfiguredChange]);

  const dirty = useMemo(() => {
    if (!loaded) return hasUrl;
    return (
      (loaded.webhookUrl ?? "") !== webhookUrl ||
      (loaded.secret ?? "") !== secret ||
      (loaded.defaultMsgType ?? "text") !== defaultMsgType ||
      (loaded.defaultTitle ?? "") !== defaultTitle
    );
  }, [defaultMsgType, defaultTitle, hasUrl, loaded, secret, webhookUrl]);

  const handleSave = useCallback(async () => {
    if (!hasUrl) {
      void message.warning("请先填写飞书 Webhook URL");
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const next: FeishuWebhookConfig = {
        webhookUrl: webhookUrl.trim(),
        secret: secret.trim() || undefined,
        defaultMsgType,
        defaultTitle: defaultTitle.trim() || undefined,
      };
      await saveFeishuConfig(next);
      setLoaded(next);
      onConfiguredChange?.(true);
      setFeedback({ type: "success", text: "飞书 Webhook 配置已保存" });
      void message.success("飞书配置已保存");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存失败";
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setSaving(false);
    }
  }, [defaultMsgType, defaultTitle, hasUrl, onConfiguredChange, secret, webhookUrl]);

  const handleReset = useCallback(() => {
    setWebhookUrl(loaded?.webhookUrl ?? "");
    setSecret(loaded?.secret ?? "");
    setDefaultMsgType(loaded?.defaultMsgType ?? "text");
    setDefaultTitle(loaded?.defaultTitle ?? "");
    setFeedback(null);
  }, [loaded]);

  const handleClear = useCallback(async () => {
    setSaving(true);
    setFeedback(null);
    try {
      await clearFeishuConfig();
      setLoaded(null);
      setWebhookUrl("");
      setSecret("");
      setDefaultMsgType("text");
      setDefaultTitle("");
      onConfiguredChange?.(false);
      void message.success("已清空飞书配置");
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
      void message.warning("请先填写飞书 Webhook URL");
      return;
    }
    setTesting(true);
    setFeedback(null);
    try {
      const result = await feishuWebhookTest({
        webhookUrl: webhookUrl.trim(),
        secret: secret.trim() || null,
      });
      const text = result.ok ? "联通性测试通过，群内已收到测试消息" : describeResult(result);
      setFeedback({ type: result.ok ? "success" : "error", text });
      if (result.ok) void message.success("飞书联通性测试通过");
      else void message.error(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setTesting(false);
    }
  }, [hasUrl, secret, webhookUrl]);

  const handleSend = useCallback(async () => {
    if (!hasUrl) {
      void message.warning("请先填写飞书 Webhook URL");
      return;
    }
    if (!debugContent.trim()) {
      void message.warning("请填写发送内容");
      return;
    }
    setSending(true);
    setFeedback(null);
    try {
      const result = await feishuWebhookSend({
        webhookUrl: webhookUrl.trim(),
        secret: secret.trim() || null,
        msgType: defaultMsgType,
        content: debugContent,
        title: defaultMsgType === "post" ? (defaultTitle.trim() || null) : null,
      });
      const text = result.ok ? "测试消息已发送到飞书群" : describeResult(result);
      setFeedback({ type: result.ok ? "success" : "error", text });
      if (result.ok) void message.success("已发送到飞书");
      else void message.error(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setSending(false);
    }
  }, [debugContent, defaultMsgType, defaultTitle, hasUrl, secret, webhookUrl]);

  return (
    <div className="app-channels-body app-channels-body--feishu">
      <div className="app-channels-panel__ops">
        <div className="app-channels-panel__ops-head">
          <Typography.Text strong>飞书自定义机器人</Typography.Text>
          <Tag color={isConfigured ? "success" : "default"}>{isConfigured ? "已配置" : "未配置"}</Tag>
          <Tag color="blue" bordered={false}>
            单向推送
          </Tag>
          <Space size={8} className="app-channels-panel__ops-actions">
            <Typography.Link
              style={{ fontSize: 12 }}
              onClick={() => void openExternalUrl(DOC_FEISHU_CUSTOM_BOT)}
            >
              文档：添加自定义机器人
            </Typography.Link>
          </Space>
        </div>
        <Typography.Text className="app-channels-panel__hint">
          飞书群设置 → 群机器人 → 添加自定义机器人，复制 Webhook 地址。启用「签名校验」时一并填写 secret。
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
              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/xxxxxxxx"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
            />
            {!urlLooksValid ? (
              <Typography.Text type="warning" style={{ fontSize: 11 }}>
                通常以 https://open.feishu.cn/open-apis/bot/v2/hook/ 开头
              </Typography.Text>
            ) : null}
          </label>
          <label className="app-channels-body__field">
            <span>签名校验 secret（可选）</span>
            <Input.Password
              allowClear
              size="small"
              autoComplete="off"
              placeholder="启用「签名校验」时必填"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
          </label>
        </div>
        <div className="app-channels-body__row">
          <label className="app-channels-body__field">
            <span>默认消息类型</span>
            <Select
              size="small"
              value={defaultMsgType}
              onChange={(value) => setDefaultMsgType(value)}
              options={[
                { value: "text", label: "纯文本 text" },
                { value: "post", label: "富文本 post" },
              ]}
            />
          </label>
          <label className="app-channels-body__field">
            <span>post 默认标题</span>
            <Input
              allowClear
              size="small"
              placeholder="可选；post 类型时使用"
              disabled={defaultMsgType !== "post"}
              value={defaultTitle}
              onChange={(e) => setDefaultTitle(e.target.value)}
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
            title="清空飞书配置？"
            description="清空后将不再向飞书推送通知。"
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
                    placeholder="将以当前默认类型发送"
                  />
                </label>
                <Button
                  title="发送到飞书"
                  type="default"
                  size="small"
                  icon={<SendOutlined />}
                  loading={sending}
                  disabled={!hasUrl}
                  onClick={() => void handleSend()}
                >
                  发送到飞书
                </Button>
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}
