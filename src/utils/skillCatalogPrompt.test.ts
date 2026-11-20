import { describe, expect, test } from "bun:test";
import {
  buildExperienceMemoryPromptBlock,
  buildRepoSkillCatalogPromptBlock,
  composeEvolvingHarnessPromptBlock,
} from "./skillCatalogPrompt";
import type { RetrievedExperience } from "../services/harnessEvolution";

const sampleExp: RetrievedExperience = {
  score: 4.5,
  matchedPaths: ["src/hooks/useComposerSpeechDictation.ts"],
  memory: {
    id: "exp_1",
    scope: "repository",
    scopeKey: "/repo",
    kind: "pitfall",
    outcome: "success",
    title: "语音起录不能串行等待权限",
    description: "避免丢字",
    content: "按下快捷键立即开麦进入 4s 预滚缓冲并缓存权限结果。",
    relatedPaths: ["src/hooks/useComposerSpeechDictation.ts"],
    tags: ["speech"],
    evidence: {},
    sourceSessionId: "s1",
    sourceEngine: "codex-rpc",
    sourceAttemptId: null,
    trust: "approved",
    revision: 1,
    dedupeKey: "k1",
    helpfulCount: 2,
    harmfulCount: 0,
    hitCount: 2,
    lastHitAt: null,
    promotedRuleProposalId: null,
    expiresAt: null,
    deletedAt: null,
    createdAt: 1,
    updatedAt: 1,
  },
};

describe("skillCatalogPrompt", () => {
  test("formats experience block with repository-first disclaimer", () => {
    const block = buildExperienceMemoryPromptBlock([sampleExp]);
    expect(block).toContain("与当前代码冲突时以仓库现状为准");
    expect(block).toContain("[避坑] 语音起录不能串行等待权限");
  });

  test("includes Level-1 skill catalog only for non-Claude engines", () => {
    const skills = [
      {
        skillId: "verify-speech",
        description: "语音链路类型检查与单测",
        relativePath: ".claude/skills/verify-speech/SKILL.md",
      },
    ];
    const claudeBlock = composeEvolvingHarnessPromptBlock({
      experiences: [sampleExp],
      skills,
      includeSkillCatalog: false,
    });
    expect(claudeBlock).toContain("[避坑]");
    expect(claudeBlock).not.toContain("verify-speech");

    const codexBlock = composeEvolvingHarnessPromptBlock({
      experiences: [sampleExp],
      skills,
      includeSkillCatalog: true,
    });
    expect(codexBlock).toContain("[避坑]");
    expect(codexBlock).toContain("verify-speech");
    expect(codexBlock).toContain(".claude/skills/verify-speech/SKILL.md");
  });

  test("returns null when empty", () => {
    expect(buildExperienceMemoryPromptBlock([])).toBeNull();
    expect(buildRepoSkillCatalogPromptBlock([])).toBeNull();
  });
});
