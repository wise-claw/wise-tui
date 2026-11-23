import type { WorkflowGraphNode, WorkflowGraphNodeData } from "../types";
import {
  DEFAULT_WORKFLOW_NOTIFY_CONFIG,
  type WorkflowNotifyChannel,
  type WorkflowNotifyConfig,
} from "../types/workflowNodes";
import { applyWorkflowVariableSubstitution } from "../utils/workflowVariables";
import {
  feishuWebhookSend,
  loadFeishuConfig,
  loadTelegramConfig,
  loadWecomConfig,
  telegramBotSendMessage,
  wecomWebhookSend,
} from "./remoteChannels";
import {
  dingtalkEnterpriseBotOtoSendMarkdown,
  loadDingTalkEnterpriseBotConfig,
} from "./dingtalkEnterpriseBot";

export const WORKFLOW_NOTIFY_CHANNEL_LABELS: Record<WorkflowNotifyChannel, string> = {
  all: "全部已配置通道",
  dingtalk: "钉钉企业机器人",
  feishu: "飞书机器人",
  wecom: "企业微信机器人",
  telegram: "Telegram Bot",
};

export function normalizeWorkflowNotifyChannel(raw: unknown): WorkflowNotifyChannel {
  if (raw === "dingtalk" || raw === "feishu" || raw === "wecom" || raw === "telegram" || raw === "all") {
    return raw;
  }
  return DEFAULT_WORKFLOW_NOTIFY_CONFIG.channel;
}

export function notifyConfigFromNodeData(data: Partial<WorkflowGraphNodeData> | undefined): WorkflowNotifyConfig {
  return {
    channel: normalizeWorkflowNotifyChannel(data?.notifyChannel),
    title:
      typeof data?.notifyTitle === "string"
        ? data.notifyTitle
        : DEFAULT_WORKFLOW_NOTIFY_CONFIG.title,
    message:
      typeof data?.notifyMessage === "string"
        ? data.notifyMessage
        : DEFAULT_WORKFLOW_NOTIFY_CONFIG.message,
    continueOnError:
      typeof data?.notifyContinueOnError === "boolean"
        ? data.notifyContinueOnError
        : DEFAULT_WORKFLOW_NOTIFY_CONFIG.continueOnError,
  };
}

export function serializeNotifyConfigToNodeData(config: WorkflowNotifyConfig): Partial<WorkflowGraphNodeData> {
  return {
    notifyChannel: normalizeWorkflowNotifyChannel(config.channel),
    notifyTitle: config.title,
    notifyMessage: config.message,
    notifyContinueOnError: config.continueOnError,
  };
}

export function renderNotifyPayload(
  config: WorkflowNotifyConfig,
  variables: Record<string, string>,
): { channel: WorkflowNotifyChannel; title: string; message: string } {
  const title = applyWorkflowVariableSubstitution(config.title || DEFAULT_WORKFLOW_NOTIFY_CONFIG.title, variables).trim();
  const message = applyWorkflowVariableSubstitution(config.message || "", variables).trim();
  return {
    channel: normalizeWorkflowNotifyChannel(config.channel),
    title: title || DEFAULT_WORKFLOW_NOTIFY_CONFIG.title,
    message,
  };
}

export function summarizeNotifyConfig(config: WorkflowNotifyConfig): string {
  const chLabel = WORKFLOW_NOTIFY_CHANNEL_LABELS[normalizeWorkflowNotifyChannel(config.channel)];
  const preview = (config.title || config.message || "").replace(/\s+/g, " ").trim();
  if (!preview) return chLabel;
  return `${chLabel} · ${preview.length > 26 ? `${preview.slice(0, 26)}…` : preview}`;
}

export function formatNotifyPassthroughBlockFromNode(
  node: WorkflowGraphNode,
  variables: Record<string, string>,
): string {
  const cfg = notifyConfigFromNodeData(node.data);
  const rendered = renderNotifyPayload(cfg, variables);
  const chLabel = WORKFLOW_NOTIFY_CHANNEL_LABELS[rendered.channel];
  return [
    `【通道通知 · ${node.data.label || "通道通知"}】`,
    `- 目标通道：${chLabel}`,
    `- 标题：${rendered.title}`,
    `- 内容：\n${rendered.message || "(空)"}`,
  ].join("\n");
}

export interface WorkflowNotifyExecutionResult {
  ok: boolean;
  sentChannels: string[];
  failedChannels: Array<{ channel: string; error: string }>;
  summary: string;
}

