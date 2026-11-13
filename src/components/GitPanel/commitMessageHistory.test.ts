import { beforeEach, describe, expect, mock, test } from "bun:test";

const settings = new Map<string, unknown>();

mock.module("../../services/appSettingsStore", () => ({
  getAppSettingJson: async (key: string) => settings.get(key) ?? null,
  setAppSettingJson: async (key: string, payload: unknown) => {
    settings.set(key, payload);
  },
}));

import {
  MAX_COMMIT_MESSAGE_HISTORY,
  commitMessageArrowShortcut,
  commitMessageHistoryKey,
  loadCommitMessageHistory,
  navigateCommitMessageHistory,
  recordCommitMessage,
  seedCommitMessageHistory,
} from "./commitMessageHistory";

describe("commit message history", () => {
  beforeEach(() => {
    settings.clear();
  });

  test("navigates up to latest, older, then back down to the saved draft", () => {
    const history = ["newest", "older"];
    const first = navigateCommitMessageHistory("up", "", -1, history);
    expect(first).toEqual({ message: "newest", index: 0, savedDraft: "" });

    const second = navigateCommitMessageHistory("up", first.message, first.index, history);
    expect(second).toEqual({ message: "older", index: 1, savedDraft: null });

    const third = navigateCommitMessageHistory("up", second.message, second.index, history);
    expect(third).toEqual({ message: "older", index: 1, savedDraft: null });

    const back = navigateCommitMessageHistory("down", third.message, third.index, history);
    expect(back).toEqual({ message: "newest", index: 0, savedDraft: null });

    const draft = navigateCommitMessageHistory("down", back.message, back.index, history, "");
    expect(draft).toEqual({ message: "", index: -1, savedDraft: null });
  });

  test("keeps the current draft when there is no history", () => {
    expect(navigateCommitMessageHistory("up", "draft", -1, [])).toEqual({
      message: "draft",
      index: -1,
      savedDraft: null,
    });
  });

  test("records per repository with dedupe and a bounded length", async () => {
    const repo = "/tmp/repo/";
    await recordCommitMessage(repo, "feat: first");
    const next = await recordCommitMessage(repo, "feat: first", ["feat: first"]);
    expect(next).toEqual(["feat: first"]);

    const history = Array.from({ length: MAX_COMMIT_MESSAGE_HISTORY }, (_, i) => `commit ${i}`);
    const bounded = await recordCommitMessage(repo, "newest", history);
    expect(bounded[0]).toBe("newest");
    expect(bounded).toHaveLength(MAX_COMMIT_MESSAGE_HISTORY);

    expect(await loadCommitMessageHistory("/tmp/repo")).toEqual(bounded);
    expect(commitMessageHistoryKey(repo)).toBe(commitMessageHistoryKey("/tmp/repo"));
    expect(await loadCommitMessageHistory("/tmp/other")).toEqual([]);
  });

  test("only treats bare arrow keys as history shortcuts", () => {
    const base = { key: "ArrowUp", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false };
    expect(commitMessageArrowShortcut(base)).toBe("up");
    expect(commitMessageArrowShortcut({ ...base, shiftKey: true })).toBeNull();
    expect(commitMessageArrowShortcut({ ...base, isComposing: true })).toBeNull();
  });

  test("seeds history from recent commit summaries", async () => {
    const repo = "/tmp/seeded";
    const seeded = await seedCommitMessageHistory(repo, ["feat: latest", "fix: older", "feat: latest"]);
    expect(seeded).toEqual(["feat: latest", "fix: older"]);
    expect(await loadCommitMessageHistory(repo)).toEqual(seeded);
    expect(await seedCommitMessageHistory(repo, [])).toEqual([]);
  });
});
