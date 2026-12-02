import { describe, expect, it } from "bun:test";
import {
  BOT_TEAM_PRESETS,
  BOT_TEMPLATE_CATEGORIES,
  buildGlobalBotAgentConfig,
  filterGlobalBotTemplates,
  findBotTeamPreset,
  findGlobalBotTemplate,
  GLOBAL_BOT_TEMPLATES,
} from "./botTemplates";
import { BOT_TASK_BRIEF_PRESETS, compileBotTaskBrief } from "./botTaskBrief";
import {
  buildRoutinePresetFromSkill,
  buildSkillMarkdown,
  distillSkillFromMessages,
  sanitizeSkillSlugClient,
  stripSkillFrontmatter,
} from "./botTeachSkill";
import {
  buildCronExpression,
  buildWebhookCurlSnippet,
  CRON_PRESETS,
  describeCronExpression,
  parseCronForVisual,
  validateCronSyntax,
} from "./cronPresets";

describe("global bot templates", () => {
  it("provides unique ids, guardrails, and non-empty prompts", () => {
    const ids = new Set(GLOBAL_BOT_TEMPLATES.map((t) => t.id));
    expect(ids.size).toBe(GLOBAL_BOT_TEMPLATES.length);
    expect(GLOBAL_BOT_TEMPLATES.length).toBeGreaterThanOrEqual(13);
    for (const tpl of GLOBAL_BOT_TEMPLATES) {
      expect(tpl.soulMd.length).toBeGreaterThan(20);
      expect(tpl.agentsMd.length).toBeGreaterThan(20);
      expect(tpl.starterPrompts.length).toBeGreaterThanOrEqual(2);
      expect(findGlobalBotTemplate(tpl.id)?.id).toBe(tpl.id);
    }
  });

  it("covers the full software development lifecycle and category filters", () => {
    const devIds = filterGlobalBotTemplates("dev").map((t) => t.id);
    expect(devIds).toEqual([
      "spec-architect",
      "dev-engineer",
      "code-reviewer",
      "qa-verifier",
      "bug-triage",
      "launch-partner",
    ]);

    const totalByCategory = BOT_TEMPLATE_CATEGORIES.filter((c) => c.id !== "all").reduce(
      (sum, c) => sum + filterGlobalBotTemplates(c.id).length,
      0,
    );
    expect(totalByCategory).toBe(GLOBAL_BOT_TEMPLATES.length);
    expect(filterGlobalBotTemplates("all").length).toBe(GLOBAL_BOT_TEMPLATES.length);
  });

  it("resolves team presets and builds valid agent config with templateId and mode", () => {
    expect(BOT_TEAM_PRESETS.length).toBeGreaterThanOrEqual(2);
    for (const preset of BOT_TEAM_PRESETS) {
      expect(findBotTeamPreset(preset.id).id).toBe(preset.id);
      expect(preset.orgMode).toBe("lead");
      expect(preset.leadTemplateId).toBeTruthy();
      expect(preset.templateIds).toContain(preset.leadTemplateId!);
      for (const templateId of preset.templateIds) {
        expect(findGlobalBotTemplate(templateId)).not.toBeNull();
      }
    }
    const devPreset = findBotTeamPreset("dev-full-lifecycle");
    expect(devPreset.leadTemplateId).toBe("chief-of-staff");

    const reviewer = findGlobalBotTemplate("code-reviewer")!;
    const cfg = buildGlobalBotAgentConfig(reviewer);
    expect(cfg.templateId).toBe("code-reviewer");
    expect(cfg.runPolicy?.defaultMode).toBe("plan");
    expect(cfg.approvalPolicy?.mode).toBe("strict");
    expect(["claude", "codex-rpc"]).toContain(cfg.engineId);

    const explicit = buildGlobalBotAgentConfig(reviewer, { engineId: "codex-rpc", model: "o3" });
    expect(explicit.engineId).toBe("codex-rpc");
    expect(explicit.model).toBe("o3");
  });
});

