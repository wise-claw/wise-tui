import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ClaudeMessage, ClaudeSession, PendingExecutionTask } from "../types";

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

const enqueued: Array<{
  sessionId: string;
  repositoryPath: string;
  tasks: PendingExecutionTask[];
}> = [];
const executed: Array<{ sessionId: string; prompt: string }> = [];

const { useWiseHudBridge } = await import("./useWiseHudBridge");
const {
  resetPendingTaskQueueExternalEnqueueForTests,
  setPendingTaskQueueExternalEnqueueStorageForTests,
} = await import("../services/pendingTaskQueueExternalEnqueue");
const { publishClaudeSessions } = await import("../stores/claudeSessionsLiveStore");
const { setWiseHudModeActive } = await import("../stores/wiseHudModeStore");
const {
  WISE_HUD_ACTIVE_EVENT,
  WISE_HUD_SET_DETAILS_OPEN_EVENT,
  WISE_HUD_STATE_EVENT,
  WISE_HUD_SUBMIT_EVENT,
  WISE_HUD_SUBMIT_RESULT_EVENT,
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

function Probe({
  sessions,
  executeSession,
}: {
  sessions: ClaudeSession[];
  executeSession?: (sessionId: string, prompt: string) => boolean;
}) {
  useWiseHudBridge({
    sessions,
    activeSessionId: "session-1",
    repositories: [],
    employees: [],
    executeSession: executeSession ?? (() => true),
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

describe("useWiseHudBridge submit queueing", () => {
  let renderer: ReactTestRenderer | null = null;

  beforeEach(() => {
    handlers.clear();
    emitted.length = 0;
    enqueued.length = 0;
    executed.length = 0;
    setWiseHudModeActive(false);
    resetPendingTaskQueueExternalEnqueueForTests();
    setPendingTaskQueueExternalEnqueueStorageForTests({
      read: async () => [],
      write: async (sessionId, repositoryPath, tasks) => {
        enqueued.push({ sessionId, repositoryPath, tasks });
        return true;
      },
    });
  });

  afterEach(() => {
    renderer?.unmount();
    renderer = null;
    setWiseHudModeActive(false);
    resetPendingTaskQueueExternalEnqueueForTests();
  });

  function recordExecute(sessionId: string, prompt: string): boolean {
    executed.push({ sessionId, prompt });
    return true;
  }

  test("enqueues the HUD message instead of dropping it while the session runs", async () => {
    const running = makeSession([], "running");
    publishClaudeSessions([running]);
    await act(async () => {
      renderer = create(<Probe sessions={[running]} executeSession={recordExecute} />);
    });
    await flush(120);

    handlers.get(WISE_HUD_SUBMIT_EVENT)?.({
      payload: { text: "接着改一下", sessionId: "session-1" },
    });
    await flush(20);

    expect(executed).toEqual([]);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.sessionId).toBe("session-1");
    expect(enqueued[0]?.repositoryPath).toBe("/repo");
    expect(enqueued[0]?.tasks.map((task) => task.promptText)).toEqual(["接着改一下"]);
    expect(enqueued[0]?.tasks[0]?.targetType).toBe("main");
    expect(enqueued[0]?.tasks[0]?.executorLabel).toBe("主会话");
    const result = emitted.find((item) => item.event === WISE_HUD_SUBMIT_RESULT_EVENT);
    expect(result?.payload).toEqual({ sessionId: "session-1", queued: true });
  });

  test("still executes directly when the session is idle", async () => {
    const idle = makeSession([], "idle");
    publishClaudeSessions([idle]);
    await act(async () => {
      renderer = create(<Probe sessions={[idle]} executeSession={recordExecute} />);
    });
    await flush(120);

    handlers.get(WISE_HUD_SUBMIT_EVENT)?.({
      payload: { text: "跑一下测试", sessionId: "session-1" },
    });
    await flush(20);

    expect(executed).toEqual([{ sessionId: "session-1", prompt: "跑一下测试" }]);
    expect(enqueued).toEqual([]);
  });

  test("enqueues when executeSession refuses because the session just became busy", async () => {
    const idle = makeSession([], "idle");
    publishClaudeSessions([idle]);
    await act(async () => {
      renderer = create(
        <Probe
          sessions={[idle]}
          executeSession={(sessionId, prompt) => {
            executed.push({ sessionId, prompt });
            publishClaudeSessions([makeSession([], "running")]);
            return false;
          }}
        />,
      );
    });
    await flush(120);

    handlers.get(WISE_HUD_SUBMIT_EVENT)?.({
      payload: { text: "刚好赶上", sessionId: "session-1" },
    });
    await flush(20);

    expect(executed).toHaveLength(1);
    expect(enqueued.flatMap((item) => item.tasks.map((task) => task.promptText))).toEqual([
      "刚好赶上",
    ]);
  });
});
