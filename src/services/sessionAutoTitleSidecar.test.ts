import { describe, expect, test } from "bun:test";
import type { ClaudeSession } from "../types";
import { publishClaudeSessions } from "../stores/claudeSessionsLiveStore";
import {
  selectSessionAutoTitlePayload,
  subscribeSessionAutoTitleSidecar,
} from "./sessionAutoTitleSidecar";

function makeSession(partial: Partial<ClaudeSession> & { id: string }): ClaudeSession {
  return {
    claudeSessionId: partial.id,
    repositoryPath: "/repo/wise-tui",
    repositoryName: "wise-tui",
    model: "sonnet",
    status: "running",
    messages: [],
    createdAt: 1,
    pendingPrompt: "",
    ...partial,
  };
}

describe("sessionAutoTitleSidecar", () => {
  test("selectSessionAutoTitlePayload extracts cleaned user prompt and first assistant reply", () => {
    const session = makeSession({
      id: "s-payload",
      messages: [
        {
          id: 1,
          role: "user",
          content: "通过桌面控制打开wps生成一个表格，将下述内容整理到表格中\n\n附图：@/tmp/a.png",
          timestamp: 1,
        },
        {
          id: 2,
          role: "assistant",
          content: "好的，我先打开 WPS 表格并整理内容。",
          timestamp: 2,
        },
      ],
    });
    expect(selectSessionAutoTitlePayload(session)).toEqual({
      userText: "通过桌面控制打开wps生成一个表格，将下述内容整理到表格中",
      assistantText: "好的，我先打开 WPS 表格并整理内容。",
    });
  });

  test("triggers once on running->completed and skips when manual title exists", async () => {
    const saved: Array<{ key: string; autoTitle: string }> = [];
    let calls = 0;
    const prefs = new Map<string, { title?: string; autoTitle?: string }>();

    const unsubscribe = subscribeSessionAutoTitleSidecar({
      ensureLoaded: async () => {},
      getPreference: (key) => prefs.get(key),
      generateTitle: async () => {
        calls += 1;
        return "WPS 桌面控制生成表格";
      },
      saveAutoTitle: async (key, autoTitle) => {
        prefs.set(key, { autoTitle });
        saved.push({ key, autoTitle });
      },
    });

    try {
      const running = makeSession({
        id: "s-auto-1",
        status: "running",
        messages: [
          { id: 1, role: "user", content: "通过桌面控制打开wps生成一个表格", timestamp: 1 },
        ],
      });
      publishClaudeSessions([running]);

      const completed = {
        ...running,
        status: "completed" as const,
        messages: [
          ...running.messages,
          { id: 2, role: "assistant" as const, content: "已打开 WPS 创建表格。", timestamp: 2 },
        ],
      };
      publishClaudeSessions([completed]);

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(calls).toBe(1);
      expect(saved).toHaveLength(1);
      expect(saved[0]!.autoTitle).toBe("WPS 桌面控制生成表格");

      // 再次运行完成后不再重复触发
      publishClaudeSessions([{ ...completed, status: "running" }]);
      publishClaudeSessions([{ ...completed, status: "completed" }]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(calls).toBe(1);
    } finally {
      unsubscribe();
      publishClaudeSessions([]);
    }
  });
});
