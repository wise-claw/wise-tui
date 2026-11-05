import { describe, expect, test } from "bun:test";
import type { CollabAgentSummary, CollabAgentBinding } from "../../../types/collaboration";
import { repositoryAgentRows } from "./CollabRepositoryAgentsModal";

const binding = (repositoryId: number, projectId = "project"): CollabAgentBinding => ({ repositoryId, projectId, status: "active" } as CollabAgentBinding);
const agent = (id: string, scope: "global" | "repository", bindings: CollabAgentBinding[] = [], status = "enabled"): CollabAgentSummary => ({ id, scope, status, bindings } as CollabAgentSummary);

describe("repository agent selection", () => {
  test("lists current bindings and offers only other repository agents", () => {
    const result = repositoryAgentRows([
      agent("bound", "repository", [binding(1)]),
      agent("other", "repository", [binding(2)]),
      agent("global", "global"),
      agent("archived", "repository", [], "archived"),
    ], { projectId: "project", repositoryId: 1 });
    expect(result.rows.map(row => row.agent.id)).toEqual(["bound"]);
    expect(result.bindable.map(item => item.id)).toEqual(["other"]);
  });
  test("matches the selected project when a repository belongs to multiple projects", () => {
    const result = repositoryAgentRows([agent("a", "repository", [binding(1, "other")])], { projectId: "project", repositoryId: 1 });
    expect(result.rows).toHaveLength(0);
    expect(result.bindable.map(item => item.id)).toEqual(["a"]);
  });
});
