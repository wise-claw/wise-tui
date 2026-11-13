import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ClaudeMessage, ClaudeSession } from "../types";

type EventHandler = (event: { payload: unknown }) => void;

const handlers = new Map<string, EventHandler>();
const emitted: Array<{ event: string; payload: unknown }> = [];

mock.module("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: EventHandler) => {
    handlers.set(event, handler);
    return () => {
      handlers.delete(event);
    };
  },
  emit: async (event: string, payload: unknown) => {
    emitted.push({ event, payload });
  },
}));

mock.module("../services/wiseHud", () => ({
  wiseHudExit: async () => {},
  wiseHudIsActive: async () => true,
}));

mock.module("../services/mainWindow", () => ({
  isCurrentPrimaryMainWorkspaceWindowSync: () => true,
}));

mock.module("../services/globalScreenshotHotkey", () => ({
  restoreComposerFocusAfterHudExit: () => {},
}));

mock.module("../services/sessionCompletionNotifications", () => ({
  subscribeSessionCompletionNotifications: () => () => {},
}));

mock.module("../stores/assistantsStore", () => ({
  getAssistantsSnapshot: () => [],
}));

mock.module("../stores/repositoryRunCommandRuntimeStore", () => ({
  getRepositoryRunCommandState: () => ({ status: "idle" }),
  subscribeRepositoryRunCommandRuntimeForRepository: () => () => {},
  toggleRepositoryRunCommand: async () => {},
}));

mock.module("../stores/repositoryRunCommandModalStore", () => ({
  openRepositoryRunCommandModal: () => {},
}));

const { useWiseHudBridge } = await import("./useWiseHudBridge");
const { publishClaudeSessions } = await import("../stores/claudeSessionsLiveStore");
const { setWiseHudModeActive } = await import("../stores/wiseHudModeStore");
const {
  WISE_HUD_ACTIVE_EVENT,
  WISE_HUD_SET_DETAILS_OPEN_EVENT,
  WISE_HUD_STATE_EVENT,
} = await import("../utils/wiseHudSnapshot");

function textMessage(id: number, text: string): ClaudeMessage {
  return {
    id,
    role: "assistant",
    content: text,
    parts: [{ type: "text", text }],
    timestamp: id,
  };
}

function makeSession(messages: ClaudeMessage[], status: ClaudeSession["status"] = "running"): ClaudeSession {
  return {
    id: "session-1",
    claudeSessionId: null,
    repositoryPath: "/repo",
    repositoryName: "repo",
    model: "model",
    status,
    messages,
    createdAt: 0,
    pendingPrompt: "",
  };
}

function Probe({ sessions }: { sessions: ClaudeSession[] }) {
  useWiseHudBridge({
    sessions,
    activeSessionId: "session-1",
    repositories: [],
    employees: [],
    executeSession: () => true,
    cancelSession: () => {},
    selectRepository: () => {},
    selectSession: () => {},
    createNewSession: () => {},
    setExecutionEngine: () => {},
    setModel: () => {},
    activateAssistant: () => {},
    openBuiltinAssistant: () => {},
    addFloatingRepositoryFromPath: () => {},
  });
  return null;
}

function latestHudSnapshot(): { messages: ClaudeMessage[] } | null {
  for (let i = emitted.length - 1; i >= 0; i -= 1) {
    const item = emitted[i]!;
    if (item.event === WISE_HUD_STATE_EVENT) {
      return item.payload as { messages: ClaudeMessage[] };
    }
  }
  return null;
}

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe("useWiseHudBridge live details", () => {
  let renderer: ReactTestRenderer | null = null;

  beforeEach(() => {
    handlers.clear();
    emitted.length = 0;
    setWiseHudModeActive(false);
    publishClaudeSessions([makeSession([])]);
  });

  afterEach(() => {
    renderer?.unmount();
    renderer = null;
    setWiseHudModeActive(false);
  });

  test("republishes HUD snapshot while details stay open during streaming", async () => {
    await act(async () => {
      renderer = create(<Probe sessions={[makeSession([])]} />);
    });
    // 等待事件监听注册完成与初始快照落定。
    await flush(120);

    handlers.get(WISE_HUD_ACTIVE_EVENT)?.({ payload: { active: true } });
    handlers.get(WISE_HUD_SET_DETAILS_OPEN_EVENT)?.({ payload: { open: true } });
    await flush(20);
    emitted.length = 0;

    publishClaudeSessions([makeSession([textMessage(1, "第一条")])]);
    await flush(140);
    expect(latestHudSnapshot()?.messages.map((msg) => msg.content)).toEqual(["第一条"]);

    publishClaudeSessions([
      makeSession([textMessage(1, "第一条"), textMessage(2, "流式新增")]),
    ]);
    await flush(140);
    expect(latestHudSnapshot()?.messages.map((msg) => msg.content)).toEqual([
      "第一条",
      "流式新增",
    ]);
  });
});
