import { describe, expect, test } from "bun:test";
import type { ClaudeSession, Repository } from "../types";
import type { MultiRepoWorkspace } from "../types/multiRepoWorkspace";
import {
  buildMultiRepoSyncSystemPromptBlock,
  buildMultiRepoWorkspaceSessionDisplayName,
  listMultiRepoWorkspaceSessions,
  multiRepoWorkspaceScopeFingerprint,
  parseMultiRepoWorkspaces,
  pruneMissingRepositoriesFromWorkspaces,
  resolveMultiRepoGitPanelEntries,
  resolveMultiRepoSessionEffectiveCwd,
  resolveMultiRepoWorkspaceAddDirs,
  resolveMultiRepoWorkspaceMembers,
  serializeMultiRepoWorkspaces,
  suggestMultiRepoWorkspaceName,
} from "./multiRepoWorkspace";
import { listWorkspaceSidebarHistorySessions } from "./repositoryWorkspaceTree";

function makeRepo(id: number, name: string, path: string, displayName?: string): Repository {
  return {
    id,
    name,
    path,
    displayName: displayName ?? null,
    repositoryType: "frontend",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

function makeSession(overrides: Partial<ClaudeSession> = {}): ClaudeSession {
  return {
    id: overrides.id ?? "sess-1",
    claudeSessionId: null,
    repositoryPath: overrides.repositoryPath ?? "/work/wise-tui",
    repositoryName: overrides.repositoryName ?? "wise-tui",
    model: "claude-sonnet-4-5",
    status: overrides.status ?? "idle",
    messages: [],
    createdAt: overrides.createdAt ?? 1000,
    pendingPrompt: "",
    ...overrides,
  };
}

describe("multiRepoWorkspace utils", () => {
  const repoA = makeRepo(1, "wise-tui", "/work/wise-tui");
  const repoB = makeRepo(2, "ai-agent-book", "/work/ai-agent-book");
  const repoC = makeRepo(3, "other-unadded-repo", "/work/other-unadded-repo");
  const allRepos = [repoA, repoB, repoC];

  const ws: MultiRepoWorkspace = {
    id: "mrw_1",
    name: "双仓联调",
    repositoryIds: [1, 2],
    createdAt: 100,
    updatedAt: 200,
  };

  test("parseMultiRepoWorkspaces validates and deduplicates persisted JSON", () => {
    const raw = JSON.stringify({
      version: 1,
      workspaces: [
        { id: "mrw_a", name: "  双仓  ", repositoryIds: [1, 2, 1, -3, "bad", 2], createdAt: 10, updatedAt: 20 },
        { id: "mrw_a", name: "重复ID忽略", repositoryIds: [3] },
        { id: "", name: "空ID忽略", repositoryIds: [1] },
        { id: "mrw_b", name: "   ", repositoryIds: [1] },
      ],
    });
    const parsed = parseMultiRepoWorkspaces(raw);
    expect(parsed).toEqual([
      {
        id: "mrw_a",
        name: "双仓",
        repositoryIds: [1, 2],
        createdAt: 10,
        updatedAt: 20,
      },
    ]);
    expect(parseMultiRepoWorkspaces(serializeMultiRepoWorkspaces(parsed))).toEqual(parsed);
    expect(parseMultiRepoWorkspaces("not-json")).toEqual([]);
  });

  test("strictly resolves only added member repositories in order (excludes unadded siblings)", () => {
    const members = resolveMultiRepoWorkspaceMembers(ws, allRepos);
    expect(members.map((r) => r.id)).toEqual([1, 2]);
    expect(members.some((r) => r.id === 3)).toBe(false);

    const gitEntries = resolveMultiRepoGitPanelEntries(ws, allRepos);
    expect(gitEntries.map((e) => e.path)).toEqual(["/work/wise-tui", "/work/ai-agent-book"]);
  });

  test("resolves effective cwd and addDirs dynamically when repositories are adjusted", () => {
    // 初始状态：repoA 为 cwd，repoB 走 --add-dir
    expect(resolveMultiRepoSessionEffectiveCwd(ws, allRepos, "/work/wise-tui")).toBe("/work/wise-tui");
    expect(resolveMultiRepoWorkspaceAddDirs(ws, allRepos, "/work/wise-tui")).toEqual([
      "/work/ai-agent-book",
    ]);

    // 调整增加 repoC：addDirs 自动增加 repoC
    const expandedWs: MultiRepoWorkspace = { ...ws, repositoryIds: [1, 2, 3] };
    expect(resolveMultiRepoWorkspaceAddDirs(expandedWs, allRepos, "/work/wise-tui")).toEqual([
      "/work/ai-agent-book",
      "/work/other-unadded-repo",
    ]);

    // 调整移出原主目录 repoA：effectiveCwd 自动切换到 repoB，addDirs 仅剩 repoC
    const narrowedWs: MultiRepoWorkspace = { ...ws, repositoryIds: [2, 3] };
    const nextCwd = resolveMultiRepoSessionEffectiveCwd(narrowedWs, allRepos, "/work/wise-tui");
    expect(nextCwd).toBe("/work/ai-agent-book");
    expect(resolveMultiRepoWorkspaceAddDirs(narrowedWs, allRepos, nextCwd)).toEqual([
      "/work/other-unadded-repo",
    ]);
  });

  test("builds strict multi-repo scope system prompt listing only added repos", () => {
    const members = resolveMultiRepoWorkspaceMembers(ws, allRepos);
    const block = buildMultiRepoSyncSystemPromptBlock(ws, members, "/work/wise-tui");
    expect(block).toContain('name="双仓联调"');
    expect(block).toContain('count="2"');
    expect(block).toContain("/work/wise-tui");
    expect(block).toContain("/work/ai-agent-book");
    expect(block).not.toContain("/work/other-unadded-repo");
    expect(block).toContain("严格限定作用范围");
  });

  test("scope fingerprint changes when member repositories are added, removed, or reordered", () => {
    const fp1 = multiRepoWorkspaceScopeFingerprint(ws, allRepos);
    const fp2 = multiRepoWorkspaceScopeFingerprint({ ...ws, repositoryIds: [1, 2, 3] }, allRepos);
    const fp3 = multiRepoWorkspaceScopeFingerprint({ ...ws, repositoryIds: [2, 1] }, allRepos);
    expect(fp1).not.toBe(fp2);
    expect(fp1).not.toBe(fp3);
  });

  test("isolates multi-repo sessions from single-repo history and sorts running first", () => {
    const single = makeSession({ id: "single", repositoryPath: "/work/wise-tui", createdAt: 5000 });
    const mrwIdle = makeSession({
      id: "mrw-idle",
      repositoryPath: "/work/wise-tui",
      repositoryName: buildMultiRepoWorkspaceSessionDisplayName(ws),
      multiRepoWorkspaceId: "mrw_1",
      createdAt: 4000,
    });
    const mrwRunning = makeSession({
      id: "mrw-running",
      repositoryPath: "/work/wise-tui",
      repositoryName: buildMultiRepoWorkspaceSessionDisplayName(ws),
      multiRepoWorkspaceId: "mrw_1",
      status: "running",
      createdAt: 1000,
    });

    const singleList = listWorkspaceSidebarHistorySessions([single, mrwIdle, mrwRunning], "/work/wise-tui");
    expect(singleList.map((s) => s.id)).toEqual(["single"]);

    const mrwList = listMultiRepoWorkspaceSessions([single, mrwIdle, mrwRunning], "mrw_1");
    expect(mrwList.map((s) => s.id)).toEqual(["mrw-running", "mrw-idle"]);
  });

  test("suggests concise names and prunes deleted repositories", () => {
    expect(suggestMultiRepoWorkspaceName([repoA, repoB])).toBe("wise-tui + ai-agent-book");
    expect(suggestMultiRepoWorkspaceName([repoA, repoB, repoC])).toBe("wise-tui + ai-agent-book 等 3 仓");

    const { workspaces: pruned, changed } = pruneMissingRepositoriesFromWorkspaces(
      [ws],
      new Set([1]),
    );
    expect(changed).toBe(true);
    expect(pruned[0]?.repositoryIds).toEqual([1]);
  });
});
