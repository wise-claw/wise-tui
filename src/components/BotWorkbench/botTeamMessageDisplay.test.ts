import { describe, expect, test } from "bun:test";
import { splitLeadingProcessNarration } from "./botTeamMessageDisplay";

describe("splitLeadingProcessNarration", () => {
  test("folds multi-step leading English tool narration and preserves the final answer", () => {
    const raw = [
      "I'll explore the workspace first to understand the structure and available tools.",
      "Let me explore the parent structure to find the album repository and understand how repository agents work.",
      "Found it. Let me inspect the CLI.",
      "The CLI documents a recommended one-step repo-agent workflow. Let me inspect the album repository and find the team.",
      "Now let me find the team(s) to join.",
      "Found the team `全流程研发团队` (id `group_123`), led by me. Let me check the exact `provision-repo` parameters before executing.",
      "I have what I need. Let me track the steps and build the configuration.",
      "Now I'll create the agent with a complete, repo-tailored configuration via the documented one-step provision workflow.",
      "Provisioning succeeded — agent created, published, checked, enabled, bound to `album`, and added to the team. Let me verify the effective config and membership.",
      "Membership confirmed. Let me check the raw `agent.effective` structure to confirm the soul/agents docs are actually active.",
      "Let me do a final check that the generated SOUL.md/AGENTS.md files are correctly written on disk.",
      "已完成。album 仓库智能体已创建、配置并加入团队。",
      "**交付物**\n- 智能体：`album 仓库智能体`",
    ].join("\n\n");

    const result = splitLeadingProcessNarration(raw);
    expect(result.processSteps).toHaveLength(11);
    expect(result.mainContent).toBe(
      "已完成。album 仓库智能体已创建、配置并加入团队。\n\n**交付物**\n- 智能体：`album 仓库智能体`",
    );
  });

  test("does not fold normal single-intro or structured markdown replies", () => {
    const normal = "已完成配置。\n\n- 第一项\n- 第二项";
    expect(splitLeadingProcessNarration(normal)).toEqual({
      processSteps: [],
      mainContent: normal,
    });

    const singleIntro = "Let me summarize the findings below.\n\n## Summary\n\nEverything looks good.";
    expect(splitLeadingProcessNarration(singleIntro)).toEqual({
      processSteps: [],
      mainContent: singleIntro,
    });
  });

  test("folds multi-step Chinese process narration", () => {
    const zh = [
      "我先查看当前仓库结构和配置。",
      "让我检查团队成员与绑定状态。",
      "已确认，所有检查均已通过。\n\n- 仓库：`album`\n- 状态：正常",
    ].join("\n\n");

    const result = splitLeadingProcessNarration(zh);
    expect(result.processSteps).toHaveLength(2);
    expect(result.mainContent).toStartWith("已确认，所有检查均已通过。");
  });
});
