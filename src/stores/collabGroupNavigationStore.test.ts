import { afterEach, expect, test } from "bun:test";
import { closeRepositoryGroup, getGroupNavigationSnapshot, openGlobalAgent, openRepositoryAgent, openRepositoryGroup } from "./collabGroupNavigationStore";

afterEach(() => closeRepositoryGroup());

test("repository agent selection keeps repository and project context without leaking into other views", () => {
  openRepositoryAgent("agent", 42, "project");
  expect(getGroupNavigationSnapshot()).toMatchObject({ globalAgentId: "agent", agentRepositoryId: 42, agentProjectContext: "project" });
  openGlobalAgent("global");
  expect(getGroupNavigationSnapshot().globalAgentId).toBe("global");
  expect(getGroupNavigationSnapshot().agentRepositoryId).toBeUndefined();
  openRepositoryGroup("group");
  expect(getGroupNavigationSnapshot()).toMatchObject({ globalAgentId: null, groupId: "group" });
  expect(getGroupNavigationSnapshot().agentRepositoryId).toBeUndefined();
});
