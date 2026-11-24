import type { WorkflowTemplateItem } from "../../types";
import type { CollabAgentSummary } from "../../types/collaboration";
import type { AgentAutomation } from "../../services/collaboration/agentAutomations";
import type { UnifiedScheduledTask } from "../../services/unifiedScheduledTasks";
import type { WiseChannelStatusSnapshot, WiseCapabilityOverviewSnapshot } from "../../services/wiseCapabilityGraph";
import type { WiseUiWorkbenchTarget } from "../../constants/wiseUiNavigationEvents";
import type { AuthorPane } from "../../types/viewMode";

export type CapabilityHubCategory =
  | "workbench"
  | "bot-agent"
  | "workflow"
  | "automation"
  | "channel"
  | "hub-tool"
  | "action";

export type CapabilityHubAction =
  | {
      kind: "workbench";
      workbench: WiseUiWorkbenchTarget;
      tab?: string;
      workflowId?: string;
      agentId?: string;
      action?: string;
      query?: Record<string, string>;
    }
  | {
      kind: "author";
      pane: AuthorPane;
      query?: Record<string, string>;
    }
  | {
      kind: "broadcast";
    }
  | {
      kind: "code-review";
    };

export interface CapabilityHubItem {
  id: string;
  category: CapabilityHubCategory;
  categoryLabel: string;
  title: string;
  subtitle: string;
  badge?: string;
  badgeTone?: "default" | "success" | "processing" | "warning" | "blue" | "purple" | "cyan";
  keywords: string[];
  primaryAction: CapabilityHubAction;
  secondaryLabel?: string;
  secondaryAction?: CapabilityHubAction;
}

export interface BuildCapabilityHubCatalogInput {
  agents?: readonly CollabAgentSummary[];
  workflows?: readonly WorkflowTemplateItem[];
  workflowStatusById?: Record<string, string | undefined>;
  scheduledTasks?: readonly UnifiedScheduledTask[];
  agentAutomations?: readonly AgentAutomation[];
  channels?: WiseChannelStatusSnapshot | null;
  overview?: WiseCapabilityOverviewSnapshot | null;
  hasActiveRepository?: boolean;
}

export const CAPABILITY_HUB_CATEGORY_LABELS: Record<CapabilityHubCategory, string> = {
  workbench: "工作台",
  "bot-agent": "Bot 与智能体",
  workflow: "工作流",
  automation: "定时与自动化",
  channel: "远程通道",
  "hub-tool": "能力中心与质量闭环",
  action: "快捷动作",
};

