import type { AssistantEntry, AssistantEntryKind } from "../../types/assistant";
import type { DetectedAgent } from "../../types/detectedAgent";
import { resolveAssistantEntryKind } from "../../utils/assistantTemplateEntry";
import { normalizeScheduledTaskScriptFilePath } from "../../utils/scheduledTaskScript";

export interface QuickActionPreset {
  key: string;
  label: string;
  badge: string;
  name: string;
  description: string;
  entryKind: AssistantEntryKind;
  avatarColor: string;
  systemPrompt?: string;
  entryScript?: string;
  entryUrl?: string;
  /** 是否包含在「一键导入常用套件」中 */
  starter?: boolean;
  /** 添加前需要用户补充必填项（如具体网址），点击时打开预填编辑器而非静默保存 */
  needsCustomization?: boolean;
}

export const QUICK_ACTION_PRESETS: QuickActionPreset[] = [
  {
    key: "code-review",
    label: "代码变更审查",
    badge: "立即执行",
    name: "代码变更审查",
    description: "审查当前 git diff 中的潜在缺陷、边界问题与改进建议",
    entryKind: "dispatch_direct",
    avatarColor: "#1677ff",
    starter: true,
    systemPrompt:
      "请查看当前仓库的 `git status` 与 `git diff`，按严重程度（高/中/低）审查本次改动：\n1. 逻辑错误、空值/边界条件与并发隐患\n2. 安全性与性能问题\n3. 可维护性与缺失的单元测试\n\n仅给出审查意见与具体修改建议，先不要直接修改代码。",
  },
  {
    key: "fix-tests",
    label: "自动修复失败测试",
    badge: "立即执行",
    name: "自动修复失败测试",
    description: "运行项目测试，定位根因并修复直至全部通过",
    entryKind: "dispatch_direct",
    avatarColor: "#52c41a",
    starter: true,
    systemPrompt:
      "请先运行当前仓库的测试套件，定位所有失败用例的根因，最小化修改代码完成修复，并重新运行测试确认全部通过后汇总改动说明。",
  },
  {
    key: "pr-summary",
    label: "生成 PR 描述",
    badge: "立即执行",
    name: "生成 PR 描述",
    description: "基于当前分支改动生成结构化 PR 标题、摘要与验证清单",
    entryKind: "dispatch_direct",
    avatarColor: "#722ed1",
    starter: true,
    systemPrompt:
      "请基于当前分支相对主分支的提交与 diff，用中文生成一份清晰的 PR 说明，包含：\n- 变更背景与目标\n- 核心改动点（按模块分点）\n- 风险点与回归验证清单",
  },
  {
    key: "explain-changes",
    label: "梳理当前改动逻辑",
    badge: "立即执行",
    name: "梳理当前改动逻辑",
    description: "快速总结当前分支改动了哪些模块、调用链路与影响范围",
    entryKind: "dispatch_direct",
    avatarColor: "#2f54eb",
    systemPrompt:
      "请查看当前仓库未提交改动或最近一次提交，用清晰的结构化中文说明：\n1. 改动目标与核心链路\n2. 涉及的关键文件与函数职责\n3. 可能影响到的上下游模块",
  },
  {
    key: "background-dispatch",
    label: "后台健康巡检",
    badge: "后台派发",
    name: "后台依赖与健康巡检",
    description: "在独立后台会话巡检仓库类型、构建与潜在技术债",
    entryKind: "run_workflow",
    avatarColor: "#13c2c2",
    starter: true,
    systemPrompt:
      "请在后台检查当前仓库的类型检查、构建状态与待清理的 TODO/FIXME，输出一份简洁的健康巡检报告。",
  },
  {
    key: "run-tests-script",
    label: "运行测试脚本",
    badge: "执行脚本",
    name: "一键运行本地测试",
    description: "在仓库根目录后台执行测试命令并在运行面板查看日志",
    entryKind: "run_script",
    avatarColor: "#fa8c16",
    starter: true,
    entryScript: "bun test",
  },
  {
    key: "git-overview-script",
    label: "查看 Git 状态与日志",
    badge: "执行脚本",
    name: "查看 Git 状态与近期提交",
    description: "快速输出当前分支状态、工作区改动与最近 10 条提交记录",
    entryKind: "run_script",
    avatarColor: "#faad14",
    entryScript: "git status -sb\necho '---'\ngit log -n 10 --oneline",
  },
  {
    key: "open-docs",
    label: "打开常用网页",
    badge: "打开链接",
    name: "打开项目文档",
    description: "在默认浏览器中快速打开文档、看板或监控页",
    entryKind: "open_link",
    avatarColor: "#eb2f96",
    needsCustomization: true,
    entryUrl: "https://",
  },
];

