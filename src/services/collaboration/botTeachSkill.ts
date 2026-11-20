/**
 * Grok Bot「教学 / 对话沉淀为技能（Teach → Save as Skill → Schedule Routine）」纯逻辑层。
 * 优先支持从对话消息列表确定性地生成结构化 SKILL.md 草稿，并可直接转成定时/事件 Routine 指令。
 */

import type { ClaudeMessage } from "../../types";
import type { BotLocalSkill } from "../../types/collaboration";

export interface TaughtSkillDraft {
  slug: string;
  name: string;
  description: string;
  body: string;
}

export function sanitizeSkillSlugClient(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]+/g, " ")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (ascii.length >= 2) return ascii.slice(0, 48);
  const hash = Math.abs(
    Array.from(raw.trim()).reduce((acc, ch) => ((acc << 5) - acc + ch.charCodeAt(0)) | 0, 0),
  )
    .toString(36)
    .slice(0, 6);
  return `skill-${hash || "custom"}`;
}

export function stripSkillFrontmatter(content: string): string {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith("---")) return content.trim();
  const end = trimmed.indexOf("\n---", 3);
  if (end < 0) return content.trim();
  return trimmed.slice(end + 4).trim();
}

export function buildSkillMarkdown(draft: TaughtSkillDraft): string {
  const name = draft.name.trim() || draft.slug || "未命名技能";
  const description = draft.description.trim() || "由智能体对话沉淀的可复用工作流技能";
  const body = stripSkillFrontmatter(draft.body);
  return [
    "---",
    `name: ${JSON.stringify(name)}`,
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
    body,
    "",
  ].join("\n");
}

function summarizeLine(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1)}…`;
}

/**
 * 从当前线程对话提炼一份可直接保存与微调的 SKILL.md 草稿（确定性、零阻塞）。
 */
export function distillSkillFromMessages(input: {
  threadTitle?: string;
  agentName?: string;
  messages: readonly Pick<ClaudeMessage, "role" | "content">[];
}): TaughtSkillDraft {
  const userMsgs = input.messages
    .filter((m) => m.role === "user" && m.content.trim())
    .map((m) => m.content.trim());
  const assistantMsgs = input.messages
    .filter((m) => m.role === "assistant" && m.content.trim())
    .map((m) => m.content.trim());

  const titleSeed =
    (input.threadTitle && input.threadTitle !== "新对话" ? input.threadTitle : "") ||
    (userMsgs[0] ? summarizeLine(userMsgs[0], 28) : "") ||
    "自定义工作流";

  const slug = sanitizeSkillSlugClient(titleSeed);
  const firstGoal = userMsgs[0] ? summarizeLine(userMsgs[0], 180) : "按照以下标准流程完成任务";
  const followups = userMsgs.slice(1, 5).map((u, idx) => `${idx + 2}. 补充要求：${summarizeLine(u, 160)}`);
  const lastAnswer = assistantMsgs[assistantMsgs.length - 1];
  const deliverableHint = lastAnswer
    ? summarizeLine(lastAnswer, 260)
    : "按清晰结构输出中文结果，并将重要产物保存到智能体工作目录。";

  const bodyLines = [
    `# ${titleSeed}`,
    "",
    "## 适用场景与目标",
    `- 目标：${firstGoal}`,
    ...(input.agentName ? [`- 沉淀自智能体：${input.agentName}`] : []),
    "",
    "## 执行步骤",
    `1. 读取输入上下文、工作目录相关资料与已验证长期记忆。`,
    ...(followups.length > 0
      ? followups
      : ["2. 按要求完成信息搜集、分析处理与产物整理。", "3. 自检关键结论、数据来源与文件落盘路径。"]),
    "",
    "## 交付标准参考",
    deliverableHint,
    "",
    "## 安全边界与确认点",
    "- 涉及对外发送消息、删除/覆盖重要文件、表单提交或敏感权限变更前，必须调用 `wise-collab approval-request` 等待人工审批。",
    "- 如遇信息不足或外部依赖失败，明确标注阻塞项并给出下一步建议。",
  ];

  return {
    slug,
    name: titleSeed,
    description: `可复用流程：${summarizeLine(firstGoal, 90)}`,
    body: bodyLines.join("\n"),
  };
}

/**
 * Grok Bot 核心闭环：将已保存技能一键转化为自动化 Routine 预设。
 */
export function buildRoutinePresetFromSkill(skill: Pick<BotLocalSkill, "slug" | "name" | "description">): {
  name: string;
  skillId: string;
  prompt: string;
  triggerKind: "cron";
  scheduleExpr: string;
} {
  return {
    name: `自动执行 · ${skill.name}`,
    skillId: skill.slug,
    prompt: [
      `请严格按照工作目录技能「${skill.name}」（skills/${skill.slug}/SKILL.md）执行本次例行任务。`,
      skill.description ? `任务说明：${skill.description}` : "",
      "完成后请把主要产物保存到工作目录，并在回复中给出简洁中文摘要、产物路径及需要关注的异常点。",
    ]
      .filter(Boolean)
      .join("\n"),
    triggerKind: "cron",
    scheduleExpr: "0 9 * * 1-5",
  };
}
