import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Button, Collapse, Input, Popconfirm, Select, Space, Tag, Typography, message } from "antd";
import {
  DeleteOutlined,
  ExperimentOutlined,
  SaveOutlined,
  SendOutlined,
  UndoOutlined,
} from "@ant-design/icons";
import {
  clearTelegramConfig,
  loadTelegramConfig,
  saveTelegramConfig,
  telegramBotSendMessage,
  telegramBotTest,
  type TelegramBotConfig,
  type ChannelSendResult,
} from "../../services/remoteChannels";

interface TelegramChannelBodyProps {
  onConfiguredChange?: (configured: boolean) => void;
}

function describeResult(result: ChannelSendResult): string {
  if (result.ok) return "发送成功";
  const parts: string[] = [];
  if (result.code) parts.push(`error_code=${result.code}`);
  if (result.message) parts.push(result.message);
  return parts.length > 0 ? parts.join(" · ") : "发送失败";
}

function extractTelegramBotIdentity(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const result = (raw as { result?: { username?: unknown; first_name?: unknown } }).result;
  if (!result || typeof result !== "object") return null;
  const username =
    typeof result.username === "string" && result.username.trim() ? `@${result.username.trim()}` : null;
  const firstName =
    typeof result.first_name === "string" && result.first_name.trim() ? result.first_name.trim() : null;
  if (username && firstName) return `${firstName} (${username})`;
  return username || firstName;
}

