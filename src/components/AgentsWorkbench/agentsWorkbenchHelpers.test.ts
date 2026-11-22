import { describe, expect, test } from "bun:test";
import type { Repository } from "../../types";
import type { CollabAgentSummary } from "../../types/collaboration";
import { filterCollabAgents, summarizeCollabAgents } from "./agentsWorkbenchHelpers";

const repos: Repository[] = [
  { id: 1, name: "wise-tui", path: "/repo/wise-tui", repositoryType: "frontend", createdAt: "", updatedAt: "" },
  { id: 2, name: "backend-api", path: "/repo/backend-api", repositoryType: "backend", createdAt: "", updatedAt: "" },
];

const sampleAgents: CollabAgentSummary[] = [
  {
    id: "a1",
    name: "日报助手",
    description: "每天汇总提交并生成日报",
    scope: "global",
    status: "enabled",
    engineId: "claude",
    defaultMode: "execute",
    activeRevision: 1,
    bindings: [],
  } as unknown as CollabAgentSummary,
  {
    id: "a2",
    name: "前端审查员",
    description: "负责前端代码审查",
    scope: "repository",
    status: "disabled",
    engineId: "codex-rpc",
    defaultMode: "review",
    activeRevision: 1,
    bindings: [{ repositoryId: 1, status: "active" }],
  } as unknown as CollabAgentSummary,
  {
    id: "a3",
    name: "旧版机器人",
    description: "已废弃",
    scope: "repository",
    status: "archived",
    engineId: "claude",
    defaultMode: "execute",
    activeRevision: 1,
    bindings: [{ repositoryId: 2, status: "active" }],
  } as unknown as CollabAgentSummary,
];

describe("agentsWorkbenchHelpers", () => {
  test("summarizes agent counts across scopes and statuses", () => {
    expect(summarizeCollabAgents(sampleAgents)).toEqual({
      total: 3,
      enabled: 1,
      globalCount: 1,
      repoCount: 2,
      archived: 1,
    });
  });

  test("filters by scope, status, and keyword including bound repository name", () => {
    expect(
      filterCollabAgents(sampleAgents, { query: "", scope: "all", status: "all" }, repos).map((a) => a.id),
    ).toEqual(["a1", "a2"]);

    expect(
      filterCollabAgents(sampleAgents, { query: "", scope: "all", status: "archived" }, repos).map((a) => a.id),
    ).toEqual(["a3"]);

    expect(
      filterCollabAgents(sampleAgents, { query: "wise-tui", scope: "repository", status: "all" }, repos).map(
        (a) => a.id,
      ),
    ).toEqual(["a2"]);

    expect(
      filterCollabAgents(sampleAgents, { query: "日报", scope: "global", status: "enabled" }, repos).map(
        (a) => a.id,
      ),
    ).toEqual(["a1"]);
  });
});
