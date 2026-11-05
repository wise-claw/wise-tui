import { describe, expect, test } from "bun:test";
import { resolveAgentPanelContext } from "./agentRepositoryPanel";

describe("agent file and Git context", () => {
  test("uses the agent directory for a repository-bound agent", () => {
    expect(resolveAgentPanelContext({ agentId: "agent", repositoryId: 2, globalDirectory: { id: "agent", name: "个人空间", path: "/agent" } }))
      .toEqual({ kind: "repository", path: "/agent", name: "个人空间" });
  });
  test("keeps global agents scoped to their own workspace", () => {
    expect(resolveAgentPanelContext({ agentId: "agent", globalDirectory: { id: "agent", name: "个人空间", path: "/agent" } }))
      .toEqual({ kind: "global", path: "/agent", name: "个人空间" });
  });
  test("does not show another repository when a binding or workspace is missing", () => {
    expect(resolveAgentPanelContext({ agentId: "agent", repositoryId: 99, globalDirectory: null }))
      .toEqual({ kind: "repository", path: "", name: "" });
    expect(resolveAgentPanelContext({ agentId: "agent", globalDirectory: { id: "old", name: "旧空间", path: "/old" } }))
      .toEqual({ kind: "global", path: "", name: "" });
    expect(resolveAgentPanelContext({ agentId: null, globalDirectory: null })).toBeNull();
  });
});
