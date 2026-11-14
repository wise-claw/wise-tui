import { describe, expect, test } from "bun:test";
import type { CollabAgentConfig } from "../../types/collaboration";
import {
  applyAgentDraftPatch,
  applyAgentDraftToConfig,
  buildAgentDraftPrompt,
  describeAgentDraftChanges,
  emptyAgentDraft,
  inferAgentDraftFromChat,
  normalizeAgentDraftPatch,
  parseAgentDraftModelReply,
  pruneAgentDraftPatch,
  requestAgentDraftPatch,
  type AgentDraftCandidates,
} from "./agentDraftChat";

const candidates: AgentDraftCandidates = {
  skills: [
    { id: "code-review", label: "代码评审", sourcePath: "/skills/code-review" },
    { id: "test-runner", label: "测试执行", sourcePath: "/skills/test-runner" },
  ],
  mcps: [{ serverId: "mcp-jira", label: "Jira" }],
  knowledge: [{ resourceId: "res-doc", label: "接口规范", latestVersion: 3 }],
  engines: ["claude", "codex-rpc", "cursor"],
};

function baseConfig(): CollabAgentConfig {
  return {
    scope: "global",
    soulMd: "",
    agentsMd: "",
    knowledgeRefs: [],
    memoryPolicy: { enabled: true, autoSaveVerified: true, maxItems: 20 },
    skillBindings: [],
    mcpBindings: [],
    engineId: "claude",
    model: null,
    delegationPolicy: { allowedExecutorAgentIds: ["agent-ops"] },
    runPolicy: {
      defaultMode: "execute",
      maxConcurrentAttempts: 2,
      repairRoundBudget: 3,
      executionAttemptBudget: 3,
      budgetMs: null,
      isolation: "strict",
      acceptancePolicy: "manual",
    },
    templateId: "tpl-1",
    templateHash: "hash-1",
  };
}

describe("agent draft patch normalization", () => {
  test("drops unknown capability ids and keeps candidate ids", () => {
    const { patch, warnings } = normalizeAgentDraftPatch(
      {
        skillIds: ["code-review", "made-up"],
        mcpServerIds: ["mcp-jira", "nope"],
        knowledgeIds: ["res-doc"],
      },
      candidates,
    );
    expect(patch.skillIds).toEqual(["code-review"]);
    expect(patch.mcpServerIds).toEqual(["mcp-jira"]);
    expect(patch.knowledgeIds).toEqual(["res-doc"]);
    expect(warnings.length).toBe(2);
  });

  test("clamps run budgets and rejects unavailable engines", () => {
    const { patch, warnings } = normalizeAgentDraftPatch(
      {
        engineId: "qoder",
        run: { maxConcurrentAttempts: 99, executionAttemptBudget: 0, budgetMs: 30 },
        memory: { maxItems: 999 },
      },
      candidates,
    );
    expect(patch.engineId).toBeUndefined();
    expect(patch.run).toEqual({
      maxConcurrentAttempts: 8,
      executionAttemptBudget: 1,
      budgetMs: 30 * 60_000,
    });
    expect(patch.memory).toEqual({ maxItems: 50 });
    expect(warnings.some((w) => w.includes("qoder"))).toBe(true);
  });

  test("rejects invalid scopes and enums but keeps valid text", () => {
    const { patch } = normalizeAgentDraftPatch(
      {
        name: "  产品研发伙伴  ",
        scope: "team",
        run: { defaultMode: "yolo", isolation: "best_effort" },
      },
      candidates,
    );
    expect(patch.name).toBe("产品研发伙伴");
    expect(patch.scope).toBeUndefined();
    expect(patch.run).toEqual({ isolation: "best_effort" });
  });
});

