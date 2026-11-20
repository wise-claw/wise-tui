import { describe, expect, test } from "bun:test";
import {
  buildDistillationPrompt,
  parseAndValidateDistillationPayload,
} from "./harnessDistiller";
import { buildTrajectoryDigestFromSession } from "./trajectoryDigest";

describe("harnessDistiller schema gate", () => {
  test("parses fenced JSON, caps counts, and filters unsafe rule/skill targets", () => {
    const raw = [
      "```json",
      JSON.stringify({
        schemaVersion: 1,
        verdict: "success",
        worthDistilling: true,
        skipReason: null,
        experiences: [
          {
            kind: "pitfall",
            title: "语音起录禁止串行等待",
            description: "避免丢开头音频",
            content: "先开麦写 4s 预滚缓冲，并缓存麦克风权限。",
            relatedPaths: ["src/hooks/useComposerSpeechDictation.ts"],
            tags: ["speech"],
          },
          { kind: "strategy", title: "e2", description: "d2", content: "c2" },
          { kind: "fact", title: "e3", description: "d3", content: "c3" },
          { kind: "strategy", title: "e4_dropped", description: "d4", content: "c4" },
        ],
        skillDrafts: [
          {
            action: "create",
            skillId: "verify-speech",
            description: "验证语音链路",
            bodyMarkdown: "## 步骤\n1. bun test",
          },
          {
            action: "create",
            skillId: "../bad-escape",
            description: "should be dropped",
            bodyMarkdown: "x",
          },
        ],
        ruleProposals: [
          {
            targetRelPath: "src/App.tsx",
            operation: "append_section",
            proposedContent: "disallowed code file",
          },
        ],
      }),
      "```",
    ].join("\n");

    const res = parseAndValidateDistillationPayload(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.payload.experiences.length).toBe(3);
    expect(res.payload.skillDrafts.length).toBe(1);
    expect(res.payload.skillDrafts[0].skillId).toBe("verify-speech");
    expect(res.payload.ruleProposals.length).toBe(0);
  });

  test("rejects wrong schemaVersion or missing JSON", () => {
    expect(parseAndValidateDistillationPayload("not json at all").ok).toBe(false);
    expect(
      parseAndValidateDistillationPayload(JSON.stringify({ schemaVersion: 2, worthDistilling: false })).ok,
    ).toBe(false);
  });

  test("builds prompt including existing experience titles for dedupe", () => {
    const digest = buildTrajectoryDigestFromSession({
      session: {
        id: "s1",
        repositoryPath: "/repo",
        executionEngine: "codex-rpc",
        status: "completed",
        messages: [
          { id: 1, role: "user", content: "修语音", parts: [{ type: "text", text: "修语音" }], timestamp: 1 },
          { id: 2, role: "assistant", content: "已修复", parts: [{ type: "text", text: "已修复" }], timestamp: 2 },
        ],
      },
    });
    const prompt = buildDistillationPrompt({
      digest,
      existingTitles: ["已有策略 A"],
      allowRuleProposals: false,
    });
    expect(prompt).toContain("已有策略 A");
    expect(prompt).toContain("schemaVersion");
    expect(prompt).toContain("ruleProposals` 必须为空数组");
  });
});
