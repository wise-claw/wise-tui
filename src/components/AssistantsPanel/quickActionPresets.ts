import type { AssistantEntryKind } from "../../types/assistant";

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
    systemPrompt:
      "请基于当前分支相对主分支的提交与 diff，用中文生成一份清晰的 PR 说明，包含：\n- 变更背景与目标\n- 核心改动点（按模块分点）\n- 风险点与回归验证清单",
  },
  {
    key: "background-dispatch",
    label: "后台派发任务",
    badge: "后台派发",
    name: "后台依赖与健康巡检",
    description: "在独立后台会话巡检仓库类型、构建与潜在技术债",
    entryKind: "run_workflow",
    avatarColor: "#13c2c2",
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
    entryScript: "bun test",
  },
  {
    key: "open-docs",
    label: "打开常用网页",
    badge: "打开链接",
    name: "打开项目文档",
    description: "在默认浏览器中快速打开文档、看板或监控页",
    entryKind: "open_link",
    avatarColor: "#eb2f96",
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