describe("agent draft patch application", () => {
  test("merges nested policies without dropping untouched fields", () => {
    const draft = emptyAgentDraft();
    const next = applyAgentDraftPatch(draft, { run: { maxConcurrentAttempts: 4 }, memory: { enabled: false } });
    expect(next.run.maxConcurrentAttempts).toBe(4);
    expect(next.run.acceptancePolicy).toBe("manual");
    expect(next.memory.enabled).toBe(false);
    expect(next.memory.maxItems).toBe(20);
  });

  test("prunes no-op fields", () => {
    const draft = { ...emptyAgentDraft(), name: "小助手" };
    expect(pruneAgentDraftPatch(draft, { name: "小助手", engineId: "claude" })).toEqual({});
    expect(pruneAgentDraftPatch(draft, { name: "新名字" })).toEqual({ name: "新名字" });
  });

  test("describes array deltas and numeric policy changes in Chinese", () => {
    const before = { ...emptyAgentDraft(), skillIds: ["code-review"] };
    const after = applyAgentDraftPatch(before, { skillIds: ["test-runner"], run: { maxConcurrentAttempts: 5 } });
    const changes = describeAgentDraftChanges(before, after, (kind, id) =>
      kind === "skill" ? candidates.skills.find((s) => s.id === id)?.label : id,
    );
    const skill = changes.find((c) => c.key === "skillIds");
    expect(skill?.to).toContain("+测试执行");
    expect(skill?.to).toContain("-代码评审");
    expect(changes.find((c) => c.key === "run.maxConcurrentAttempts")).toEqual({
      key: "run.maxConcurrentAttempts",
      label: "并发上限",
      from: "2",
      to: "5",
    });
  });
});

describe("model reply parsing", () => {
  test("parses fenced json with reply and draft", () => {
    const raw = '```json\n{"reply":"已设置名称","draft":{"name":"代码评审官","skillIds":["code-review"]}}\n```';
    const parsed = parseAgentDraftModelReply(raw, candidates);
    expect(parsed.reply).toBe("已设置名称");
    expect(parsed.patch.name).toBe("代码评审官");
    expect(parsed.patch.skillIds).toEqual(["code-review"]);
  });

  test("throws when the reply carries no json object", () => {
    expect(() => parseAgentDraftModelReply("抱歉，我无法完成", candidates)).toThrow();
  });
});

describe("local rule parsing", () => {
  test("extracts name, responsibility, engine and scope", () => {
    const draft = emptyAgentDraft("repository");
    const { patch } = inferAgentDraftFromChat(
      "帮我创建一个叫代码评审官的智能体，负责审查提交质量，用 cursor，全局运行",
      { draft, candidates },
    );
    expect(patch.name).toBe("代码评审官");
    expect(patch.description).toContain("审查提交质量");
    expect(patch.engineId).toBe("cursor");
    expect(patch.scope).toBe("global");
    expect(patch.soulMd).toContain("代码评审官");
  });

  test("adds and removes candidate skills by label, respecting negation", () => {
    const draft = { ...emptyAgentDraft(), skillIds: ["code-review"] };
    const added = inferAgentDraftFromChat("再加上测试执行技能", { draft, candidates });
    expect(added.patch.skillIds).toEqual(["code-review", "test-runner"]);
    const removed = inferAgentDraftFromChat("不要代码评审技能了", {
      draft,
      candidates,
    });
    expect(removed.patch.skillIds).toEqual([]);
  });

  test("reads run budgets, acceptance and memory switches", () => {
    const { patch } = inferAgentDraftFromChat(
      "并发上限改成 4，执行次数 5 次，预算 45 分钟，改成机器验收，关闭记忆",
      { draft: emptyAgentDraft(), candidates },
    );
    expect(patch.run).toEqual({
      maxConcurrentAttempts: 4,
      executionAttemptBudget: 5,
      budgetMs: 45 * 60_000,
      acceptancePolicy: "machine",
    });
    expect(patch.memory).toEqual({ enabled: false });
  });

  test("asks for clarification when nothing can be applied", () => {
    const result = inferAgentDraftFromChat("你好", { draft: emptyAgentDraft(), candidates });
    expect(result.patch).toEqual({});
    expect(result.reply).toContain("没有识别到");
  });

  test("merges mcp and knowledge references from candidate labels", () => {
    const { patch } = inferAgentDraftFromChat("接入 Jira，订阅接口规范", {
      draft: emptyAgentDraft(),
      candidates,
    });
    expect(patch.mcpServerIds).toEqual(["mcp-jira"]);
    expect(patch.knowledgeIds).toEqual(["res-doc"]);
  });
});