export const ENTRY_KIND_CARD_META: {
  value: AssistantEntryKind;
  label: string;
  shortDesc: string;
}[] = [
  {
    value: "dispatch_direct",
    label: "立即执行",
    shortDesc: "在当前会话中直接让 Agent 按指令执行",
  },
  {
    value: "run_workflow",
    label: "后台派发 / 工作流",
    shortDesc: "不占用当前窗口，用独立 Worker 或团队工作流跑任务",
  },
  {
    value: "run_script",
    label: "执行脚本",
    shortDesc: "在仓库根目录通过 zsh 后台运行命令或脚本文件",
  },
  {
    value: "open_link",
    label: "打开链接",
    shortDesc: "在系统默认浏览器中快速打开常用网址",
  },
];

export const PROMPT_SNIPPETS: { label: string; text: string }[] = [
  {
    label: "+ 检查 git diff",
    text: "请先查看当前仓库的 `git status` 和 `git diff` 了解上下文。",
  },
  {
    label: "+ 改完跑测试",
    text: "修改完成后请运行相关类型检查与单元测试，确保全部通过。",
  },
  {
    label: "+ 仅给方案不改代码",
    text: "仅分析并给出修改方案，先不要直接改动任何文件。",
  },
  {
    label: "+ 分点简洁输出",
    text: "请使用中文分点输出结果，突出关键结论与涉及的文件路径。",
  },
];

export const SCRIPT_SNIPPETS: { label: string; command: string }[] = [
  { label: "bun test", command: "bun test" },
  { label: "npm run build", command: "npm run build" },
  { label: "cargo test", command: "cargo test" },
  { label: "git status", command: "git status -sb" },
];

export const AVATAR_COLOR_PRESETS: { label: string; value: string | null }[] = [
  { label: "默认", value: null },
  { label: "科技蓝", value: "#1677ff" },
  { label: "极客紫", value: "#722ed1" },
  { label: "青碧", value: "#13c2c2" },
  { label: "生机绿", value: "#52c41a" },
  { label: "活力橙", value: "#fa8c16" },
  { label: "洋红", value: "#eb2f96" },
];

export const MODEL_CANDIDATES: { value: string; label: string }[] = [
  { value: "claude-sonnet-4-6", label: "claude-sonnet-4-6（均衡推荐）" },
  { value: "claude-opus-4-6", label: "claude-opus-4-6（复杂推理）" },
  { value: "claude-haiku-4-5", label: "claude-haiku-4-5（极速轻量）" },
  { value: "gpt-5.4", label: "gpt-5.4（Codex / OpenAI）" },
  { value: "o3", label: "o3（深度推理）" },
  { value: "gemini-2.5-pro", label: "gemini-2.5-pro（Gemini）" },
  { value: "deepseek-chat", label: "deepseek-chat（DeepSeek）" },
];

const PREFERRED_ENGINE_ORDER = [
  "claude",
  "codex-rpc",
  "gemini",
  "cursor",
  "deepseek",
  "codebuddy",
  "opencode",
  "qoder",
  "antigravity",
] as const;

/**
 * 优先挑选本机已探测就绪的内置运行环境作为新建/导入快捷操作的默认引擎。
 * Claude 可用时优先 Claude；否则按优先级回退到第一个可用内置环境；都不可用时兜底 "claude"。
 */
export function pickPreferredDefaultEngineId(agents: readonly DetectedAgent[]): string {
  const availableKeys = new Set<string>();
  for (const agent of agents) {
    if (!agent.available || agent.kind === "custom") continue;
    for (const key of [agent.backend, agent.id, agent.command]) {
      const normalized = key?.trim().toLowerCase();
      if (normalized) availableKeys.add(normalized);
    }
    if (agent.kind === "codex") {
      availableKeys.add("codex-rpc");
    }
  }
  for (const candidate of PREFERRED_ENGINE_ORDER) {
    if (availableKeys.has(candidate)) {
      return candidate;
    }
  }
  return "claude";
}