export function buildWiseCapabilityHubCatalog(
  input: BuildCapabilityHubCatalogInput,
): CapabilityHubItem[] {
  const items: CapabilityHubItem[] = [];
  const channels = input.channels ?? null;
  const overview = input.overview ?? null;

  // 1. 顶层工作台
  items.push(
    {
      id: "wb:chat",
      category: "workbench",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.workbench,
      title: "工作台对话",
      subtitle: "主会话区、多窗格协作、文件编辑、终端与 Git 工具栏",
      keywords: ["chat", "session", "conversation", "对话", "会话", "工作区", "终端"],
      primaryAction: { kind: "workbench", workbench: "chat" },
    },
    {
      id: "wb:bot",
      category: "workbench",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.workbench,
      title: "Bot 搭档",
      subtitle: "持久自主 AI 搭档、后台多引擎并行任务、审批门禁与技能沉淀",
      keywords: ["bot", "partner", "studio", "搭档", "后台任务", "审批"],
      primaryAction: { kind: "workbench", workbench: "bot" },
    },
    {
      id: "wb:agents",
      category: "workbench",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.workbench,
      title: "智能体工作台",
      subtitle: "统一管理全局智能体、仓库智能体、协作群组、共享资源与终端角色",
      badge: overview ? `${overview.enabledAgentCount}/${overview.agentCount}` : undefined,
      badgeTone: "blue",
      keywords: ["agent", "agents", "group", "team", "employee", "智能体", "群组", "终端角色"],
      primaryAction: { kind: "workbench", workbench: "agents", tab: "agents" },
      secondaryLabel: "新建智能体",
      secondaryAction: { kind: "workbench", workbench: "agents", tab: "agents", action: "create" },
    },
    {
      id: "wb:workflows",
      category: "workbench",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.workbench,
      title: "工作流工作台",
      subtitle: "可视化编排多阶段智能体工作流、运行监控、事件钩子、Worktree 验收与感知修复",
      badge:
        overview && overview.runningWorkflowTaskCount > 0
          ? `${overview.runningWorkflowTaskCount} 运行中`
          : overview
            ? `${overview.workflowCount} 个`
            : undefined,
      badgeTone: overview && overview.runningWorkflowTaskCount > 0 ? "processing" : "default",
      keywords: ["workflow", "graph", "canvas", "pipeline", "工作流", "画布", "编排", "运行监控"],
      primaryAction: { kind: "workbench", workbench: "workflows", tab: "workflows" },
      secondaryLabel: "运行监控",
      secondaryAction: { kind: "workbench", workbench: "workflows", tab: "runs" },
    },
    {
      id: "wb:scheduled-tasks",
      category: "workbench",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.workbench,
      title: "定时任务与自动化",
      subtitle: "仓库 Cron 定时任务、智能体事件/Webhook 规则与调度总控",
      badge: overview ? `${overview.scheduledTaskCount + overview.agentAutomationCount} 条` : undefined,
      badgeTone: "purple",
      keywords: ["cron", "schedule", "automation", "webhook", "定时", "自动化", "调度"],
      primaryAction: { kind: "workbench", workbench: "scheduled-tasks", tab: "directory" },
      secondaryLabel: "智能体规则",
      secondaryAction: { kind: "workbench", workbench: "scheduled-tasks", tab: "agent" },
    },
    {
      id: "wb:channels",
      category: "workbench",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.workbench,
      title: "远程入口",
      subtitle: "钉钉、飞书、企业微信、Telegram、通用 WebSocket 与本地 Webhook 桥接",
      badge:
        overview && overview.configuredChannelCount > 0
          ? `${overview.configuredChannelCount} 已就绪`
          : undefined,
      badgeTone: overview && overview.configuredChannelCount > 0 ? "success" : "default",
      keywords: ["channel", "remote", "gateway", "im", "远程入口", "通道", "推送", "回执"],
      primaryAction: { kind: "workbench", workbench: "channels" },
      secondaryLabel: "通道广播",
      secondaryAction: { kind: "broadcast" },
    },
    {
      id: "wb:writing",
      category: "workbench",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.workbench,
      title: "写作工坊",
      subtitle: "多引擎 AI 分步写作、质量检查、沉淀为仓库产物与一键通道发布",
      keywords: ["writing", "article", "markdown", "写作", "文章", "文档", "发布"],
      primaryAction: { kind: "workbench", workbench: "writing" },
      secondaryLabel: "新建文章",
      secondaryAction: { kind: "workbench", workbench: "writing", action: "new-article" },
    },
  );

  // 2. 能力中心与质量闭环
  items.push(
    {
      id: "hub:skills",
      category: "hub-tool",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS["hub-tool"],
      title: "技能中心（Skills Hub）",
      subtitle: "浏览、安装并向智能体和工作流挂载可复用技能规范",
      badge: overview && overview.skillCount > 0 ? `${overview.skillCount} 技能` : undefined,
      badgeTone: "purple",
      keywords: ["skill", "skills", "技能", "规范", "skills.sh"],
      primaryAction: { kind: "author", pane: "skills" },
    },
    {
      id: "hub:mcp",
      category: "hub-tool",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS["hub-tool"],
      title: "MCP 工具中心",
      subtitle: "管理本地与远程 MCP Server（含联网搜索、桌面控制 CUA、浏览器自动化）",
      badge: overview && overview.mcpCount > 0 ? `${overview.mcpCount} 已启用` : undefined,
      badgeTone: "cyan",
      keywords: ["mcp", "tool", "searxng", "cua", "browser", "工具", "搜索", "桌面控制"],
      primaryAction: { kind: "author", pane: "mcp" },
    },
    {
      id: "hub:engine-registry",
      category: "hub-tool",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS["hub-tool"],
      title: "执行环境注册表",
      subtitle: "检测与配置 Claude、Codex、Gemini、Cursor、DeepSeek、CodeBuddy、OpenCode、Qoder、Antigravity",
      keywords: ["engine", "cli", "claude", "codex", "gemini", "cursor", "deepseek", "codebuddy", "workbuddy", "antigravity", "执行环境"],
      primaryAction: { kind: "author", pane: "engine-registry" },
    },
    {
      id: "hub:worktree-inbox",
      category: "hub-tool",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS["hub-tool"],
      title: "并行与验收（Worktree Inbox）",
      subtitle: "多路隔离 Git Worktree 并行派发、硬验证门禁、自愈合入与 PR 跟踪",
      badge:
        overview && overview.worktreeReadyForReviewCount > 0
          ? `${overview.worktreeReadyForReviewCount} 待验收`
          : undefined,
      badgeTone: overview && overview.worktreeReadyForReviewCount > 0 ? "warning" : "default",
      keywords: ["worktree", "inbox", "parallel", "pr", "merge", "并行", "验收", "隔离"],
      primaryAction: { kind: "workbench", workbench: "workflows", tab: "worktree-inbox" },
    },
    {
      id: "hub:incident-pipeline",
      category: "hub-tool",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS["hub-tool"],
      title: "感知修复闭环（Incident Pipeline）",
      subtitle: "串联 Chrome 页面监控异常感知 → Worktree 自动修复 → UI 回归验证 → 评测沉淀",
      badge:
        overview && overview.incidentActiveCount > 0
          ? `${overview.incidentActiveCount} 活跃`
          : undefined,
      badgeTone: overview && overview.incidentActiveCount > 0 ? "warning" : "default",
      keywords: ["incident", "chrome", "monitor", "bug", "fix", "感知", "修复", "监控", "回归"],
      primaryAction: { kind: "workbench", workbench: "workflows", tab: "incident-pipeline" },
    },
    {
      id: "hub:hooks",
      category: "hub-tool",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS["hub-tool"],
      title: "事件钩子（Hooks）",
      subtitle: "管理工具链生命周期事件触发与自动化脚本",
      keywords: ["hook", "hooks", "event", "trigger", "钩子", "事件"],
      primaryAction: { kind: "workbench", workbench: "workflows", tab: "hooks" },
    },
    {
      id: "hub:artifacts",
      category: "hub-tool",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS["hub-tool"],
      title: "产物检查台",
      subtitle: "按仓库浏览与画布预览 Markdown、Diff、HTML、SVG、图片、PDF 与 Office 文档",
      keywords: ["artifact", "artifacts", "preview", "canvas", "产物", "画布", "文档", "检查台"],
      primaryAction: { kind: "author", pane: "artifacts" },
    },
    {
      id: "hub:assistants",
      category: "hub-tool",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS["hub-tool"],
      title: "快捷操作与助手模板",
      subtitle: "管理内置与自定义助手角色、模型偏好与系统提示词",
      keywords: ["assistant", "template", "prompt", "快捷操作", "助手", "模板"],
      primaryAction: { kind: "author", pane: "assistants" },
    },
    {
      id: "hub:plugins",
      category: "hub-tool",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS["hub-tool"],
      title: "插件与扩展市场",
      subtitle: "浏览安装 Claude 插件市场、Wise 扩展市场与已安装扩展",
      keywords: ["plugin", "extension", "market", "插件", "扩展"],
      primaryAction: { kind: "author", pane: "claude-plugins" },
      secondaryLabel: "我的扩展",
      secondaryAction: { kind: "author", pane: "my-extensions" },
    },
  );

  // 3. 远程通道直达
  items.push(
    {
      id: "ch:dingtalk",
      category: "channel",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.channel,
      title: "钉钉通道（Stream 网关与企业机器人）",
      subtitle: "接收钉钉群 @消息并支持 Markdown 推送通知",
      badge: channels?.dingtalkRunning
        ? "网关已连接"
        : channels?.dingtalkConfigured
          ? "推送已配置"
          : "未配置",
      badgeTone: channels?.dingtalkRunning || channels?.dingtalkConfigured ? "success" : "default",
      keywords: ["dingtalk", "钉钉", "stream", "机器人"],
      primaryAction: { kind: "workbench", workbench: "channels", tab: "dingtalk" },
    },
    {
      id: "ch:feishu",
      category: "channel",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.channel,
      title: "飞书机器人 Webhook",
      subtitle: "配置飞书自建机器人 Webhook 与签名校验，供工作流与告警推送",
      badge: channels?.feishuConfigured ? "已配置" : "未配置",
      badgeTone: channels?.feishuConfigured ? "success" : "default",
      keywords: ["feishu", "lark", "飞书", "webhook"],
      primaryAction: { kind: "workbench", workbench: "channels", tab: "feishu" },
    },
    {
      id: "ch:wecom",
      category: "channel",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.channel,
      title: "企业微信群机器人",
      subtitle: "配置企业微信群机器人 Markdown/文本推送",
      badge: channels?.wecomConfigured ? "已配置" : "未配置",
      badgeTone: channels?.wecomConfigured ? "success" : "default",
      keywords: ["wecom", "wechat", "企业微信", "企微", "webhook"],
      primaryAction: { kind: "workbench", workbench: "channels", tab: "wecom" },
    },
    {
      id: "ch:telegram",
      category: "channel",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.channel,
      title: "Telegram Bot",
      subtitle: "配置 Telegram Bot Token 与默认 Chat ID，支持远程推送",
      badge: channels?.telegramConfigured ? "已配置" : "未配置",
      badgeTone: channels?.telegramConfigured ? "success" : "default",
      keywords: ["telegram", "tg", "bot"],
      primaryAction: { kind: "workbench", workbench: "channels", tab: "telegram" },
    },
    {
      id: "ch:websocket",
      category: "channel",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.channel,
      title: "通用 WebSocket 网关",
      subtitle: "通过标准 WebSocket 接入外部聊天平台与自定义桥接服务",
      badge: channels?.genericWsRunning ? "已连接" : "未运行",
      badgeTone: channels?.genericWsRunning ? "success" : "default",
      keywords: ["websocket", "ws", "网关", "桥接"],
      primaryAction: { kind: "workbench", workbench: "channels", tab: "websocket" },
    },
    {
      id: "ch:collab",
      category: "channel",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.channel,
      title: "协作收件箱",
      subtitle: "查看多仓库智能体协作通知与投递记录",
      keywords: ["collab", "inbox", "协作", "收件箱"],
      primaryAction: { kind: "workbench", workbench: "channels", tab: "collab" },
    },
  );

  // 4. 快捷跨能力动作
  items.push(
    {
      id: "act:broadcast",
      category: "action",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.action,
      title: "全通道即时推送 / 测试广播",
      subtitle: "通过 Wise 已配置的钉钉 / 飞书 / 企微 / Telegram 发送一条即时通知",
      keywords: ["notify", "broadcast", "send", "push", "推送", "广播", "通知", "测试"],
      primaryAction: { kind: "broadcast" },
    },
    {
      id: "act:code-review",
      category: "action",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.action,
      title: input.hasActiveRepository ? "发起当前仓库代码审查" : "代码审查策略设置",
      subtitle: input.hasActiveRepository
        ? "对当前仓库未提交改动运行代码审查（Open Code Review / Agent 审查）"
        : "配置推送前审查门闸、默认审查范围与 CLI 绑定",
      keywords: ["review", "code review", "ocr", "git", "diff", "代码审查", "审查"],
      primaryAction: input.hasActiveRepository
        ? { kind: "code-review" }
        : { kind: "author", pane: "code-review" },
    },
  );

  // 5. 动态实体：Bot / 智能体
  for (const agent of input.agents ?? []) {
    if (agent.status === "archived") continue;
    const isGlobal = agent.scope === "global";
    items.push({
      id: `agent:${agent.id}`,
      category: "bot-agent",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS["bot-agent"],
      title: agent.name,
      subtitle:
        agent.description?.trim() ||
        `${isGlobal ? "全局 Bot 搭档" : "仓库智能体"} · 引擎：${agent.engineId || "claude"}`,
      badge: agent.status === "enabled" ? (isGlobal ? "Bot 已启用" : "已启用") : "已停用",
      badgeTone: agent.status === "enabled" ? "success" : "default",
      keywords: [
        agent.name,
        agent.id,
        agent.engineId ?? "",
        isGlobal ? "bot global 搭档 全局" : "repo repository 仓库 智能体",
        agent.description ?? "",
      ],
      primaryAction: isGlobal
        ? { kind: "workbench", workbench: "bot", agentId: agent.id }
        : { kind: "workbench", workbench: "agents", tab: "agents", agentId: agent.id },
      secondaryLabel: isGlobal ? "编辑配置" : "查看自动化",
      secondaryAction: isGlobal
        ? { kind: "workbench", workbench: "agents", tab: "agents", agentId: agent.id }
        : { kind: "workbench", workbench: "scheduled-tasks", tab: "agent", agentId: agent.id },
    });
  }

  // 6. 动态实体：工作流模板
  for (const wf of input.workflows ?? []) {
    const status = (input.workflowStatusById?.[wf.id] ?? "").toLowerCase();
    const isPublished = status === "published";
    items.push({
      id: `workflow:${wf.id}`,
      category: "workflow",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.workflow,
      title: wf.name,
      subtitle:
        wf.stages?.length > 0
          ? `${wf.stages.length} 个阶段 · 多阶段可视化智能体工作流模板`
          : "多阶段可视化智能体工作流模板",
      badge: isPublished ? "已发布" : "草稿",
      badgeTone: isPublished ? "success" : "default",
      keywords: [wf.name, wf.id, ...(wf.stages ?? []).map((s) => s.name), "workflow 工作流 流程"],
      primaryAction: { kind: "workbench", workbench: "workflows", tab: "workflows", workflowId: wf.id },
      secondaryLabel: "立即运行",
      secondaryAction: {
        kind: "workbench",
        workbench: "workflows",
        tab: "workflows",
        workflowId: wf.id,
        action: "run",
      },
    });
  }

  // 7. 动态实体：目录定时任务与智能体自动化规则
  for (const entry of input.scheduledTasks ?? []) {
    items.push({
      id: `sched:${entry.key}`,
      category: "automation",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.automation,
      title: entry.task.title || "未命名定时任务",
      subtitle: `${entry.repositoryName} · Cron: ${entry.task.cronExpression}`,
      badge: entry.task.enabled ? "已启用" : "已暂停",
      badgeTone: entry.task.enabled ? "processing" : "default",
      keywords: [
        entry.task.title,
        entry.repositoryName,
        entry.task.cronExpression,
        "cron schedule 定时任务",
      ],
      primaryAction: { kind: "workbench", workbench: "scheduled-tasks", tab: "directory" },
    });
  }

  for (const rule of input.agentAutomations ?? []) {
    items.push({
      id: `auto:${rule.id}`,
      category: "automation",
      categoryLabel: CAPABILITY_HUB_CATEGORY_LABELS.automation,
      title: rule.name || "未命名智能体自动化",
      subtitle: `触发类型：${rule.triggerKind} · ${rule.prompt.slice(0, 48)}`,
      badge: rule.enabled ? "运行中" : "已暂停",
      badgeTone: rule.enabled ? "purple" : "default",
      keywords: [rule.name, rule.triggerKind, rule.eventName ?? "", rule.prompt, "automation webhook 规则"],
      primaryAction: {
        kind: "workbench",
        workbench: "scheduled-tasks",
        tab: "agent",
        agentId: rule.agentId,
      },
    });
  }

  return items;
}

export function filterWiseCapabilityHubItems(
  items: readonly CapabilityHubItem[],
  rawQuery: string,
): CapabilityHubItem[] {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) return [...items];
  const tokens = trimmed.split(/\s+/).filter(Boolean);

  const scored: Array<{ item: CapabilityHubItem; score: number }> = [];
  for (const item of items) {
    const titleLower = item.title.toLowerCase();
    const subtitleLower = item.subtitle.toLowerCase();
    const catLower = item.categoryLabel.toLowerCase();
    const kwLower = item.keywords.join(" ").toLowerCase();
    const haystack = `${titleLower} ${subtitleLower} ${catLower} ${kwLower}`;

    if (!tokens.every((token) => haystack.includes(token))) continue;

    let score = 0;
    if (titleLower === trimmed) score += 100;
    else if (titleLower.startsWith(trimmed)) score += 60;
    else if (titleLower.includes(trimmed)) score += 40;
    for (const token of tokens) {
      if (titleLower.includes(token)) score += 20;
      else if (kwLower.includes(token)) score += 10;
      else if (subtitleLower.includes(token)) score += 5;
    }
    scored.push({ item, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.item);
}