describe("conversation turn orchestration", () => {
  test("uses the model result when the quick runner returns valid json", async () => {
    const result = await requestAgentDraftPatch(
      {
        message: "改名叫交付官",
        draft: emptyAgentDraft(),
        candidates,
        projectPath: "/tmp/wise",
      },
      {
        runQuick: async () => '{"reply":"已改名","draft":{"name":"交付官"}}',
      },
    );
    expect(result.source).toBe("model");
    expect(result.patch.name).toBe("交付官");
    expect(result.changes).toEqual([{ key: "name", label: "名称", from: "未命名", to: "交付官" }]);
  });

  test("falls back to local rules with a warning when the model call fails", async () => {
    const result = await requestAgentDraftPatch(
      {
        message: "叫交付官，负责交付验收",
        draft: emptyAgentDraft(),
        candidates,
        projectPath: "/tmp/wise",
      },
      {
        runQuick: async () => {
          throw new Error("Claude 调用超时");
        },
      },
    );
    expect(result.source).toBe("rules");
    expect(result.warnings[0]).toContain("本地规则");
    expect(result.patch.name).toBe("交付官");
  });

  test("never calls the model without a work directory", async () => {
    let called = false;
    const result = await requestAgentDraftPatch(
      { message: "叫交付官", draft: emptyAgentDraft(), candidates, projectPath: null },
      {
        runQuick: async () => {
          called = true;
          return "{}";
        },
      },
    );
    expect(called).toBe(false);
    expect(result.source).toBe("rules");
  });

  test("prompt carries candidates and forbids invented ids", () => {
    const prompt = buildAgentDraftPrompt({
      message: "接入 Jira",
      draft: emptyAgentDraft(),
      history: [{ role: "user", content: "做一个运维智能体" }],
      candidates,
    });
    expect(prompt).toContain("mcp-jira");
    expect(prompt).toContain("禁止编造");
    expect(prompt).toContain("做一个运维智能体");
  });
});

describe("draft to config projection", () => {
  test("keeps delegation policy and existing binding parameters", () => {
    const config = baseConfig();
    config.skillBindings = [
      {
        id: "code-review",
        label: "代码评审",
        sourcePath: "/skills/code-review",
        version: "1.2.0",
        required: true,
        repositoryIds: [7],
        params: { depth: "full" },
      },
    ];
    const draft = applyAgentDraftPatch(
      { ...emptyAgentDraft(), skillIds: ["code-review"] },
      {
        name: "评审官",
        skillIds: ["code-review", "test-runner"],
        mcpServerIds: ["mcp-jira"],
        knowledgeIds: ["res-doc"],
        run: { maxConcurrentAttempts: 3 },
      },
    );
    const next = applyAgentDraftToConfig(config, draft, candidates);
    expect(next.delegationPolicy.allowedExecutorAgentIds).toEqual(["agent-ops"]);
    expect(next.templateId).toBe("tpl-1");
    expect(next.skillBindings[0]).toEqual(config.skillBindings[0]);
    expect(next.skillBindings[1]).toMatchObject({ id: "test-runner", sourcePath: "/skills/test-runner" });
    expect(next.mcpBindings).toEqual([
      { serverId: "mcp-jira", label: "Jira", tools: [], credentialRef: null, required: false, sourcePath: null },
    ]);
    expect(next.knowledgeRefs).toEqual([{ resourceId: "res-doc", pinnedVersion: null, label: "接口规范" }]);
    expect(next.runPolicy.maxConcurrentAttempts).toBe(3);
    expect(next.runPolicy.acceptancePolicy).toBe("manual");
  });
});
