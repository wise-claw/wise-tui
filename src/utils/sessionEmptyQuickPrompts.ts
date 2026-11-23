import {
  normalizeSessionExecutionEngine,
  SESSION_EXECUTION_ENGINE_LABELS,
  type SessionExecutionEngine,
} from "../constants/sessionExecutionEngine";

export type EmptySessionQuickPromptIcon = "architecture" | "review" | "debug" | "plan";

export interface EmptySessionQuickPrompt {
  id: string;
  icon: EmptySessionQuickPromptIcon;
  title: string;
  subtitle: string;
  prompt: string;
}

export interface EmptySessionContextSummary {
  repositoryLabel: string | null;
  repositoryPath: string | null;
  engineLabel: string;
}

export function resolveEmptySessionContextSummary(input: {
  repositoryName?: string | null;
  repositoryPath?: string | null;
  executionEngine?: SessionExecutionEngine;
}): EmptySessionContextSummary {
  const path = input.repositoryPath?.trim() || null;
  const rawName = input.repositoryName?.trim() || "";
  const fallbackFromPath = path
    ? path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() ?? null
    : null;
  const repositoryLabel = rawName || fallbackFromPath || null;
  const normalizedEngine = normalizeSessionExecutionEngine(input.executionEngine);
  const engineLabel = SESSION_EXECUTION_ENGINE_LABELS[normalizedEngine]?.title ?? "Claude Code";
  return {
    repositoryLabel,
    repositoryPath: path,
    engineLabel,
  };
}

export function buildEmptySessionQuickPrompts(input: {
  repositoryName?: string | null;
  repositoryPath?: string | null;
}): EmptySessionQuickPrompt[] {
  const { repositoryLabel } = resolveEmptySessionContextSummary(input);
  const hasRepository = Boolean(repositoryLabel || input.repositoryPath?.trim());

  if (!hasRepository) {
    return [
      {
        id: "starter-plan",
        icon: "plan",
        title: "拆解需求与方案",
        subtitle: "理清目标、边界与分步计划",
        prompt: "帮我拆解这个任务的目标、边界条件和可执行步骤，再给出推荐方案：",
      },
      {
        id: "starter-debug",
        icon: "debug",
        title: "排查定位问题",
        subtitle: "分析报错根因并给出修复",
        prompt: "帮我排查下面这个问题的根因，并给出最小化修复与验证思路：",
      },
      {
        id: "starter-review",
        icon: "review",
        title: "审查代码与文档",
        subtitle: "检查逻辑隐患与可读性",
        prompt: "请从正确性、边界条件和可维护性三个维度帮我审查以下内容：",
      },
      {
        id: "starter-architecture",
        icon: "architecture",
        title: "梳理技术思路",
        subtitle: "对比方案利弊与设计结论",
        prompt: "请帮我对比以下技术方案的优缺点，并整理出清晰的设计结论：",
      },
    ];
  }

  const repoScope = repositoryLabel ? `「${repositoryLabel}」` : "当前仓库";
  return [
    {
      id: "starter-architecture",
      icon: "architecture",
      title: "梳理仓库架构",
      subtitle: "目录结构、核心入口与数据流",
      prompt: `请快速梳理${repoScope}的目录结构、核心模块入口以及关键数据流，用简洁清单总结。`,
    },
    {
      id: "starter-review",
      icon: "review",
      title: "审查近期变更",
      subtitle: "检查改动风险与测试覆盖",
      prompt: `请检查${repoScope}当前的本地变更或最近提交，指出潜在风险、边界问题与缺失测试。`,
    },
    {
      id: "starter-debug",
      icon: "debug",
      title: "排查定位问题",
      subtitle: "结合报错追踪根因并修复",
      prompt: `请在${repoScope}中帮我定位并排查以下问题（我来补充报错或现象）：`,
    },
    {
      id: "starter-plan",
      icon: "plan",
      title: "规划功能与重构",
      subtitle: "先拆方案与验证再落地实现",
      prompt: `请在${repoScope}中先分析改动范围与实现方案，确认后再开始修改，需求是：`,
    },
  ];
}