describe("5-element task brief compiler", () => {
  it("compiles all five elements with approval-request reminder", () => {
    const out = compileBotTaskBrief(BOT_TASK_BRIEF_PRESETS[0].brief);
    expect(out).toContain("目标结果（Outcome）");
    expect(out).toContain("参考来源（Sources）");
    expect(out).toContain("约束与禁区（Constraints）");
    expect(out).toContain("交付物格式（Deliverable）");
    expect(out).toContain("人工确认点（Review Point）");
    expect(out).toContain("wise-collab approval-request");
  });

  it("omits empty sections cleanly", () => {
    const out = compileBotTaskBrief({
      outcome: "整理会议纪要",
      sources: "",
      constraints: "",
      deliverable: "Markdown 清单",
      reviewPoint: "",
    });
    expect(out).toContain("整理会议纪要");
    expect(out).toContain("Markdown 清单");
    expect(out).not.toContain("参考来源");
    expect(out).not.toContain("人工确认点");
  });
});

describe("teach skill distillation and skill-to-routine", () => {
  it("sanitizes ASCII and non-ASCII slugs deterministically", () => {
    expect(sanitizeSkillSlugClient("Daily Intel Report!")).toBe("daily-intel-report");
    const cnSlug = sanitizeSkillSlugClient("每日竞品追踪");
    expect(cnSlug.startsWith("skill-")).toBe(true);
    expect(cnSlug).toBe(sanitizeSkillSlugClient("每日竞品追踪"));
  });

  it("distills thread messages into SKILL.md and converts to routine preset", () => {
    const draft = distillSkillFromMessages({
      threadTitle: "每周竞品巡检",
      agentName: "调研助手",
      messages: [
        { role: "user", content: "对比 A/B/C 三家产品的定价并汇总变化" },
        { role: "assistant", content: "已完成对比，报告保存至 reports/pricing.md" },
        { role: "user", content: "下次把企业版 SLA 也加进去" },
      ],
    });
    expect(draft.name).toBe("每周竞品巡检");
    expect(draft.body).toContain("对比 A/B/C 三家产品");
    expect(draft.body).toContain("企业版 SLA");
    expect(draft.body).toContain("approval-request");

    const md = buildSkillMarkdown(draft);
    expect(md.startsWith("---\n")).toBe(true);
    expect(stripSkillFrontmatter(md)).toContain("# 每周竞品巡检");

    const routine = buildRoutinePresetFromSkill({
      slug: draft.slug,
      name: draft.name,
      description: draft.description,
    });
    expect(routine.skillId).toBe(draft.slug);
    expect(routine.triggerKind).toBe("cron");
    expect(validateCronSyntax(routine.scheduleExpr)).toBeNull();
  });
});

describe("cron presets and validator", () => {
  it("validates all built-in presets and describes them in Chinese", () => {
    for (const preset of CRON_PRESETS) {
      expect(validateCronSyntax(preset.expr)).toBeNull();
      expect(describeCronExpression(preset.expr).length).toBeGreaterThan(2);
    }
    expect(describeCronExpression("0 9 * * *")).toBe("每天 09:00");
    expect(describeCronExpression("30 8 * * 1-5")).toBe("工作日 08:30");
    expect(describeCronExpression("0 10 * * 1")).toBe("每周一 10:00");
    expect(describeCronExpression("*/15 * * * *")).toBe("每 15 分钟");
  });

  it("round-trips visual cron builder and parser", () => {
    const expr = buildCronExpression({ frequency: "weekly", hour: 14, minute: 30, weekday: 3 });
    expect(expr).toBe("30 14 * * 3");
    expect(parseCronForVisual(expr)).toEqual({ frequency: "weekly", hour: 14, minute: 30, weekday: 3 });
  });

  it("rejects invalid cron syntax and builds curl snippet", () => {
    expect(validateCronSyntax("0 25 * * *")).not.toBeNull();
    expect(validateCronSyntax("bad")).not.toBeNull();
    const curl = buildWebhookCurlSnippet("http://127.0.0.1:41234/v1/webhooks", "whk_abc");
    expect(curl).toContain("http://127.0.0.1:41234/v1/webhooks/whk_abc");
    expect(curl).toContain("X-Webhook-Event-Id");
  });
});
