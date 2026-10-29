import { expect, test } from "bun:test";
import { attachGroupExecutionOwner, registerGroupExecutionSessions } from "./groupExecutionSessionsStore";
import { normalizePersistedSession, toPersistedTabsSessions } from "../services/tabsStore";
import { listWorkspaceSidebarHistorySessions } from "../utils/repositoryWorkspaceTree";
import type { ClaudeSession } from "../types";
import type { CollabAgentGroup } from "../types/collaboration";
const session: ClaudeSession = { id: "legacy-group-hidden", claudeSessionId: "legacy-group-hidden", repositoryPath: "/fixture/group-owner", repositoryName: "worker", model: "default", status: "running", messages: [], createdAt: 1, pendingPrompt: "" };
test("group runtime ownership hides old worker tabs and survives persistence", () => {
  registerGroupExecutionSessions([{ id: "owner-group", members: [{ agentId: "member", executionSessionIds: [session.id] }] }] as unknown as CollabAgentGroup[]);
  const owned = attachGroupExecutionOwner(session);
  expect(owned.isSide).toBe(true);
  expect(owned.groupExecution).toEqual({ groupId: "owner-group", agentId: "member" });
  expect(listWorkspaceSidebarHistorySessions([session], session.repositoryPath)).toEqual([]);
  const restored = normalizePersistedSession(toPersistedTabsSessions([owned])[0]);
  expect(restored.groupExecution).toEqual(owned.groupExecution);
  expect(restored.isSide).toBe(true);
});
