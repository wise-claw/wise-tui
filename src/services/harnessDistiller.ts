import {
  normalizeSessionExecutionEngine,
  type SessionExecutionEngine,
} from "../constants/sessionExecutionEngine";
import { collectClaudeInvocationTextCandidates } from "../utils/claudeInvocationText";
import { getClaudeConfigModel } from "./claude";
import {
  createOrConsolidateExperience,
  createRuleProposal,
  createSkillDraft,
  getRepoHarnessHealth,
  getSessionDistillationCursor,
  listExperiences,
  recordDistillationRun,
  resolveEffectiveRepoHarnessSettings,
  getCachedHarnessEvolutionSettings,
  loadHarnessEvolutionSettings,
  type ExperienceKind,
  type ExperienceOutcome,
  type RuleProposalOperation,
} from "./harnessEvolution";
import {
  executeSessionEngineAndWait,
  supportsSessionEngineOneshotWait,
} from "./sessionEngineInvocation";
import {
  buildTrajectoryDigestFromSession,
  shouldTriggerAutoDistillation,
  type TrajectoryDigest,
} from "./trajectoryDigest";
import { getCachedDefaultExecutionEngine } from "./wiseDefaultConfigStore";
import {
  setRepoPendingReviewCount,
  setSessionHarvestBadge,
} from "../stores/harnessEvolutionStore";
import type { ClaudeSession } from "../types";

export const DISTILLATION_SCHEMA_VERSION = 1;
const DISTILL_TIMEOUT_MS = 45_000;
const MAX_EXPERIENCES_PER_RUN = 3;
const MAX_SKILLS_PER_RUN = 1;
const MAX_RULES_PER_RUN = 1;

export interface DistilledExperienceItem {
  kind: ExperienceKind;
  title: string;
  description: string;
  content: string;
  relatedPaths: string[];
  tags: string[];
  evidence?: string;
}

export interface DistilledSkillDraftItem {
  action: "create" | "refine" | "retire";
  skillId: string;
  name?: string;
  description: string;
  bodyMarkdown: string;
  rationale?: string;
}

export interface DistilledRuleProposalItem {
  targetRelPath: string;
  operation: RuleProposalOperation;
  sectionHeading?: string;
  proposedContent: string;
  rationale?: string;
}

export interface HarnessDistillationPayload {
  schemaVersion: 1;
  verdict: ExperienceOutcome;
  worthDistilling: boolean;
  skipReason?: string | null;
  experiences: DistilledExperienceItem[];
  skillDrafts: DistilledSkillDraftItem[];
  ruleProposals: DistilledRuleProposalItem[];
}

export type DistillationValidationResult =
  | { ok: true; payload: HarnessDistillationPayload }
  | { ok: false; error: string };

const ALLOWED_KINDS = new Set<ExperienceKind>(["strategy", "pitfall", "fact", "verification_cmd"]);
const ALLOWED_OUTCOMES = new Set<ExperienceOutcome>(["success", "failure", "user_correction", "unknown"]);
const ALLOWED_SKILL_ACTIONS = new Set(["create", "refine", "retire"]);
const ALLOWED_RULE_OPS = new Set<RuleProposalOperation>([
  "append_section",
  "update_section",
  "create_rule_file",
  "prune_obsolete",
]);

function isAllowedRuleTarget(relPath: string): boolean {
  const cleaned = relPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (cleaned === "AGENTS.md" || cleaned === "CLAUDE.md") return true;
  return /^\.claude\/rules\/[A-Za-z0-9_-]{1,70}\.md$/.test(cleaned);
}

function isAllowedSkillId(skillId: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(skillId.trim());
}

function extractJsonObjectText(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    const inner = fenced[1].trim();
    if (inner.startsWith("{") && inner.endsWith("}")) return inner;
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return null;
}