export function TelegramChannelBody({ onConfiguredChange }: TelegramChannelBodyProps) {
  const [botToken, setBotToken] = useState("");
  const [defaultChatId, setDefaultChatId] = useState("");
  const [parseMode, setParseMode] = useState<"Markdown" | "MarkdownV2" | "HTML">("Markdown");
  const [debugContent, setDebugContent] = useState("Wise 联通性测试");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [loaded, setLoaded] = useState<TelegramBotConfig | null>(null);

  const hasToken = botToken.trim().length > 0;
  const hasChatId = defaultChatId.trim().length > 0;
  const isConfigured = Boolean(loaded?.botToken?.trim());

  useEffect(() => {
    void (async () => {
      const cfg = await loadTelegramConfig();
      if (!cfg) {
        onConfiguredChange?.(false);
        return;
      }
      setLoaded(cfg);
      setBotToken(cfg.botToken ?? "");
      setDefaultChatId(cfg.defaultChatId ?? "");
      setParseMode(cfg.defaultParseMode ?? "Markdown");
      onConfiguredChange?.(Boolean(cfg.botToken?.trim()));
    })();
  }, [onConfiguredChange]);

  const dirty = useMemo(() => {
    if (!loaded) return hasToken;
    return (
      (loaded.botToken ?? "") !== botToken ||
      (loaded.defaultChatId ?? "") !== defaultChatId ||
      (loaded.defaultParseMode ?? "Markdown") !== parseMode
    );
  }, [botToken, defaultChatId, hasToken, loaded, parseMode]);

  const handleSave = useCallback(async () => {
    if (!hasToken) {
      void message.warning("请先填写 Bot Token");
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const next: TelegramBotConfig = {
        botToken: botToken.trim(),
        defaultChatId: defaultChatId.trim() || undefined,
        defaultParseMode: parseMode,
      };
      await saveTelegramConfig(next);
      setLoaded(next);
      onConfiguredChange?.(true);
      setFeedback({ type: "success", text: "Telegram Bot 配置已保存" });
      void message.success("Telegram 配置已保存");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存失败";
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setSaving(false);
    }
  }, [botToken, defaultChatId, hasToken, onConfiguredChange, parseMode]);

  const handleReset = useCallback(() => {
    setBotToken(loaded?.botToken ?? "");
    setDefaultChatId(loaded?.defaultChatId ?? "");
    setParseMode(loaded?.defaultParseMode ?? "Markdown");
    setFeedback(null);
  }, [loaded]);

  const handleClear = useCallback(async () => {
    setSaving(true);
    setFeedback(null);
    try {
      await clearTelegramConfig();
      setLoaded(null);
      setBotToken("");
      setDefaultChatId("");
      setParseMode("Markdown");
      onConfiguredChange?.(false);
      void message.success("已清空 Telegram 配置");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "清空失败";
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setSaving(false);
    }
  }, [onConfiguredChange]);

  const handleTest = useCallback(async () => {
    if (!hasToken) {
      void message.warning("请先填写 Bot Token");
      return;
    }
    setTesting(true);
    setFeedback(null);
    try {
      const result = await telegramBotTest(botToken.trim());
      if (result.ok) {
        const identity = extractTelegramBotIdentity(result.raw);
        const text = identity ? `校验通过：已识别机器人 ${identity}` : "Bot Token 校验通过（getMe 成功）";
        setFeedback({ type: "success", text });
        void message.success(text);
      } else {
        const text = describeResult(result);
        setFeedback({ type: "error", text });
        void message.error(text);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setTesting(false);
    }
  }, [botToken, hasToken]);

  const handleSend = useCallback(async () => {
    if (!hasToken) {
      void message.warning("请先填写 Bot Token");
      return;
    }
    if (!hasChatId) {
      void message.warning("请先填写默认 chat_id");
      return;
    }
    if (!debugContent.trim()) {
      void message.warning("请填写发送内容");
      return;
    }
    setSending(true);
    setFeedback(null);
    try {
      const result = await telegramBotSendMessage({
        botToken: botToken.trim(),
        chatId: defaultChatId.trim(),
        text: debugContent,
        parseMode,
      });
      const text = result.ok ? `测试消息已发送至 ${defaultChatId.trim()}` : describeResult(result);
      setFeedback({ type: result.ok ? "success" : "error", text });
      if (result.ok) void message.success("已发送到 Telegram");
      else void message.error(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ type: "error", text: msg });
      void message.error(msg);
    } finally {
      setSending(false);
    }
  }, [botToken, debugContent, defaultChatId, hasChatId, hasToken, parseMode]);

  return (
    <div className="app-channels-body app-channels-body--telegram">
      <div className="app-channels-panel__ops">
        <div className="app-channels-panel__ops-head">
          <Typography.Text strong>Telegram Bot</Typography.Text>
          <Tag color={isConfigured ? "success" : "default"}>{isConfigured ? "已配置" : "未配置"}</Tag>
          <Tag color="blue" bordered={false}>
            单向推送
          </Tag>
        </div>
        <Typography.Text className="app-channels-panel__hint">
          通过 @BotFather 获取 Bot Token，@userinfobot 获取个人 chat_id；本机直连 Telegram Bot API。
        </Typography.Text>
      </div>

      <div className="app-channels-body__form">
        <label className="app-channels-body__field">
          <span>Bot Token</span>
          <Input.Password
            allowClear
            size="small"
            autoComplete="off"
            placeholder="从 @BotFather 获取的 Bot Token"
            value={botToken}
            onChange={(e) => setBotToken(e.target.value)}
          />
        </label>
        <div className="app-channels-body__row">
          <label className="app-channels-body__field">
            <span>默认 chat_id</span>
            <Input
              allowClear
              size="small"
              placeholder="@channel 或 数字 ID"
              value={defaultChatId}
              onChange={(e) => setDefaultChatId(e.target.value)}
            />
          </label>
          <label className="app-channels-body__field">
            <span>默认 parse_mode</span>
            <Select
              size="small"
              value={parseMode}
              onChange={(value) => setParseMode(value)}
              options={[
                { value: "Markdown", label: "Markdown" },
                { value: "MarkdownV2", label: "MarkdownV2" },
                { value: "HTML", label: "HTML" },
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
          title="getMe 校验"
          size="small"
          icon={<ExperimentOutlined />}
          loading={testing}
          disabled={!hasToken}
          onClick={() => void handleTest()}
        >
          getMe 校验
        </Button>
        {dirty && loaded ? (
          <Button size="small" icon={<UndoOutlined />} onClick={handleReset}>
            还原修改
          </Button>
        ) : null}
        {isConfigured ? (
          <Popconfirm
            title="清空 Telegram 配置？"
            description="清空后将不再向 Telegram 推送通知。"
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
                  title="发送 sendMessage"
                  size="small"
                  icon={<SendOutlined />}
                  loading={sending}
                  disabled={!hasToken || !hasChatId}
                  onClick={() => void handleSend()}
                >
                  发送 sendMessage
                </Button>
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}
