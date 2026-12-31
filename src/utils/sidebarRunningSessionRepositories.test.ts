import { describe, expect, test } from "bun:test";
import type { ClaudeSession } from "../types";
import { CODE_REVIEW_PROMPT_SIGNATURE } from "./codeReviewPromptSession";
import { CONVENTIONAL_COMMIT_PROMPT_HEAD } from "./conventionalCommitMessage";
import {
  collectRunningMultiRepoWorkspaceIds,
  collectRunningSessionRepositoryIds,
} from "./sidebarRunningSessionRepositories";

function makeSession(
  id: string,
  repositoryPath: string,
  status: ClaudeSession["status"],
  extra: Partial<ClaudeSession> = {},
): ClaudeSession {
  return {
    id,
    claudeSessionId: extra.claudeSessionId ?? `claude-${id}`,
    repositoryPath,
    repositoryName: extra.repositoryName ?? "repo",
    status,
    messages: [],
    createdAt: 1,
    ...extra,
  };
}

const REPOS = [
  { id: 1, path: "/repos/alpha" },
  { id: 2, path: "/repos/beta" },
  { id: 3, path: "/repos/gamma" },
  { id: 4, path: "/repos/delta" },
];

describe("sidebarRunningSessionRepositories", () => {
  test("collects repositories with UI running/connecting, registry, host PID, and main-session indicators", () => {
    const sessions: ClaudeSession[] = [
      makeSession("s1", "/repos/alpha", "running"),
      makeSession("s2", "/repos/beta/", "idle", { claudeSessionId: "reg-beta" }),
      makeSession("s3", "/repos/gamma", "idle", { claudeSessionId: "pid-gamma" }),
    ];

    const ids = collectRunningSessionRepositoryIds({
      repositories: REPOS,
      sessions,
      runningMainSessionByRepositoryId: { 4: true },
      claudeProcesses: [{ sessionId: "pid-gamma", pid: 1234, projectPath: "/repos/gamma" }],
      registryRunningClaudeSessionIds: new Set(["reg-beta"]),
    });

    expect([...ids].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });

  test("excludes side, utility, project root, group execution, and multi-repo sessions from single repos", () => {
    const sessions: ClaudeSession[] = [
      makeSession("side", "/repos/alpha", "running", { isSide: true }),
      makeSession("mrw", "/repos/alpha", "running", { multiRepoWorkspaceId: "ws-1" }),
      makeSession("grp", "/repos/alpha", "running", {
        groupExecution: { groupId: "g1", agentId: "a1" },
      }),
      makeSession("root", "/repos/alpha", "running", { repositoryName: "Project: workspace" }),
      makeSession("commit", "/repos/beta", "running", {
        messages: [
          {
            id: 1,
            role: "user",
            content: `${CONVENTIONAL_COMMIT_PROMPT_HEAD}\nfoo`,
            parts: [],
            timestamp: 1,
          },
        ],
      }),
      makeSession("review", "/repos/gamma", "running", {
        messages: [
          {
            id: 1,
            role: "user",
            content: `${CODE_REVIEW_PROMPT_SIGNATURE}\nreview`,
            parts: [],
            timestamp: 1,
          },
        ],
      }),
      makeSession("idle", "/repos/delta", "idle"),
    ];

    const ids = collectRunningSessionRepositoryIds({
      repositories: REPOS,
      sessions,
    });

    expect([...ids]).toEqual([]);
  });

  test("collectRunningMultiRepoWorkspaceIds finds multi-repo workspaces with running sessions", () => {
    const sessions: ClaudeSession[] = [
      makeSession("m1", "/repos/alpha", "running", { multiRepoWorkspaceId: "ws-running" }),
      makeSession("m2", "/repos/beta", "idle", { multiRepoWorkspaceId: "ws-idle" }),
      makeSession("m3", "/repos/gamma", "idle", {
        multiRepoWorkspaceId: "ws-reg",
        claudeSessionId: "reg-ws",
      }),
      makeSession("m4", "/repos/delta", "running", {
        multiRepoWorkspaceId: "ws-side",
        isSide: true,
      }),
    ];

    const ids = collectRunningMultiRepoWorkspaceIds({
      workspaces: [{ id: "ws-running" }, { id: "ws-idle" }, { id: "ws-reg" }, { id: "ws-side" }],
      sessions,
      registryRunningClaudeSessionIds: new Set(["reg-ws"]),
    });

    expect([...ids].sort()).toEqual(["ws-reg", "ws-running"]);
  });
});