/**
 * 为复制或模板导入生成不与现有列表冲突的唯一名称。
 */
export function buildUniqueQuickActionName(
  baseName: string,
  existingNames: Iterable<string>,
  opts?: { suffix?: string },
): string {
  const existing = new Set<string>();
  for (const name of existingNames) {
    const trimmed = name.trim();
    if (trimmed) existing.add(trimmed);
  }
  const cleanBase = baseName.trim() || "未命名快捷操作";
  const suffix = opts?.suffix?.trim();
  const firstCandidate = suffix ? `${cleanBase} (${suffix})` : cleanBase;
  if (!existing.has(firstCandidate)) {
    return firstCandidate;
  }
  let idx = 2;
  while (idx < 1000) {
    const next = suffix ? `${cleanBase} (${suffix} ${idx})` : `${cleanBase} ${idx}`;
    if (!existing.has(next)) {
      return next;
    }
    idx += 1;
  }
  return `${firstCandidate} ${Date.now()}`;
}

/**
 * 如果用户输入了无协议头的常见域名（如 `github.com/org/repo`），自动补齐 `https://`。
 * 保留空白、已有协议或明显非法文本原样返回交由表单校验处理。
 */
export function normalizeExternalUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)) return trimmed;
  if (/\s/.test(trimmed)) return trimmed;
  if (/^localhost(:\d+)?(\/.*)?$/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(:\d+)?(\/.*)?$/.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

export type QuickActionEntryKindFilter = "all" | AssistantEntryKind;

export function filterQuickActions(
  list: readonly AssistantEntry[],
  criteria: {
    keyword?: string;
    entryKind?: QuickActionEntryKindFilter;
  },
): AssistantEntry[] {
  const normalizedKeyword = (criteria.keyword ?? "").trim().toLowerCase();
  const entryKind = criteria.entryKind ?? "all";
  return list.filter((item) => {
    if (entryKind !== "all" && resolveAssistantEntryKind(item) !== entryKind) {
      return false;
    }
    if (!normalizedKeyword) return true;
    const haystack = [
      item.name,
      item.description,
      item.engineId,
      item.model ?? "",
      item.systemPrompt ?? "",
      item.entryScript ?? "",
      item.entryScriptFilePath ?? "",
      item.entryUrl ?? "",
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(normalizedKeyword);
  });
}

function formatCompactUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "未配置链接";
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
    const text = `${parsed.host}${path}`;
    return text.length > 36 ? `${text.slice(0, 35)}…` : text;
  } catch {
    return trimmed.length > 36 ? `${trimmed.slice(0, 35)}…` : trimmed;
  }
}

function firstNonEmptyLine(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  return lines[0] ?? raw.trim().replace(/\s+/g, " ");
}

/**
 * 卡片底栏右侧/左侧的执行目标摘要：避免脚本/链接类型误显示为 `claude`。
 */
export function buildQuickActionTargetSummary(
  assistant: Pick<
    AssistantEntry,
    | "source"
    | "entryKind"
    | "engineId"
    | "model"
    | "entryUrl"
    | "entryScript"
    | "entryScriptFilePath"
    | "entryWorkflowId"
  >,
  workflowNames?: ReadonlyMap<string, string>,
): string {
  const kind = resolveAssistantEntryKind(assistant);
  if (kind === "open_link") {
    return formatCompactUrl(assistant.entryUrl ?? "");
  }
  if (kind === "run_script") {
    const scriptFile = normalizeScheduledTaskScriptFilePath(assistant.entryScriptFilePath);
    if (scriptFile) {
      return `./${scriptFile}`;
    }
    const cmd = firstNonEmptyLine(assistant.entryScript ?? "");
    if (!cmd) return "zsh 脚本";
    const preview = cmd.length > 32 ? `${cmd.slice(0, 31)}…` : cmd;
    return `$ ${preview}`;
  }
  if (kind === "run_workflow") {
    const wfId = assistant.entryWorkflowId?.trim();
    if (wfId) {
      return `工作流 · ${workflowNames?.get(wfId) ?? wfId}`;
    }
    return "独立后台 Worker";
  }
  return assistant.model ? `${assistant.engineId} · ${assistant.model}` : assistant.engineId;
}
