import { describe, expect, test } from "bun:test";
import type { ClaudeSession, Repository } from "../types";
import type { CollabAgentSummary } from "../types/collaboration";
import { filterWorkspaceSidebarItems } from "./workspaceSidebarFilter";
import { sidebarSessionPreferenceKey } from "../stores/sidebarSessionPreferencesStore";

const makeRepo = (id: number, name: string, path: string, displayName?: string): Repository => ({
  id,
  name,
  displayName,
  path,
});

const makeSession = (
  id: string,
  repositoryPath: string,
  prompt: string,
  extra: Partial<ClaudeSession> = {},
): ClaudeSession => ({
  id,
  claudeSessionId: `claude-${id}`,
  repositoryPath,
  repositoryName: "repo",
  model: "",
  status: "idle",
  messages: [{ id: 1, role: "user", content: prompt, parts: [], timestamp: 1 }],
  createdAt: 1,
  pendingPrompt: "",
  ...extra,
});

const makeAgent = (id: string, name: string): CollabAgentSummary =>
  ({ id, name, scope: "global", status: "enabled" }) as CollabAgentSummary;

describe("workspaceSidebarFilter", () => {
  const repos = [
    makeRepo(1, "wise-tui", "/Users/sjl/github/wise-tui"),
    makeRepo(2, "ai-agent-platform", "/Users/sjl/github/ai-agent-platform"),
  ];
  const sessions = [
    makeSession("s1", "/Users/sjl/github/wise-tui", "优化侧边栏交互"),
    makeSession("s2", "/Users/sjl/github/wise-tui", "你好"),
    makeSession("s3", "/Users/sjl/github/ai-agent-platform", "排查网关超时"),
  ];
  const agents = [makeAgent("a1", "日报")];

  test("returns all items unchanged when query is blank", () => {
    const res = filterWorkspaceSidebarItems({
      query: "   ",
      repositories: repos,
      sessions,
      agents,
      sessionPreferences: {},
    });
    expect(res.active).toBe(false);
    expect(res.repositories).toHaveLength(2);
    expect(res.agents).toHaveLength(1);
    expect(res.autoExpandRepositoryIds.size).toBe(0);
  });

  test("matches repository by session preview and auto-expands that repository", () => {
    const res = filterWorkspaceSidebarItems({
      query: "网关超时",
      repositories: repos,
      sessions,
      agents,
      sessionPreferences: {},
    });
    expect(res.active).toBe(true);
    expect(res.repositories.map((r) => r.id)).toEqual([2]);
    expect(res.autoExpandRepositoryIds.has(2)).toBe(true);
    expect(res.matchedSessionsByRepoPath.get("/Users/sjl/github/ai-agent-platform")?.map((s) => s.id)).toEqual([
      "s3",
    ]);
    expect(res.agents).toHaveLength(0);
  });

  test("matches custom renamed session title from preferences", () => {
    const key = sidebarSessionPreferenceKey("/Users/sjl/github/wise-tui", sessions[1]!);
    const res = filterWorkspaceSidebarItems({
      query: "发版检查",
      repositories: repos,
      sessions,
      agents,
      sessionPreferences: { [key]: { title: "v2.0 发版检查" } },
    });
    expect(res.repositories.map((r) => r.id)).toEqual([1]);
    expect(res.matchedSessionsByRepoPath.get("/Users/sjl/github/wise-tui")?.map((s) => s.id)).toEqual(["s2"]);
  });

  test("matches global agents by name", () => {
    const res = filterWorkspaceSidebarItems({
      query: "日报",
      repositories: repos,
      sessions,
      agents,
      sessionPreferences: {},
    });
    expect(res.agents.map((a) => a.id)).toEqual(["a1"]);
    expect(res.repositories).toHaveLength(0);
  });
});