export async function executeWorkflowChannelNotify(
  config: WorkflowNotifyConfig,
  variables: Record<string, string>,
): Promise<WorkflowNotifyExecutionResult> {
  const rendered = renderNotifyPayload(config, variables);
  const content = rendered.message || rendered.title;
  const targets: Array<"dingtalk" | "feishu" | "wecom" | "telegram"> =
    rendered.channel === "all" ? ["dingtalk", "feishu", "wecom", "telegram"] : [rendered.channel];

  const sentChannels: string[] = [];
  const failedChannels: Array<{ channel: string; error: string }> = [];

  for (const target of targets) {
    if (target === "dingtalk") {
      const cfg = await loadDingTalkEnterpriseBotConfig().catch(() => null);
      const userId = cfg?.defaultUserId?.trim() ?? "";
      if (!cfg?.appKey?.trim() || !cfg.appSecret?.trim() || !cfg.robotCode?.trim() || !userId) {
        if (rendered.channel === "dingtalk") {
          failedChannels.push({
            channel: "钉钉",
            error: "尚未在「远程入口 → 钉钉」完整配置企业机器人及默认接收人 UserId",
          });
        }
        continue;
      }
      try {
        await dingtalkEnterpriseBotOtoSendMarkdown({
          appKey: cfg.appKey,
          appSecret: cfg.appSecret,
          robotCode: cfg.robotCode,
          userIds: [userId],
          title: rendered.title,
          text: content,
        });
        sentChannels.push("钉钉");
      } catch (err) {
        failedChannels.push({ channel: "钉钉", error: err instanceof Error ? err.message : String(err) });
      }
    } else if (target === "feishu") {
      const cfg = await loadFeishuConfig().catch(() => null);
      if (!cfg?.webhookUrl?.trim()) {
        if (rendered.channel === "feishu") {
          failedChannels.push({ channel: "飞书", error: "尚未在「远程入口」配置飞书 Webhook" });
        }
        continue;
      }
      try {
        const res = await feishuWebhookSend({
          webhookUrl: cfg.webhookUrl,
          secret: cfg.secret,
          msgType: cfg.defaultMsgType ?? "post",
          title: rendered.title,
          content,
        });
        if (res.ok) sentChannels.push("飞书");
        else failedChannels.push({ channel: "飞书", error: res.message || "发送失败" });
      } catch (err) {
        failedChannels.push({ channel: "飞书", error: err instanceof Error ? err.message : String(err) });
      }
    } else if (target === "wecom") {
      const cfg = await loadWecomConfig().catch(() => null);
      if (!cfg?.webhookUrl?.trim()) {
        if (rendered.channel === "wecom") {
          failedChannels.push({ channel: "企业微信", error: "尚未在「远程入口」配置企业微信 Webhook" });
        }
        continue;
      }
      try {
        const text = rendered.title ? `**${rendered.title}**\n\n${content}` : content;
        const res = await wecomWebhookSend({
          webhookUrl: cfg.webhookUrl,
          msgType: cfg.defaultMsgType ?? "markdown",
          content: text,
        });
        if (res.ok) sentChannels.push("企业微信");
        else failedChannels.push({ channel: "企业微信", error: res.message || "发送失败" });
      } catch (err) {
        failedChannels.push({ channel: "企业微信", error: err instanceof Error ? err.message : String(err) });
      }
    } else if (target === "telegram") {
      const cfg = await loadTelegramConfig().catch(() => null);
      if (!cfg?.botToken?.trim() || !cfg?.defaultChatId?.trim()) {
        if (rendered.channel === "telegram") {
          failedChannels.push({ channel: "Telegram", error: "尚未在「远程入口」配置 Telegram Bot 与默认 Chat ID" });
        }
        continue;
      }
      try {
        const text = rendered.title ? `${rendered.title}\n\n${content}` : content;
        const res = await telegramBotSendMessage({
          botToken: cfg.botToken,
          chatId: cfg.defaultChatId,
          text,
          parseMode: cfg.defaultParseMode,
        });
        if (res.ok) sentChannels.push("Telegram");
        else failedChannels.push({ channel: "Telegram", error: res.message || "发送失败" });
      } catch (err) {
        failedChannels.push({ channel: "Telegram", error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  if (sentChannels.length === 0 && failedChannels.length === 0) {
    failedChannels.push({
      channel: WORKFLOW_NOTIFY_CHANNEL_LABELS[rendered.channel],
      error: "未检测到任何已配置的推送通道，请先在「远程入口」完成钉钉/飞书/企微/Telegram 配置",
    });
  }

  const ok = sentChannels.length > 0 && failedChannels.length === 0;
  const parts: string[] = [];
  if (sentChannels.length > 0) {
    parts.push(`已推送至：${sentChannels.join("、")}`);
  }
  if (failedChannels.length > 0) {
    parts.push(`未送达：${failedChannels.map((f) => `${f.channel}（${f.error}）`).join("；")}`);
  }
  return {
    ok: ok || (config.continueOnError && sentChannels.length > 0),
    sentChannels,
    failedChannels,
    summary: parts.join(" | "),
  };
}
