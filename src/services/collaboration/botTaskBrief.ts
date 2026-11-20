/**
 * Grok Bot 五要素派单器（Outcome / Sources / Constraints / Deliverable / Review Point）。
 * 将结构化任务意图编译为清晰、无歧义的执行提示词，减少返工并前置安全确认点。
 */

export interface BotTaskBrief {
  outcome: string;
  sources: string;
  constraints: string;
  deliverable: string;
  reviewPoint: string;
}

export interface BotTaskBriefPreset {
  id: string;
  label: string;
  brief: BotTaskBrief;
}

export const EMPTY_TASK_BRIEF: BotTaskBrief = {
  outcome: "",
  sources: "",
  constraints: "",
  deliverable: "",
  reviewPoint: "",
};

export const BOT_TASK_BRIEF_PRESETS: BotTaskBriefPreset[] = [
  {
    id: "research",
    label: "竞品/主题调研",
    brief: {
      outcome: "完成指定主题的深度调研，提炼 3-5 条关键发现与可执行建议",
      sources: "工作目录已有资料 + 公开官方文档与近期动态",
      constraints: "区分已验证事实与推论；不得编造数据或链接",
      deliverable: "中文 Markdown 报告（含对比表格与来源链接），保存到 reports/ 目录",
      reviewPoint: "对外分享或发出汇总前先给我审阅草稿",
    },
  },
  {
    id: "briefing",
    label: "日报/周报起草",
    brief: {
      outcome: "整理本期关键进展、未完成事项与核心风险",
      sources: "当前工作目录记录与近期会话上下文",
      constraints: "结论先行，避免流水账，控制在 1 分钟可读完",
      deliverable: "按「已完成 / 进行中 / 风险阻塞 / 下一步」输出中文简报并落盘 briefings/",
      reviewPoint: "若需要通过外部渠道发送，必须先发起人工审批",
    },
  },
  {
    id: "sop",
    label: "提炼为可复用技能",
    brief: {
      outcome: "将本次重复工作流标准化为可复用的 SKILL.md 技能",
      sources: "本次对话流程与工作区中的示例文件",
      constraints: "步骤须明确可验证，包含安全红线与异常回退说明",
      deliverable: "写入工作目录 skills/<技能名>/SKILL.md 并给出试运行建议",
      reviewPoint: "上线定时任务前先由我试运行确认效果",
    },
  },
  {
    id: "handoff",
    label: "跨智能体协同",
    brief: {
      outcome: "拆解任务并协调最合适的现役智能体完成子任务后汇总",
      sources: "通过 wise-collab directory 实时查询可用智能体与仓库",
      constraints: "只向启用中的目标智能体派发，避免重复或循环呼叫",
      deliverable: "给出分工清单、各智能体回执摘要与最终汇总结果",
      reviewPoint: "涉及代码修改或外部发布前暂停等待我确认",
    },
  },
];

export function compileBotTaskBrief(brief: BotTaskBrief): string {
  const sections: string[] = [];
  const outcome = brief.outcome.trim();
  const sources = brief.sources.trim();
  const constraints = brief.constraints.trim();
  const deliverable = brief.deliverable.trim();
  const reviewPoint = brief.reviewPoint.trim();

  if (outcome) sections.push(`**目标结果（Outcome）**\n${outcome}`);
  if (sources) sections.push(`**参考来源（Sources）**\n${sources}`);
  if (constraints) sections.push(`**约束与禁区（Constraints）**\n${constraints}`);
  if (deliverable) sections.push(`**交付物格式（Deliverable）**\n${deliverable}`);
  if (reviewPoint) {
    sections.push(
      `**人工确认点（Review Point）**\n${reviewPoint}（到达该节点前请先调用 \`wise-collab approval-request\` 暂停等待确认）`,
    );
  }
  return sections.join("\n\n");
}
