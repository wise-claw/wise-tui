import { expect, mock, test } from "bun:test";
import type { ClaudeSession } from "../types";

let pinnedIds = new Set<string>();
mock.module("../stores/sidebarSessionPreferencesStore", () => ({
  getPinnedSidebarSessionIds: () => pinnedIds,
  useSidebarSessionPreferences: () => ({}),
  sidebarSessionPreferenceKey: (path: string, session: { id: string }) => JSON.stringify([path, session.id]),
  updateSidebarSessionPreference: async () => {},
  parseSidebarSessionPreferences: () => ({}),
}));
const { collectDisplayedWorkspaceSessionIds } = await import("./repositoryWorkspaceTree");

function makeSession(id: string, createdAt: number): ClaudeSession {
  return {
    id,
    repositoryPath: "/work/a",
    repositoryName: "repo",
    createdAt,
    status: "idle",
    messages: [{ id: `${id}-m`, role: "user", content: id, timestamp: createdAt }],
  } as ClaudeSession;
}

test("置顶会话超出默认行数也保留在展示集，未置顶仍按限额截取", () => {
  const sessions = [
    makeSession("newest", 300),
    makeSession("second", 200),
    makeSession("third", 100),
    makeSession("pinned-old", 50),
  ];
  pinnedIds = new Set(["pinned-old"]);
  expect([...collectDisplayedWorkspaceSessionIds(sessions, 2)].sort()).toEqual([
    "newest",
    "pinned-old",
    "second",
  ]);

  pinnedIds = new Set();
  expect([...collectDisplayedWorkspaceSessionIds(sessions, 2)].sort()).toEqual(["newest", "second"]);
});