/** 严格 Schema 门闸校验（Proposer / Decider 分离）。 */
export function parseAndValidateDistillationPayload(rawText: string): DistillationValidationResult {
  const jsonText = extractJsonObjectText(rawText);
  if (!jsonText) {
    return { ok: false, error: "输出中未找到合法 JSON 对象" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    return {
      ok: false,
      error: `JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "顶层结构必须是 JSON 对象" };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== DISTILLATION_SCHEMA_VERSION) {
    return { ok: false, error: `schemaVersion 必须为 ${DISTILLATION_SCHEMA_VERSION}` };
  }
  const verdict = typeof obj.verdict === "string" && ALLOWED_OUTCOMES.has(obj.verdict as ExperienceOutcome)
    ? (obj.verdict as ExperienceOutcome)
    : "unknown";
  const worthDistilling = obj.worthDistilling === true;
  const skipReason = typeof obj.skipReason === "string" ? obj.skipReason.trim() : null;

  const rawExps = Array.isArray(obj.experiences) ? obj.experiences : [];
  const experiences: DistilledExperienceItem[] = [];
  for (const item of rawExps.slice(0, MAX_EXPERIENCES_PER_RUN)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const kind = typeof rec.kind === "string" && ALLOWED_KINDS.has(rec.kind as ExperienceKind)
      ? (rec.kind as ExperienceKind)
      : "strategy";
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const content = typeof rec.content === "string" ? rec.content.trim() : "";
    const description = typeof rec.description === "string" && rec.description.trim()
      ? rec.description.trim()
      : title;
    if (!title || !content) continue;
    const relatedPaths = Array.isArray(rec.relatedPaths)
      ? rec.relatedPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).slice(0, 10)
      : [];
    const tags = Array.isArray(rec.tags)
      ? rec.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).slice(0, 8)
      : [];
    const evidence = typeof rec.evidence === "string" ? rec.evidence.trim() : undefined;
    experiences.push({ kind, title, description, content, relatedPaths, tags, evidence });
  }

  const rawSkills = Array.isArray(obj.skillDrafts) ? obj.skillDrafts : [];
  const skillDrafts: DistilledSkillDraftItem[] = [];
  for (const item of rawSkills.slice(0, MAX_SKILLS_PER_RUN)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const skillId = typeof rec.skillId === "string" ? rec.skillId.trim() : "";
    const description = typeof rec.description === "string" ? rec.description.trim() : "";
    const bodyMarkdown = typeof rec.bodyMarkdown === "string" ? rec.bodyMarkdown.trim() : "";
    const action = typeof rec.action === "string" && ALLOWED_SKILL_ACTIONS.has(rec.action)
      ? (rec.action as "create" | "refine" | "retire")
      : "create";
    if (!isAllowedSkillId(skillId) || !description || !bodyMarkdown) continue;
    skillDrafts.push({
      action,
      skillId,
      name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : skillId,
      description,
      bodyMarkdown,
      rationale: typeof rec.rationale === "string" ? rec.rationale.trim() : undefined,
    });
  }

  const rawRules = Array.isArray(obj.ruleProposals) ? obj.ruleProposals : [];
  const ruleProposals: DistilledRuleProposalItem[] = [];
  for (const item of rawRules.slice(0, MAX_RULES_PER_RUN)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const targetRelPath = typeof rec.targetRelPath === "string" ? rec.targetRelPath.trim() : "";
    const operation = typeof rec.operation === "string" && ALLOWED_RULE_OPS.has(rec.operation as RuleProposalOperation)
      ? (rec.operation as RuleProposalOperation)
      : "append_section";
    const proposedContent = typeof rec.proposedContent === "string" ? rec.proposedContent.trim() : "";
    if (!isAllowedRuleTarget(targetRelPath) || !proposedContent) continue;
    ruleProposals.push({
      targetRelPath,
      operation,
      sectionHeading: typeof rec.sectionHeading === "string" && rec.sectionHeading.trim()
        ? rec.sectionHeading.trim()
        : undefined,
      proposedContent,
      rationale: typeof rec.rationale === "string" ? rec.rationale.trim() : undefined,
    });
  }

  return {
    ok: true,
    payload: {
      schemaVersion: 1,
      verdict,
      worthDistilling,
      skipReason,
      experiences,
      skillDrafts,
      ruleProposals,
    },
  };
}

export function buildDistillationPrompt(input: {
  digest: TrajectoryDigest;
  existingTitles: readonly string[];
  allowRuleProposals: boolean;
}): string {
  const { digest, existingTitles, allowRuleProposals } = input;
  const existingHint =
    existingTitles.length > 0
      ? existingTitles.slice(0, 25).map((t) => `- ${t}`).join("\n")
      : "- （暂无已有经验）";

  const verifyLines =
    digest.verificationSignals.length > 0
      ? digest.verificationSignals
          .map((v) => `- [${v.passed ? "PASS" : "FAIL"}] ${v.command}`)
          .join("\n")
      : "- （无显式测试命令）";

  const ruleGuidance = allowRuleProposals
    ? "仅当用户在对话中明确要求写入仓库全局长期规范，或发现新的仓库级必跑验证红线时，才输出 1 条 `ruleProposals`（优先目标 `.claude/rules/<slug>.md` 或 `AGENTS.md` / `CLAUDE.md`）；否则 `ruleProposals` 必须为空数组 `[]`。"
    : "本次只沉淀动态经验或技能草稿，`ruleProposals` 必须为空数组 `[]`。";

  return [
    "你是代码仓库 Harness 自进化蒸馏器。请阅读下面的会话摘要，提炼可在未来会话复用的高价值工程知识，并严格输出单个 JSON 对象（不要输出解释性散文）。",
    "",
    "核心原则：",
    "1. **存策略与避坑教训，不存过程流水账**：每条经验必须是可迁移的判断/根因/操作约束，1-3 句话说清「什么情况下该做什么 / 避免做什么」。",
    "2. **三层分层路由，严防上下文膨胀**：",
    "   - 局部模块避坑、排障根因、验证命令 → `experiences`（最多 3 条；kind 取 `strategy` | `pitfall` | `fact` | `verification_cmd`）。",
    "   - 多步骤可重复的排障/构建/验证流程 → `skillDrafts`（最多 1 条；仅当流程值得复用为 `SKILL.md` 时输出，skillId 用 kebab-case）。",
    `   - 仓库静态规则 → ${ruleGuidance}`,
    "3. **宁缺毋滥**：如果是纯寒暄、一次性问答或无明确可复用教训，设置 `worthDistilling: false` 并返回空数组。",
    "4. **避免重复**：下方已列出现有经验标题，若语义重复请不要重复造条（除非有关键补充）。",
    "",
    "仓库已有经验标题（供去重参考）：",
    existingHint,
    "",
    "本次会话元数据：",
    `- 执行引擎: ${digest.engine}`,
    `- 初步判定: ${digest.verdict} (confidence=${digest.verdictConfidence})`,
    `- 涉及路径: ${digest.touchedPaths.join(", ") || "无"}`,
    `- 用户纠偏原话: ${digest.userCorrections.join(" | ") || "无"}`,
    `- 用户显式规范要求: ${digest.explicitRuleIntents.join(" | ") || "无"}`,
    "验证命令信号：",
    verifyLines,
    "",
    "会话转录摘录：",
    digest.transcriptExcerpt || digest.assistantResolution || "（空）",
    "",
    "严格按以下 JSON Schema 输出（仅输出 JSON）：",
    "{",
    '  "schemaVersion": 1,',
    '  "verdict": "success" | "failure" | "user_correction" | "unknown",',
    '  "worthDistilling": true | false,',
    '  "skipReason": null | "跳过原因",',
    '  "experiences": [',
    "    {",
    '      "kind": "strategy" | "pitfall" | "fact" | "verification_cmd",',
    '      "title": "简短策略或避坑标题",',
    '      "description": "一句话说明适用场景",',
    '      "content": "1-3 句可执行约束或根因要点",',
    '      "relatedPaths": ["src/..."],',
    '      "tags": ["keyword"],',
    '      "evidence": "简短证据摘要"',
    "    }",
    "  ],",
    '  "skillDrafts": [',
    "    {",
    '      "action": "create" | "refine",',
    '      "skillId": "kebab-case-id",',
    '      "description": "做什么 + 何时触发 + 硬约束",',
    '      "bodyMarkdown": "## 执行步骤\\n1. ...",',
    '      "rationale": "沉淀理由"',
    "    }",
    "  ],",
    '  "ruleProposals": [',
    "    {",
    '      "targetRelPath": "AGENTS.md" | "CLAUDE.md" | ".claude/rules/<slug>.md",',
    '      "operation": "append_section" | "update_section" | "create_rule_file",',
    '      "sectionHeading": "小节标题",',
    '      "proposedContent": "- 规则条款...",',
    '      "rationale": "为何值得进入常驻静态规则"',
    "    }",
    "  ]",
    "}",
  ].join("\n");
}

function buildRepairPrompt(originalPrompt: string, badOutput: string, validationError: string): string {
  return [
    originalPrompt,
    "",
    "你上一次的输出未通过 JSON Schema 门闸校验：",
    `- 错误原因：${validationError}`,
    `- 上次输出截断：${badOutput.slice(0, 600)}`,
    "",
    "请严格修正并仅输出合法 JSON 对象（schemaVersion 必须为 1），不要添加任何多余说明。",
  ].join("\n");
}

export function resolveDistillerEngineChain(input: {
  configuredEngine?: SessionExecutionEngine | null;
  sessionEngine?: SessionExecutionEngine | string | null;
  defaultEngine?: SessionExecutionEngine | null;
}): SessionExecutionEngine[] {
  const candidates: Array<SessionExecutionEngine | null> = [
    input.configuredEngine ? normalizeSessionExecutionEngine(input.configuredEngine) : null,
    input.defaultEngine
      ? normalizeSessionExecutionEngine(input.defaultEngine)
      : normalizeSessionExecutionEngine(getCachedDefaultExecutionEngine()),
    input.sessionEngine
      ? normalizeSessionExecutionEngine(input.sessionEngine as SessionExecutionEngine)
      : null,
    "claude",
  ];
  const chain: SessionExecutionEngine[] = [];
  for (const engine of candidates) {
    if (!engine || !supportsSessionEngineOneshotWait(engine) || chain.includes(engine)) continue;
    chain.push(engine);
  }
  return chain;
}

export interface DistillSessionResult {
  status: "completed" | "skipped" | "failed";
  experiencesCreated: number;
  skillsCreated: number;
  rulesCreated: number;
  reason?: string;
  engineUsed?: SessionExecutionEngine;
}

export async function distillSessionToRepositoryHarness(input: {
  session: Pick<ClaudeSession, "id" | "repositoryPath" | "messages" | "executionEngine" | "status">;
  triggerKind: "auto" | "manual";
  /** 手动回溯时可忽略游标，对全量或最新窗口重新提取 */
  ignoreCursor?: boolean;
  invokeEngine?: typeof executeSessionEngineAndWait;
}): Promise<DistillSessionResult> {
  const startedAt = Date.now();
  const repoPath = input.session.repositoryPath.trim();
  const sessionId = input.session.id;

  if (!repoPath) {
    return { status: "skipped", experiencesCreated: 0, skillsCreated: 0, rulesCreated: 0, reason: "未绑定仓库" };
  }

  const cursor = input.ignoreCursor
    ? { sessionId, lastMessageIndex: 0, lastMessageHash: null, lastRunAt: null }
    : await getSessionDistillationCursor(repoPath, sessionId).catch(() => ({
        sessionId,
        lastMessageIndex: 0,
        lastMessageHash: null,
        lastRunAt: null,
      }));

  const digest = buildTrajectoryDigestFromSession({
    session: input.session,
    fromMessageIndex: cursor.lastMessageIndex,
  });

  if (
    !input.ignoreCursor &&
    cursor.lastMessageHash &&
    cursor.lastMessageHash === digest.lastMessageHash &&
    cursor.lastMessageIndex >= digest.windowRange.toMessageIndex
  ) {
    return { status: "skipped", experiencesCreated: 0, skillsCreated: 0, rulesCreated: 0, reason: "会话无新增内容" };
  }

  if (input.triggerKind === "auto") {
    const gate = shouldTriggerAutoDistillation(digest);
    if (!gate.shouldDistill) {
      await recordDistillationRun({
        repositoryPath: repoPath,
        sessionId,
        engine: String(digest.engine),
        triggerKind: "auto",
        fromMessageIndex: digest.windowRange.fromMessageIndex,
        toMessageIndex: digest.windowRange.toMessageIndex,
        lastMessageHash: digest.lastMessageHash,
        verdict: digest.verdict,
        status: "skipped",
        experiencesCreated: 0,
        skillsCreated: 0,
        rulesCreated: 0,
        durationMs: Date.now() - startedAt,
        errorMessage: gate.reason,
      }).catch(() => {});
      return {
        status: "skipped",
        experiencesCreated: 0,
        skillsCreated: 0,
        rulesCreated: 0,
        reason: gate.reason,
      };
    }
  }

  setSessionHarvestBadge({
    sessionId,
    repositoryPath: repoPath,
    status: "running",
    experiencesCreated: 0,
    skillsCreated: 0,
    rulesCreated: 0,
    message: "后台正在沉淀本会话经验…",
    updatedAt: Date.now(),
  });

  try {
    const settings = await loadHarnessEvolutionSettings().catch(() =>
      getCachedHarnessEvolutionSettings(),
    );
    const effective = resolveEffectiveRepoHarnessSettings(settings, repoPath);
    const existing = await listExperiences(repoPath, { limit: 40 }).catch(() => []);
    const existingTitles = existing.map((e) => e.title);

    const allowRuleProposals =
      digest.explicitRuleIntents.length > 0 || input.triggerKind === "manual";
    const basePrompt = buildDistillationPrompt({
      digest,
      existingTitles,
      allowRuleProposals,
    });

    const engineChain = resolveDistillerEngineChain({
      configuredEngine: effective.distillerEngine,
      sessionEngine: input.session.executionEngine,
    });
    if (engineChain.length === 0) {
      throw new Error("当前没有支持只读蒸馏的执行引擎");
    }

    const runner = input.invokeEngine ?? executeSessionEngineAndWait;
    let validated: HarnessDistillationPayload | null = null;
    let engineUsed: SessionExecutionEngine | undefined;
    let lastError = "未能获取有效结构化输出";

    for (const engine of engineChain) {
      const resolvedModel =
        effective.distillerModel?.trim() ||
        (engine === "claude" ? ((await getClaudeConfigModel().catch(() => null)) ?? undefined) : undefined);
      let promptToSend = basePrompt;
      let attemptSuccess = false;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const res = await runner({
          executionEngine: engine,
          repositoryPath: repoPath,
          prompt: promptToSend,
          model: resolvedModel,
          timeoutMs: DISTILL_TIMEOUT_MS,
        });
        if (!res.success) {
          const errText = res.errorLines.map((l) => l.trim()).filter(Boolean).slice(-2).join(" · ");
          lastError = errText || `引擎 ${engine} 执行失败`;
          break;
        }
        const candidates = collectClaudeInvocationTextCandidates(res.outputLines);
        const joined = candidates.length > 0 ? candidates[candidates.length - 1] : res.outputLines.join("\n");
        const check = parseAndValidateDistillationPayload(joined);
        if (check.ok) {
          validated = check.payload;
          engineUsed = engine;
          attemptSuccess = true;
          break;
        }
        lastError = check.error;
        promptToSend = buildRepairPrompt(basePrompt, joined, check.error);
      }

      if (attemptSuccess) break;
    }

    if (!validated) {
      throw new Error(lastError);
    }

    let experiencesCreated = 0;
    let skillsCreated = 0;
    let rulesCreated = 0;

    if (validated.worthDistilling) {
      for (const exp of validated.experiences) {
        try {
          await createOrConsolidateExperience({
            repositoryPath: repoPath,
            kind: exp.kind,
            outcome: validated.verdict,
            title: exp.title,
            description: exp.description,
            content: exp.content,
            relatedPaths: exp.relatedPaths.length > 0 ? exp.relatedPaths : digest.touchedPaths,
            tags: exp.tags,
            evidence: {
              summary: exp.evidence ?? "",
              verificationSignals: digest.verificationSignals,
              windowRange: digest.windowRange,
            },
            sourceSessionId: sessionId,
            sourceEngine: String(digest.engine),
            trust: "candidate",
          });
          experiencesCreated += 1;
        } catch {
          // 单条校验/写入失败不影响其他候选
        }
      }

      for (const skill of validated.skillDrafts) {
        try {
          await createSkillDraft({
            repositoryPath: repoPath,
            skillId: skill.skillId,
            name: skill.name,
            description: skill.description,
            bodyMarkdown: skill.bodyMarkdown,
            action: skill.action,
            rationale: skill.rationale,
            sourceSessionId: sessionId,
            sourceEngine: String(digest.engine),
          });
          skillsCreated += 1;
        } catch {
          // 门闸拒绝的技能草稿静默跳过
        }
      }

      for (const rule of validated.ruleProposals) {
        try {
          await createRuleProposal({
            repositoryPath: repoPath,
            targetRelPath: rule.targetRelPath,
            operation: rule.operation,
            sectionHeading: rule.sectionHeading,
            proposedContent: rule.proposedContent,
            rationale: rule.rationale,
            sourceSessionIds: [sessionId],
          });
          rulesCreated += 1;
        } catch {
          // 白名单或内容非法时跳过
        }
      }
    }

    const totalCreated = experiencesCreated + skillsCreated + rulesCreated;
    const finalStatus: "completed" | "skipped" =
      validated.worthDistilling && totalCreated > 0 ? "completed" : "skipped";

    await recordDistillationRun({
      repositoryPath: repoPath,
      sessionId,
      engine: engineUsed ?? String(digest.engine),
      triggerKind: input.triggerKind,
      fromMessageIndex: digest.windowRange.fromMessageIndex,
      toMessageIndex: digest.windowRange.toMessageIndex,
      lastMessageHash: digest.lastMessageHash,
      verdict: validated.verdict,
      status: finalStatus,
      experiencesCreated,
      skillsCreated,
      rulesCreated,
      durationMs: Date.now() - startedAt,
      errorMessage: validated.skipReason ?? null,
    }).catch(() => {});

    const health = await getRepoHarnessHealth(repoPath).catch(() => null);
    if (health) {
      setRepoPendingReviewCount(repoPath, health.totalPendingReviewCount);
    }

    setSessionHarvestBadge({
      sessionId,
      repositoryPath: repoPath,
      status: finalStatus,
      experiencesCreated,
      skillsCreated,
      rulesCreated,
      message:
        totalCreated > 0
          ? `新沉淀 ${experiencesCreated} 经验 / ${skillsCreated} 技能 / ${rulesCreated} 规则`
          : validated.skipReason || "本次对话无新增可沉淀条目",
      updatedAt: Date.now(),
    });

    return {
      status: finalStatus,
      experiencesCreated,
      skillsCreated,
      rulesCreated,
      reason: validated.skipReason ?? undefined,
      engineUsed,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await recordDistillationRun({
      repositoryPath: repoPath,
      sessionId,
      engine: String(digest.engine),
      triggerKind: input.triggerKind,
      fromMessageIndex: digest.windowRange.fromMessageIndex,
      toMessageIndex: digest.windowRange.toMessageIndex,
      lastMessageHash: digest.lastMessageHash,
      verdict: digest.verdict,
      status: "failed",
      experiencesCreated: 0,
      skillsCreated: 0,
      rulesCreated: 0,
      durationMs: Date.now() - startedAt,
      errorMessage: errMsg,
    }).catch(() => {});

    setSessionHarvestBadge({
      sessionId,
      repositoryPath: repoPath,
      status: "failed",
      experiencesCreated: 0,
      skillsCreated: 0,
      rulesCreated: 0,
      message: `沉淀失败：${errMsg.slice(0, 80)}`,
      updatedAt: Date.now(),
    });

    return {
      status: "failed",
      experiencesCreated: 0,
      skillsCreated: 0,
      rulesCreated: 0,
      reason: errMsg,
    };
  }
}
