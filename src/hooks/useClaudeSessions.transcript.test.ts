import { describe, expect, mock, spyOn, test } from "bun:test";
import type { ClaudeSession, SessionExecutionEngine } from "../types";
import * as transcriptMemory from "../utils/sessionMessagesMemory";
import {
  applyDiskTranscriptTail,
  diskTranscriptLooksMidTurnTruncated,
  latestTurnHasInFlightToolUse,
  latestTurnHasVisibleAssistantContent,
  ONESHOT_DEFERRED_COMPLETE_FORCE_MS,
  reloadFullDiskTranscriptByKey,
  resolveDiskTranscriptCandidates,
  resolveDiskTranscriptKeyCandidates,
  resolveTerminalWorkerMessagesAfterDiskLoad,
  shouldDeferOneshotTurnComplete,
  shouldForceFinalizeDeferredOneshotComplete,
  shouldPreserveMemoryTranscriptOverDisk,
  shouldRequestDiskTranscriptHydration,
  shouldSkipFullDiskReloadForRunningSession,
  shouldUpgradeDiskTailToFullTranscript,
  transcriptHasDisplayUser,
} from "./useClaudeSessions.transcript";
import { sessionHasVisibleStreamProgress } from "./useClaudeSessions.helpers";

function terminalWorker(overrides: Partial<ClaudeSession> = {}): ClaudeSession {
  return {
    id: "wise-tab-1",
    claudeSessionId: "claude-1",
    repositoryPath: "/repo",
    repositoryName: "demo/员工:终端02",
    model: "sonnet",
    status: "cancelled",
    messages: [
      { role: "user", content: "你好", timestamp: 1 },
      {
        role: "system",
        content:
          "Claude 未成功完成本轮请求（未产出可见回复）。请检查 Hook 配置与 Claude CLI 权限。",
        timestamp: 2,
      },
    ],
    createdAt: 1,
    pendingPrompt: "",
    ...overrides,
  };
}

describe("latestTurnHasVisibleAssistantContent", () => {
  test("counts reasoning-only assistant output as visible progress", () => {
    expect(
      latestTurnHasVisibleAssistantContent([
        { role: "user", content: "你好", timestamp: 1 },
        {
          role: "assistant",
          content: "",
          timestamp: 2,
          parts: [{ type: "reasoning", text: "先查代码" }],
        },
      ]),
    ).toBe(true);
  });

  test("returns false when current turn has no assistant yet", () => {
    expect(latestTurnHasVisibleAssistantContent([{ role: "user", content: "你好", timestamp: 1 }])).toBe(
      false,
    );
  });
});

describe("shouldPreserveMemoryTranscriptOverDisk", () => {
  test("preserves running main session when memory has user bubble not yet on disk", () => {
    const session = terminalWorker({
      repositoryName: "demo",
      status: "running",
      messages: [
        { role: "user", content: "第一轮", timestamp: 1 },
        { role: "assistant", content: "回复", timestamp: 2 },
        { role: "user", content: "刚发送", timestamp: 3 },
      ],
    });
    expect(
      shouldPreserveMemoryTranscriptOverDisk(session, [
        { role: "user", content: "第一轮", timestamp: 1 },
        { role: "assistant", content: "回复", timestamp: 2 },
      ]),
    ).toBe(true);
  });

  test("allows reload when disk matches memory tail", () => {
    const session = terminalWorker({
      repositoryName: "demo",
      status: "running",
      messages: [
        { role: "user", content: "你好", timestamp: 1 },
        { role: "assistant", content: "你好！", timestamp: 2 },
      ],
    });
    expect(
      shouldPreserveMemoryTranscriptOverDisk(session, [
        { role: "user", content: "你好", timestamp: 1 },
        { role: "assistant", content: "你好！", timestamp: 2 },
      ]),
    ).toBe(false);
  });

  test("preserves idle session when disk tail lost the user echo", () => {
    const session = terminalWorker({
      repositoryName: "demo",
      status: "idle",
      messages: [
        { role: "user", content: "分析项目有哪些功能", timestamp: 1 },
        { role: "assistant", content: "完整回复", timestamp: 2 },
      ],
    });
    expect(
      shouldPreserveMemoryTranscriptOverDisk(session, [
        { role: "assistant", content: "）- 系统能力：macOS", timestamp: 9 },
      ]),
    ).toBe(true);
  });

  test("preserves idle session when disk tail starts mid-assistant even if a later user exists", () => {
    const session = terminalWorker({
      repositoryName: "demo",
      status: "idle",
      messages: [
        { role: "user", content: "第一轮", timestamp: 1 },
        { role: "assistant", content: "完整回复", timestamp: 2 },
        { role: "user", content: "第二轮", timestamp: 3 },
      ],
    });
    expect(
      shouldPreserveMemoryTranscriptOverDisk(session, [
        { role: "assistant", content: "）中段碎片", timestamp: 8 },
        { role: "user", content: "第二轮", timestamp: 9 },
      ]),
    ).toBe(true);
  });
});

describe("shouldUpgradeDiskTailToFullTranscript", () => {
  test("upgrades when user echo missing from saturated tail", () => {
    expect(
      shouldUpgradeDiskTailToFullTranscript({
        messages: [{ role: "assistant", content: "）中段", timestamp: 1 }],
        diskTranscriptPartial: true,
        linesLength: 320,
        tailLines: 320,
      }),
    ).toBe(true);
  });

  test("upgrades when saturated tail starts with assistant fragment", () => {
    expect(
      shouldUpgradeDiskTailToFullTranscript({
        messages: [
          { role: "assistant", content: "中段", timestamp: 1 },
          { role: "user", content: "下一轮", timestamp: 2 },
        ],
        diskTranscriptPartial: true,
        linesLength: 320,
        tailLines: 320,
      }),
    ).toBe(true);
  });

  test("does not upgrade complete short file that already includes user", () => {
    expect(
      shouldUpgradeDiskTailToFullTranscript({
        messages: [
          { role: "user", content: "你好", timestamp: 1 },
          { role: "assistant", content: "你好！", timestamp: 2 },
        ],
        diskTranscriptPartial: false,
        linesLength: 12,
        tailLines: 320,
      }),
    ).toBe(false);
  });

  test("transcript helpers detect display user and mid-turn truncation", () => {
    expect(transcriptHasDisplayUser([{ role: "assistant", content: "x", timestamp: 1 }])).toBe(
      false,
    );
    expect(
      transcriptHasDisplayUser([{ role: "user", content: "分析项目", timestamp: 1 }]),
    ).toBe(true);
    expect(
      diskTranscriptLooksMidTurnTruncated([
        { role: "assistant", content: "）碎片", timestamp: 1 },
        { role: "user", content: "下一轮", timestamp: 2 },
      ]),
    ).toBe(true);
    expect(
      diskTranscriptLooksMidTurnTruncated([
        { role: "user", content: "你好", timestamp: 1 },
        { role: "assistant", content: "你好！", timestamp: 2 },
      ]),
    ).toBe(false);
  });
});

describe("latestTurnHasInFlightToolUse", () => {
  test("detects tool_use without completed output", () => {
    expect(
      latestTurnHasInFlightToolUse([
        { role: "user", content: "查", timestamp: 1 },
        {
          role: "assistant",
          content: "",
          timestamp: 2,
          parts: [{ type: "tool_use", id: "t1", name: "grep", input: {}, status: "running" }],
        },
      ]),
    ).toBe(true);
  });
});

describe("shouldForceFinalizeDeferredOneshotComplete", () => {
  test("forces finalize after max defer window when reasoning exists", () => {
    expect(
      shouldForceFinalizeDeferredOneshotComplete(
        [
          { role: "user", content: "查", timestamp: 1 },
          {
            role: "assistant",
            content: "",
            timestamp: 2,
            parts: [{ type: "reasoning", text: "思考中" }],
          },
        ],
        ONESHOT_DEFERRED_COMPLETE_FORCE_MS,
      ),
    ).toBe(true);
  });
});

describe("sessionHasVisibleStreamProgress", () => {
  test("running session only checks current turn, not prior assistant bubbles", () => {
    const session = terminalWorker({
      repositoryName: "demo",
      status: "running",
      messages: [
        { role: "user", content: "第一轮", timestamp: 1 },
        { role: "assistant", content: "旧回复", timestamp: 2 },
        { role: "user", content: "第二轮", timestamp: 3 },
      ],
    });
    expect(sessionHasVisibleStreamProgress(session)).toBe(false);
  });
});

describe("shouldDeferOneshotTurnComplete", () => {
  test("defers while tool_use is still in flight", () => {
    expect(
      shouldDeferOneshotTurnComplete(
        [
          { role: "user", content: "查", timestamp: 1 },
          {
            role: "assistant",
            content: "",
            timestamp: 2,
            parts: [{ type: "tool_use", id: "t1", name: "read", input: {} }],
          },
        ],
        true,
      ),
    ).toBe(true);
  });

  test("defers success complete when only reasoning is visible", () => {
    expect(
      shouldDeferOneshotTurnComplete(
        [
          { role: "user", content: "查一下", timestamp: 1 },
          {
            role: "assistant",
            content: "",
            timestamp: 2,
            parts: [{ type: "reasoning", text: "先 grep" }],
          },
        ],
        true,
      ),
    ).toBe(true);
  });

  test("defers stale cancel when reasoning already streamed", () => {
    expect(
      shouldDeferOneshotTurnComplete(
        [
          { role: "user", content: "查一下", timestamp: 1 },
          {
            role: "assistant",
            content: "",
            timestamp: 2,
            parts: [{ type: "reasoning", text: "先 grep" }],
          },
        ],
        false,
      ),
    ).toBe(true);
  });

  test("does not defer when completed tools exist without text", () => {
    expect(
      shouldDeferOneshotTurnComplete(
        [
          { role: "user", content: "查一下", timestamp: 1 },
          {
            role: "assistant",
            content: "",
            timestamp: 2,
            parts: [
              {
                type: "tool_use",
                id: "t1",
                name: "bash",
                input: {},
                status: "completed",
                output: "ok",
              },
            ],
          },
        ],
        true,
      ),
    ).toBe(false);
  });
});

describe("resolveTerminalWorkerMessagesAfterDiskLoad", () => {
  test("keeps multi-turn memory when disk only has current turn", () => {
    const session = terminalWorker({
      status: "completed",
      messages: [
        { role: "user", content: "第一轮", timestamp: 1 },
        {
          role: "assistant",
          content: "回复一",
          timestamp: 2,
          parts: [{ type: "text", text: "回复一" }],
        },
        { role: "user", content: "你好", timestamp: 3 },
      ],
    });
    const merged = resolveTerminalWorkerMessagesAfterDiskLoad(session, [
      { role: "user", content: "你好", timestamp: 3 },
      {
        role: "assistant",
        content: "你好！",
        timestamp: 4,
        parts: [{ type: "text", text: "你好！" }],
      },
    ]);
    expect(merged).toHaveLength(4);
    expect(merged?.[0]?.content).toBe("第一轮");
    expect(merged?.[2]?.content).toBe("你好");
    expect(merged?.[3]?.content).toBe("你好！");
    expect(merged?.[3]?.timestamp).toBe(4);
  });

  test("does not clobber multi-turn memory when disk lacks assistant", () => {
    const session = terminalWorker({
      messages: [
        { role: "user", content: "第一轮", timestamp: 1 },
        { role: "assistant", content: "回复一", timestamp: 2 },
        { role: "user", content: "你好", timestamp: 3 },
      ],
    });
    const merged = resolveTerminalWorkerMessagesAfterDiskLoad(session, [
      { role: "user", content: "你好", timestamp: 3 },
    ]);
    expect(merged).toBeNull();
  });

  test("does not replace in-memory assistant when disk transcript length differs", () => {
    const session = terminalWorker({
      status: "completed",
      messages: [
        { role: "user", content: "你好", timestamp: 1 },
        { role: "assistant", content: "你好！有什么我可以帮你的？", timestamp: 2 },
      ],
    });
    const merged = resolveTerminalWorkerMessagesAfterDiskLoad(session, [
      { role: "user", content: "旧内容", timestamp: 1 },
      { role: "assistant", content: "磁盘回复", timestamp: 2 },
      { role: "user", content: "追加", timestamp: 3 },
    ]);
    expect(merged).toBeNull();
  });
});

describe("reloadFullDiskTranscriptByKey terminal recovery", () => {
  test("does not clobber stream assistant that arrived during disk load", async () => {
    const session = terminalWorker({
      status: "running",
      messages: [{ role: "user", content: "你好", timestamp: 1 }],
    });
    let nextSessions: ClaudeSession[] = [session];
    let resolveLoad!: (lines: string[]) => void;
    const loadPromise = new Promise<string[]>((resolve) => {
      resolveLoad = resolve;
    });
    const reloadPromise = reloadFullDiskTranscriptByKey({
      sessionKey: "wise-tab-1",
      sessions: [session],
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "claude",
      loadSessionTranscriptLines: async () => loadPromise,
    });
    // await 期间流式已写入助手：合并必须对最新 row，禁止用启动快照抹掉增量。
    nextSessions = [
      {
        ...nextSessions[0]!,
        messages: [
          { role: "user", content: "你好", timestamp: 1 },
          {
            role: "assistant",
            content: "流式中",
            timestamp: 2,
            parts: [{ type: "text", text: "流式中" }],
          },
        ],
      },
    ];
    resolveLoad([
      JSON.stringify({ type: "user", message: { role: "user", content: "你好" } }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "磁盘回复" }] },
      }),
    ]);
    await reloadPromise;
    const recovered = nextSessions.find((item) => item.id === "wise-tab-1");
    expect(recovered?.messages.some((m) => m.role === "assistant" && String(m.content).includes("流式"))).toBe(
      true,
    );
    expect(recovered?.messages.some((m) => String(m.content).includes("磁盘回复"))).toBe(false);
  });

  test("does not clobber in-memory messages when disk lacks assistant", async () => {
    const sessions = [terminalWorker()];
    let nextSessions: ClaudeSession[] = sessions;
    await reloadFullDiskTranscriptByKey({
      sessionKey: "wise-tab-1",
      sessions,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "claude",
      loadSessionTranscriptLines: async () => [
        JSON.stringify({ type: "user", message: { role: "user", content: "旧内容" } }),
      ],
    });
    const recovered = nextSessions.find((item) => item.id === "wise-tab-1");
    expect(recovered?.messages).toHaveLength(2);
    expect(recovered?.messages[0]?.content).toBe("你好");
  });

  test("merges assistant into multi-turn memory instead of replacing history", async () => {
    const sessions = [
      terminalWorker({
        status: "running",
        messages: [
          { role: "user", content: "第一轮", timestamp: 1 },
          { role: "assistant", content: "回复一", timestamp: 2 },
          { role: "user", content: "你好", timestamp: 3 },
        ],
      }),
    ];
    let nextSessions: ClaudeSession[] = sessions;
    await reloadFullDiskTranscriptByKey({
      sessionKey: "wise-tab-1",
      sessions,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "claude",
      loadSessionTranscriptLines: async () => [
        JSON.stringify({ type: "user", message: { role: "user", content: "你好" } }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "你好！" }] },
        }),
      ],
    });
    const recovered = nextSessions.find((item) => item.id === "wise-tab-1");
    expect(recovered?.messages).toHaveLength(4);
    expect(recovered?.messages[0]?.content).toBe("第一轮");
    expect(recovered?.messages[3]?.content).toBe("你好！");
  });

  test("recovers cancelled terminal worker when disk transcript has assistant", async () => {
    const sessions = [terminalWorker()];
    let nextSessions: ClaudeSession[] = sessions;
    await reloadFullDiskTranscriptByKey({
      sessionKey: "wise-tab-1",
      sessions,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "claude",
      loadSessionTranscriptLines: async () => [
        JSON.stringify({ type: "user", message: { role: "user", content: "你好" } }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "你好！" }] },
        }),
      ],
    });
    const recovered = nextSessions.find((item) => item.id === "wise-tab-1");
    expect(recovered?.status).toBe("completed");
    expect(recovered?.messages.some((item) => item.role === "assistant")).toBe(true);
    expect(
      recovered?.messages.some(
        (item) =>
          item.role === "system" &&
          typeof item.content === "string" &&
          item.content.includes("未产出可见回复"),
      ),
    ).toBe(false);
  });
});

describe("resolveDiskTranscriptKeyCandidates", () => {
  test("claude engine uses claude session id only when tab id differs", () => {
    expect(
      resolveDiskTranscriptKeyCandidates(
        { id: "wise-tab-1", claudeSessionId: "claude-sid-1" },
        "claude",
      ),
    ).toEqual(["claude-sid-1"]);
  });

  test("claude engine keeps tab id when it equals disk session id", () => {
    expect(
      resolveDiskTranscriptKeyCandidates(
        { id: "claude-sid-1", claudeSessionId: "claude-sid-1" },
        "claude",
      ),
    ).toEqual(["claude-sid-1"]);
  });

  test("claude engine falls back to tab id when claudeSessionId missing", () => {
    expect(
      resolveDiskTranscriptKeyCandidates({ id: "wise-tab-1", claudeSessionId: null }, "claude"),
    ).toEqual(["wise-tab-1"]);
  });

  test("uses tab id for cursor engine", () => {
    expect(
      resolveDiskTranscriptKeyCandidates(
        { id: "wise-tab-1", claudeSessionId: "claude-sid-1" },
        "cursor",
      ),
    ).toEqual(["wise-tab-1", "claude-sid-1"]);
  });
});

describe("resolveDiskTranscriptCandidates", () => {
  test("cursor engine falls back to codex_rpc then claude for cross-engine history", () => {
    expect(
      resolveDiskTranscriptCandidates(
        { id: "claude-sid-1", claudeSessionId: "claude-sid-1" },
        "cursor",
      ),
    ).toEqual([
      { source: "cursor", key: "claude-sid-1" },
      { source: "codex_rpc", key: "claude-sid-1" },
      { source: "claude", key: "claude-sid-1" },
    ]);
  });

  test("claude engine falls back to cursor and codex_rpc using wise tab id", () => {
    expect(
      resolveDiskTranscriptCandidates(
        { id: "session_1_abc", claudeSessionId: "agent-uuid-1" },
        "claude",
      ),
    ).toEqual([
      { source: "claude", key: "agent-uuid-1" },
      { source: "cursor", key: "session_1_abc" },
      { source: "cursor", key: "agent-uuid-1" },
      { source: "codex_rpc", key: "session_1_abc" },
      { source: "codex_rpc", key: "agent-uuid-1" },
    ]);
  });

  test("cursor engine can recover Codex RPC transcript written under wise tab id", () => {
    const candidates = resolveDiskTranscriptCandidates(
      { id: "session_1_abc", claudeSessionId: "019fba5c-thread" },
      "cursor",
    );
    expect(candidates).toContainEqual({ source: "codex_rpc", key: "session_1_abc" });
  });

  test("never probes claude directory with a wise tab id", () => {
    const candidates = resolveDiskTranscriptCandidates(
      { id: "session_1_abc", claudeSessionId: "agent-uuid-1" },
      "cursor",
    );
    expect(candidates.filter((item) => item.source === "claude")).toEqual([
      { source: "claude", key: "agent-uuid-1" },
    ]);
  });

  test("native codex sessions read the CLI transcript first and keep Wise fallbacks", () => {
    expect(
      resolveDiskTranscriptCandidates(
        {
          id: "019fba5c-thread",
          claudeSessionId: "019fba5c-thread",
          nativeCliSource: "codex",
        },
        "codex-rpc",
      ),
    ).toEqual([
      { source: "native_codex", key: "019fba5c-thread" },
      { source: "codex_rpc", key: "019fba5c-thread" },
      { source: "cursor", key: "019fba5c-thread" },
      { source: "claude", key: "019fba5c-thread" },
    ]);
  });

  test("native deepseek sessions read the dsh transcript first", () => {
    const candidates = resolveDiskTranscriptCandidates(
      {
        id: "session-0c2b",
        claudeSessionId: "session-0c2b",
        nativeCliSource: "deepseek",
      },
      "deepseek",
    );
    expect(candidates[0]).toEqual({ source: "native_deepseek", key: "session-0c2b" });
  });

  test("native cursor sessions prefer ACP transcript then Wise cursor-runs", () => {
    const candidates = resolveDiskTranscriptCandidates(
      {
        id: "9525465f-23a0-4f16-a873-07207ff85bc4",
        claudeSessionId: "9525465f-23a0-4f16-a873-07207ff85bc4",
        nativeCliSource: "cursor",
      },
      "cursor",
    );
    expect(candidates[0]).toEqual({
      source: "native_cursor",
      key: "9525465f-23a0-4f16-a873-07207ff85bc4",
    });
    expect(candidates.some((c) => c.source === "cursor")).toBe(true);
  });

  test("native source falls back to tab id when claudeSessionId is not hydrated yet", () => {
    expect(
      resolveDiskTranscriptCandidates({ id: "019fba5c-thread", nativeCliSource: "codex" }, "codex-rpc")[0],
    ).toEqual({ source: "native_codex", key: "019fba5c-thread" });
  });
});

describe("applyDiskTranscriptTail sidebar preview", () => {
  const diffFragmentLine = JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: "LT_CHANGED,\n   WISE_COMPOSER_FOOTER_CHROME_DEFAULT_CHANGED,",
    },
  });
  const assistantLine = JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "结论" }] },
  });

  function reviewSession(): ClaudeSession {
    return terminalWorker({
      repositoryName: "wise-tui",
      status: "completed",
      messages: [],
      diskPreview: "你是 Wise 内置的代码审查引擎（对标 Cursor Bugbot 的本地审查体验）。",
    });
  }

  test("a late preview does not replace an already restored full history", async () => {
    const session = reviewSession();
    const full = { ...session, transcriptMemoryUnlimited: true, diskPreview: "完整历史" };
    let sessions: ClaudeSession[] = [full];
    const tailSizes = new Map([[session.id, 500]]);
    await applyDiskTranscriptTail({
      session,
      tailLines: 2,
      setSessions: (update) => { sessions = update(sessions); },
      diskTailLinesBySession: tailSizes,
      resolveSessionExecutionEngine: () => "claude",
      loadSessionTranscriptLines: async () => [diffFragmentLine, assistantLine],
    });
    expect(sessions[0]).toBe(full);
    expect(tailSizes.get(session.id)).toBe(500);
  });

  test("keeps stream assistant that arrived while tail load was in flight", async () => {
    const session = terminalWorker({
      status: "running",
      messages: [{ role: "user", content: "你好", timestamp: 1 }],
      diskPreview: "你好",
    });
    let nextSessions: ClaudeSession[] = [session];
    let resolveLoad!: (lines: string[]) => void;
    const loadPromise = new Promise<string[]>((resolve) => {
      resolveLoad = resolve;
    });
    const applyPromise = applyDiskTranscriptTail({
      session,
      tailLines: 50,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "claude",
      loadSessionTranscriptLines: async () => loadPromise,
    });
    nextSessions = [
      {
        ...nextSessions[0]!,
        messages: [
          { role: "user", content: "你好", timestamp: 1 },
          {
            role: "assistant",
            content: "流式中",
            timestamp: 2,
            parts: [{ type: "text", text: "流式中" }],
          },
        ],
      },
    ];
    resolveLoad([
      JSON.stringify({ type: "user", message: { role: "user", content: "你好" } }),
      assistantLine,
    ]);
    await applyPromise;
    const updated = nextSessions.find((item) => item.id === session.id);
    expect(updated?.messages.some((m) => m.role === "assistant" && String(m.content).includes("流式"))).toBe(
      true,
    );
    expect(updated?.messages.some((m) => String(m.content).includes("结论"))).toBe(false);
  });

  test("keeps existing preview when the tail window starts mid-transcript", async () => {
    const session = reviewSession();
    let nextSessions: ClaudeSession[] = [session];
    await applyDiskTranscriptTail({
      session,
      tailLines: 2,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "claude",
      loadSessionTranscriptLines: async () => [diffFragmentLine, assistantLine],
    });
    const updated = nextSessions.find((item) => item.id === session.id);
    expect(updated?.messages).toHaveLength(2);
    expect(updated?.diskPreview).toBe(session.diskPreview);
  });

  test("realigns preview once the whole transcript fits in the window", async () => {
    const session = reviewSession();
    let nextSessions: ClaudeSession[] = [session];
    await applyDiskTranscriptTail({
      session,
      tailLines: 200,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "claude",
      loadSessionTranscriptLines: async () => [
        JSON.stringify({ type: "user", message: { role: "user", content: "你在干什么" } }),
        assistantLine,
      ],
    });
    const updated = nextSessions.find((item) => item.id === session.id);
    expect(updated?.diskPreview).toBe("你在干什么");
  });
});

describe("reloadFullDiskTranscriptByKey disk source fallback", () => {
  test("loads claude transcript for a session sitting in a cursor repository", async () => {
    const session = terminalWorker({
      id: "claude-sid-1",
      claudeSessionId: "claude-sid-1",
      repositoryName: "wise-tui",
      status: "completed",
      messages: [],
    });
    const sessions = [session];
    let nextSessions: ClaudeSession[] = sessions;
    const attempts: { source?: string; key: string }[] = [];
    await reloadFullDiskTranscriptByKey({
      sessionKey: "claude-sid-1",
      sessions,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "cursor",
      loadSessionTranscriptLines: async (_session, key, _tail, source) => {
        attempts.push({ source, key });
        // ~/.wise/cursor-runs 下没有该会话，只有 ~/.claude/projects 里有。
        if (source !== "claude") return [];
        return [
          JSON.stringify({ type: "user", message: { role: "user", content: "你在干什么" } }),
          JSON.stringify({
            type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: "在读代码" }] },
          }),
        ];
      },
    });
    expect(attempts.map((item) => item.source)).toEqual(["cursor", "codex_rpc", "claude"]);
    const recovered = nextSessions.find((item) => item.id === "claude-sid-1");
    expect(recovered?.messages).toHaveLength(2);
    expect(recovered?.messages[1]?.content).toBe("在读代码");
  });

  test("loads codex_rpc transcript when repository engine is still cursor", async () => {
    const session = terminalWorker({
      id: "session_1_abc",
      claudeSessionId: "019fba5c-thread",
      repositoryName: "wise-tui",
      status: "completed",
      messages: [],
    });
    const sessions = [session];
    let nextSessions: ClaudeSession[] = sessions;
    const attempts: { source?: string; key: string }[] = [];
    await reloadFullDiskTranscriptByKey({
      sessionKey: "session_1_abc",
      sessions,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "cursor",
      loadSessionTranscriptLines: async (_session, key, _tail, source) => {
        attempts.push({ source, key });
        if (source !== "codex_rpc" || key !== "session_1_abc") return [];
        return [
          JSON.stringify({ type: "user", message: { role: "user", content: "你好" } }),
          JSON.stringify({
            type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: "Codex RPC 回复" }] },
          }),
        ];
      },
    });
    expect(attempts.map((item) => item.source)).toEqual(["cursor", "cursor", "codex_rpc"]);
    const recovered = nextSessions.find((item) => item.id === "session_1_abc");
    expect(recovered?.messages).toHaveLength(2);
    expect(recovered?.messages[1]?.content).toBe("Codex RPC 回复");
  });

  test("keeps trying other sources when one loader rejects", async () => {
    const session = terminalWorker({
      id: "claude-sid-1",
      claudeSessionId: "claude-sid-1",
      repositoryName: "wise-tui",
      status: "completed",
      messages: [],
    });
    const sessions = [session];
    let nextSessions: ClaudeSession[] = sessions;
    await reloadFullDiskTranscriptByKey({
      sessionKey: "claude-sid-1",
      sessions,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "cursor",
      loadSessionTranscriptLines: async (_session, _key, _tail, source) => {
        if (source === "cursor") throw new Error("tabSessionId 含非法字符");
        return [
          JSON.stringify({ type: "user", message: { role: "user", content: "你在干什么" } }),
          JSON.stringify({
            type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: "在读代码" }] },
          }),
        ];
      },
    });
    const recovered = nextSessions.find((item) => item.id === "claude-sid-1");
    expect(recovered?.messages).toHaveLength(2);
  });
});

describe("shouldSkipFullDiskReloadForRunningSession", () => {
  test("skips reload when running memory leads disk (user bubble not yet on disk)", () => {
    const session = terminalWorker({
      repositoryName: "demo",
      status: "running",
      messages: [
        { role: "user", content: "第一轮", timestamp: 1 },
        { role: "assistant", content: "回复", timestamp: 2 },
        { role: "user", content: "刚发送", timestamp: 3 },
      ],
    });
    expect(
      shouldSkipFullDiskReloadForRunningSession(session, [
        { role: "user", content: "第一轮", timestamp: 1 },
        { role: "assistant", content: "回复", timestamp: 2 },
      ]),
    ).toBe(true);
  });

  test("skips reload when running turn has visible assistant content not yet on disk", () => {
    const session = terminalWorker({
      repositoryName: "demo",
      status: "running",
      messages: [
        { role: "user", content: "你好", timestamp: 1 },
        { role: "assistant", content: "正在思考", timestamp: 2 },
      ],
    });
    // 磁盘尚无助手内容(仅 user)→ 当前轮未落盘,跳过全量覆盖
    expect(
      shouldSkipFullDiskReloadForRunningSession(session, [
        { role: "user", content: "你好", timestamp: 1 },
      ]),
    ).toBe(true);
  });

  test("allows reload when running but disk already has the assistant content", () => {
    const session = terminalWorker({
      repositoryName: "demo",
      status: "running",
      messages: [
        { role: "user", content: "你好", timestamp: 1 },
        { role: "assistant", content: "回复", timestamp: 2 },
      ],
    });
    expect(
      shouldSkipFullDiskReloadForRunningSession(session, [
        { role: "user", content: "你好", timestamp: 1 },
        { role: "assistant", content: "回复", timestamp: 2 },
      ]),
    ).toBe(false);
  });

  test("allows reload when idle (not running/connecting)", () => {
    const session = terminalWorker({
      repositoryName: "demo",
      status: "idle",
      messages: [
        { role: "user", content: "你好", timestamp: 1 },
        { role: "assistant", content: "回复", timestamp: 2 },
      ],
    });
    expect(
      shouldSkipFullDiskReloadForRunningSession(session, [
        { role: "user", content: "你好", timestamp: 1 },
      ]),
    ).toBe(false);
  });

  test("terminal worker always allows reload (dedicated merge path)", () => {
    // terminal worker 默认 repositoryName 含「终端」,走专用合并逻辑,不跳过
    const session = terminalWorker({
      status: "running",
      messages: [
        { role: "user", content: "你好", timestamp: 1 },
        { role: "assistant", content: "回复", timestamp: 2 },
      ],
    });
    expect(
      shouldSkipFullDiskReloadForRunningSession(session, [
        { role: "user", content: "你好", timestamp: 1 },
      ]),
    ).toBe(false);
  });
});

describe("shouldRequestDiskTranscriptHydration", () => {
  function plainSession(overrides: Partial<ClaudeSession> = {}): ClaudeSession {
    return {
      id: "wise-tab-s",
      claudeSessionId: "claude-9",
      repositoryPath: "/repo",
      repositoryName: "demo",
      model: "sonnet",
      status: "idle",
      messages: [],
      createdAt: 1,
      pendingPrompt: "",
      ...overrides,
    };
  }

  test("running session with empty in-memory messages still hydrates (dropped while idle, resumed)", () => {
    // @派发/新建会话并行执行后切回：非活动标签正文被内存策略清空（diskTranscriptPartial），
    // 会话在后台被重新派发仍处于 running——此前 running 跳过导致整轮消息不可见。
    const session = plainSession({
      status: "running",
      diskTranscriptPartial: true,
      messages: [],
    });
    expect(shouldRequestDiskTranscriptHydration(session, "claude")).toBe(true);
  });

  test("connecting session with claudeSessionId hydrates", () => {
    expect(shouldRequestDiskTranscriptHydration(plainSession({ status: "connecting" }), "claude")).toBe(
      true,
    );
  });

  test("session that already has in-memory messages does not re-hydrate", () => {
    expect(
      shouldRequestDiskTranscriptHydration(
        plainSession({ status: "running", messages: [{ role: "user", content: "你好", timestamp: 1 }] }),
        "claude",
      ),
    ).toBe(false);
  });

  test("Wise Codex RPC idle session with leftover 执行中 system re-hydrates", () => {
    expect(
      shouldRequestDiskTranscriptHydration(
        plainSession({
          id: "session_1",
          claudeSessionId: "01a0-thread",
          executionEngine: "codex-rpc",
          status: "idle",
          messages: [
            { role: "user", content: "你好", timestamp: 1 },
            { role: "system", content: "Codex RPC 执行中（新会话，模型：gpt-5）…", timestamp: 2 },
            { role: "assistant", content: "I'll start", timestamp: 3 },
          ],
        }),
        "codex-rpc",
      ),
    ).toBe(true);
  });

  test("Wise Codex RPC partial stream fragment (≤4 msgs) re-hydrates", () => {
    expect(
      shouldRequestDiskTranscriptHydration(
        plainSession({
          id: "session_2",
          claudeSessionId: "01a0-thread",
          executionEngine: "codex-rpc",
          status: "completed",
          diskTranscriptPartial: true,
          messages: [
            { role: "user", content: "你好", timestamp: 1 },
            { role: "assistant", content: "半截", timestamp: 2 },
          ],
        }),
        "codex-rpc",
      ),
    ).toBe(true);
  });

  test("Wise Codex RPC cold-start stub without diskTranscriptPartial still re-hydrates", () => {
    // tabs.json 不持久化 diskTranscriptPartial；重启后只剩 user+半截 assistant。
    expect(
      shouldRequestDiskTranscriptHydration(
        plainSession({
          id: "session_1790347812878_sqbzah",
          claudeSessionId: "01a0daf0-f0a6-7f71-a88e-4dae6cbfe58d",
          executionEngine: "codex-rpc",
          status: "completed",
          diskPreview: "打通原生codex",
          messages: [
            { role: "user", content: "打通原生codex", timestamp: 1 },
            { role: "assistant", content: "I'll start by looking", timestamp: 2 },
          ],
        }),
        "codex-rpc",
      ),
    ).toBe(true);
  });

  test("Wise Cursor cold-start stub with only diskPreview re-hydrates", () => {
    expect(
      shouldRequestDiskTranscriptHydration(
        plainSession({
          id: "tab-cursor-1",
          claudeSessionId: null,
          executionEngine: "cursor",
          status: "idle",
          diskPreview: "分析项目",
          messages: [{ role: "user", content: "分析项目", timestamp: 1 }],
        }),
        "cursor",
      ),
    ).toBe(true);
  });

  test("short Wise draft without disk evidence does not hydrate", () => {
    expect(
      shouldRequestDiskTranscriptHydration(
        plainSession({
          id: "session_draft",
          claudeSessionId: null,
          executionEngine: "codex-rpc",
          status: "idle",
          diskPreview: "",
          messages: [{ role: "user", content: "草稿", timestamp: 1 }],
        }),
        "codex-rpc",
      ),
    ).toBe(false);
  });

  test("capped partial sidebar window does not re-hydrate just because partial", () => {
    const messages = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `m${i}`,
      timestamp: i,
    }));
    expect(
      shouldRequestDiskTranscriptHydration(
        plainSession({
          id: "session_3",
          claudeSessionId: "01a0-thread",
          executionEngine: "codex-rpc",
          status: "idle",
          diskTranscriptPartial: true,
          messages,
        }),
        "codex-rpc",
      ),
    ).toBe(false);
  });

  test("fresh session without disk evidence does not hydrate", () => {
    expect(
      shouldRequestDiskTranscriptHydration(
        plainSession({ claudeSessionId: null, diskTranscriptPartial: undefined }),
        "claude",
      ),
    ).toBe(false);
  });
});

describe("reloadFullDiskTranscriptByKey running protection", () => {
  test("running main session keeps in-memory turn when disk lacks assistant content", async () => {
    const sessions = [
      terminalWorker({
        repositoryName: "demo",
        status: "running",
        messages: [
          { role: "user", content: "你好", timestamp: 1 },
          { role: "assistant", content: "正在思考", timestamp: 2 },
        ],
      }),
    ];
    let nextSessions: ClaudeSession[] = sessions;
    const result = await reloadFullDiskTranscriptByKey({
      sessionKey: "wise-tab-1",
      sessions,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "claude",
      // 磁盘仅含 user,缺当前轮助手内容 → 触发运行态保护,跳过全量覆盖
      loadSessionTranscriptLines: async () => [
        JSON.stringify({ type: "user", message: { role: "user", content: "你好" } }),
      ],
    });
    expect(result).toBe(false);
    const recovered = nextSessions.find((item) => item.id === "wise-tab-1");
    expect(recovered?.messages).toHaveLength(2);
    expect(recovered?.messages[1]?.content).toBe("正在思考");
  });

  test("idle main session reloads full disk transcript over memory", async () => {
    const sessions = [
      terminalWorker({
        repositoryName: "demo",
        status: "idle",
        messages: [{ role: "user", content: "旧内存", timestamp: 1 }],
      }),
    ];
    let nextSessions: ClaudeSession[] = sessions;
    const result = await reloadFullDiskTranscriptByKey({
      sessionKey: "wise-tab-1",
      sessions,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "claude",
      loadSessionTranscriptLines: async () => [
        JSON.stringify({ type: "user", message: { role: "user", content: "磁盘第一轮" } }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "磁盘回复" }] },
        }),
      ],
    });
    expect(result).toBe(true);
    const recovered = nextSessions.find((item) => item.id === "wise-tab-1");
    expect(recovered?.messages).toHaveLength(2);
    expect(recovered?.messages[0]?.content).toBe("磁盘第一轮");
  });

  test("keeps a user bubble appended during the disk read (latest-row re-check)", async () => {
    // 会话在磁盘读取期间被恢复执行：发送气泡已写入内存但尚未落盘。
    // 全量重载必须在 setSessions 时按最新 row 复判运行态保护，不得用略旧的磁盘快照覆盖。
    const sessions = [
      {
        id: "wise-tab-1",
        claudeSessionId: "claude-1",
        repositoryPath: "/repo",
        repositoryName: "demo",
        model: "sonnet",
        status: "idle",
        messages: [],
        createdAt: 1,
        pendingPrompt: "",
      } satisfies ClaudeSession,
    ];
    let nextSessions: ClaudeSession[] = sessions;
    const result = await reloadFullDiskTranscriptByKey({
      sessionKey: "wise-tab-1",
      sessions,
      setSessions: (updater) => {
        // 模拟读取期间会话被恢复：最新 row 是 running 且带刚发出的用户气泡（磁盘尚无）。
        nextSessions = updater([
          {
            id: "wise-tab-1",
            claudeSessionId: "claude-1",
            repositoryPath: "/repo",
            repositoryName: "demo",
            model: "sonnet",
            status: "running",
            messages: [{ role: "user", content: "刚发送的新任务", timestamp: 9 }],
            createdAt: 1,
            pendingPrompt: "",
          } satisfies ClaudeSession,
        ]);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "claude",
      loadSessionTranscriptLines: async () => [
        JSON.stringify({ type: "user", message: { role: "user", content: "磁盘旧任务" } }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "磁盘旧回复" }] },
        }),
      ],
    });
    expect(result).toBe(true);
    const recovered = nextSessions.find((item) => item.id === "wise-tab-1");
    // 最新 row 的内存回合领先磁盘：禁止覆盖，保留刚发送的气泡。
    expect(recovered?.messages).toEqual([{ role: "user", content: "刚发送的新任务", timestamp: 9 }]);
  });
});

describe("Codex CLI updates in an existing Wise tab", () => {
  const threadId = "019fb8a4-4a38-77c0-a390-cfd7f1b9edfc";
  test("Wise-created Codex tabs probe the bound native thread before local logs", () => {
    const candidates = resolveDiskTranscriptCandidates({ id: "session_existing", claudeSessionId: threadId }, "codex-rpc");
    expect(candidates[0]).toEqual({ source: "native_codex", key: threadId });
    expect(candidates).toContainEqual({ source: "codex_rpc", key: "session_existing" });
    expect(resolveDiskTranscriptCandidates({ id: "session_existing", claudeSessionId: null }, "codex-rpc")
      .some((candidate) => candidate.source === "native_codex")).toBe(false);
  });
  test("refreshes populated tabs from CLI while preserving tab identity and resume binding", async () => {
    let sessions: ClaudeSession[] = [{
      id: "session_existing", claudeSessionId: threadId, repositoryPath: "/repo", repositoryName: "repo",
      model: "gpt", status: "idle", createdAt: 1, pendingPrompt: "", executionEngine: "codex-rpc",
      messages: [{ id: 1, role: "user", content: "before", parts: [], timestamp: 1 }],
    }];
    const lines = ["before", "from CLI"].map((content, index) => JSON.stringify({
      type: "user", timestamp: new Date(1000 + index * 1000).toISOString(), message: { role: "user", content },
    }));
    await reloadFullDiskTranscriptByKey({
      sessionKey: "session_existing", sessions, setSessions: (update) => { sessions = update(sessions); },
      diskTailLinesBySession: new Map(), resolveSessionExecutionEngine: () => "codex-rpc",
      loadSessionTranscriptLines: async (_session, key, _tail, source) => {
        expect(source).toBe("native_codex");
        expect(key).toBe(threadId);
        return lines;
      },
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.id).toBe("session_existing");
    expect(sessions[0]!.claudeSessionId).toBe(threadId);
    expect(sessions[0]!.nativeCliSource).toBe("codex");
    expect(sessions[0]!.messages.map((message) => message.content)).toEqual(["before", "from CLI"]);
  });
});

describe("reloadFullDiskTranscriptByKey optional sync", () => {
  type ReloadParams = Parameters<typeof reloadFullDiskTranscriptByKey>[0];
  type Sync = NonNullable<ReloadParams["sync"]>;

  function diskLines(...contents: string[]): string[] {
    return contents.map((content, index) => {
      const role = index % 2 === 0 ? "user" : "assistant";
      return JSON.stringify({
        type: role,
        timestamp: new Date((index + 1) * 1000).toISOString(),
        message: { role, content: role === "assistant" ? [{ type: "text", text: content }] : content },
      });
    });
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  }

  function fixture(overrides: Partial<ClaudeSession> = {}, engine: SessionExecutionEngine = "claude") {
    const session = terminalWorker({
      id: "sync-session", claudeSessionId: "sync-session", repositoryName: "demo",
      status: "idle", messages: [], ...overrides,
    });
    const state = {
      sessions: [session], engine, lines: diskLines("disk", "reply"),
      revisions: resolveDiskTranscriptCandidates(session, engine).map((): string | null => "v1"),
    };
    const cache: Sync["cache"] = new WeakMap();
    const diskTailLinesBySession = new Map<string, number>();
    const load = mock<ReloadParams["loadSessionTranscriptLines"]>(async () => state.lines);
    const getRevisions = mock<Sync["getRevisions"]>(async () => [...state.revisions]);
    const getSession = mock<Sync["getSession"]>((id) => state.sessions.find((row) => row.id === id));
    const setSessions = mock<ReloadParams["setSessions"]>((update) => { state.sessions = update(state.sessions); });
    return {
      state, cache, diskTailLinesBySession, load, getRevisions, getSession, setSessions,
      get session() { return state.sessions[0]!; },
      reload(withSync = true) {
        return reloadFullDiskTranscriptByKey({
          sessionKey: state.sessions[0]!.id, sessions: state.sessions, setSessions,
          diskTailLinesBySession, resolveSessionExecutionEngine: () => state.engine,
          loadSessionTranscriptLines: load,
          ...(withSync ? { sync: { cache, getRevisions, getSession } } : {}),
        });
      },
    };
  }

  function nativeFallback() {
    const f = fixture({ nativeCliSource: "codex" }, "codex-rpc");
    f.state.revisions[0] = "missing";
    f.load.mockImplementation(async (_session, _key, _tail, source) =>
      source === "native_codex" ? [] : f.state.lines);
    return f;
  }

  test("unchanged polls skip loading, parsing and state replacement on the exact applied object", async () => {
    const f = fixture();
    const original = f.session;
    const parse = spyOn(transcriptMemory, "sessionMessagesFromJsonlLines");
    try {
      expect(await f.reload()).toBe(true);
      const applied = f.session;
      const sessions = f.state.sessions;
      const messages = applied.messages;
      expect(applied).not.toBe(original);
      expect(f.cache.has(original)).toBe(false);
      expect(f.cache.get(applied)).toEqual({
        engine: "claude",
        candidateKeys: JSON.stringify(resolveDiskTranscriptCandidates(applied, "claude")),
        revisions: ["v1"],
      });
      expect(messages.map((message) => message.content)).toEqual(["disk", "reply"]);
      expect(parse).toHaveBeenCalledTimes(1);
      for (let poll = 0; poll < 3; poll += 1) expect(await f.reload()).toBe(true);
      expect(f.load).toHaveBeenCalledTimes(1);
      expect(f.load).toHaveBeenCalledWith(original, "sync-session", null, "claude");
      expect(parse).toHaveBeenCalledTimes(1);
      expect(f.setSessions).toHaveBeenCalledTimes(1);
      expect(f.getRevisions).toHaveBeenCalledTimes(4);
      expect(f.getRevisions).toHaveBeenLastCalledWith("/repo", resolveDiskTranscriptCandidates(applied, "claude"));
      expect(f.state.sessions).toBe(sessions);
      expect(f.session).toBe(applied);
      expect(f.session.messages).toBe(messages);
      expect(f.diskTailLinesBySession.get(applied.id)).toBe(2);
    } finally {
      parse.mockRestore();
    }
  });

  test.each([
    ["append", ["disk", "reply", "new turn"]],
    ["truncate", ["disk"]],
  ] as const)("changed revision reloads a transcript %s", async (_name, contents) => {
    const f = fixture();
    await f.reload();
    const previous = f.session;
    f.state.lines = diskLines(...contents);
    f.state.revisions[0] = "v2";
    expect(await f.reload()).toBe(true);
    expect(f.load).toHaveBeenCalledTimes(2);
    expect(f.setSessions).toHaveBeenCalledTimes(2);
    expect(f.session.messages).not.toBe(previous.messages);
    expect(f.session.messages.map((message) => message.content)).toEqual([...contents]);
    expect(f.diskTailLinesBySession.get(f.session.id)).toBe(contents.length);
    expect(f.cache.has(previous)).toBe(false);
    expect(f.cache.get(f.session)?.revisions).toEqual(["v2"]);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(2);
  });

  test("an earlier empty native source becoming available supersedes an unchanged fallback", async () => {
    const f = nativeFallback();
    await f.reload();
    const fallback = f.session;
    expect(f.cache.get(fallback)?.revisions).toEqual(["missing", "v1"]);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(2);
    f.state.revisions[0] = "native-v1";
    f.load.mockImplementation(async (_session, _key, _tail, source) =>
      source === "native_codex" ? diskLines("native", "complete history") : f.state.lines);
    await f.reload();
    expect(f.load.mock.calls.map((call) => call[3])).toEqual(["native_codex", "codex_rpc", "native_codex"]);
    expect(f.session.messages).not.toBe(fallback.messages);
    expect(f.session.messages.map((message) => message.content)).toEqual(["native", "complete history"]);
    expect(f.cache.get(f.session)?.revisions).toEqual(["native-v1"]);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(3);
  });

  test("a selected source disappearing reloads the unchanged lower-priority fallback", async () => {
    const f = fixture({ nativeCliSource: "codex" }, "codex-rpc");
    await f.reload();
    const native = f.session;
    f.state.revisions[0] = "missing";
    f.load.mockImplementation(async (_session, _key, _tail, source) =>
      source === "native_codex" ? [] : diskLines("fallback", "saved reply"));
    await f.reload();
    expect(f.load.mock.calls.map((call) => call[3])).toEqual(["native_codex", "native_codex", "codex_rpc"]);
    expect(f.session.messages).not.toBe(native.messages);
    expect(f.session.messages.map((message) => message.content)).toEqual(["fallback", "saved reply"]);
    expect(f.cache.get(f.session)?.revisions).toEqual(["missing", "v1"]);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(3);
  });

  test.each([0, 1])("unsupported or changed revisions below selected source %i do not invalidate it", async (selected) => {
    const f = selected === 0 ? fixture() : nativeFallback();
    f.state.revisions.fill(null, selected + 1);
    await f.reload();
    const applied = f.session;
    expect(f.cache.get(applied)?.revisions).toEqual(f.state.revisions.slice(0, selected + 1) as string[]);
    await f.reload();
    f.state.revisions[selected + 1] = "now-supported-v2";
    await f.reload();
    f.state.revisions[selected + 1] = null;
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(selected + 1);
    expect(f.setSessions).toHaveBeenCalledTimes(1);
    expect(f.session).toBe(applied);
    expect(f.session.messages).toBe(applied.messages);
  });

  test.each([
    ["null preceding revision", [null, "v1", "v1", "v1"]],
    ["null selected revision", ["missing", null, "v1", "v1"]],
    ["incomplete prefix", ["missing"]],
    ["revision lookup rejection", new Error("revision unavailable")],
  ] as const)("%s never skips or blocks a full read", async (_name, unavailable) => {
    const f = nativeFallback();
    await f.reload();
    const previouslyCached = f.session;
    const revisions = [...f.state.revisions];
    f.getRevisions.mockImplementation(async () => {
      if (unavailable instanceof Error) throw unavailable;
      return [...unavailable];
    });
    for (let poll = 0; poll < 2; poll += 1) {
      const previous = f.session;
      expect(await f.reload()).toBe(true);
      expect(f.session.messages).not.toBe(previous.messages);
      expect(f.cache.has(f.session)).toBe(false);
    }
    expect(f.cache.has(previouslyCached)).toBe(false);
    expect(f.load).toHaveBeenCalledTimes(6);
    expect(f.setSessions).toHaveBeenCalledTimes(3);
    f.getRevisions.mockResolvedValue(revisions);
    await f.reload();
    expect(f.cache.get(f.session)?.revisions).toEqual(["missing", "v1"]);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(8);
  });

  test("a preceding loader error is not cached so the native source can recover without a revision change", async () => {
    const f = fixture({ nativeCliSource: "codex" }, "codex-rpc");
    f.load.mockImplementationOnce(async () => { throw new Error("temporarily unreadable"); });
    await f.reload();
    const fallback = f.session;
    expect(f.cache.has(fallback)).toBe(false);
    expect(f.load).toHaveBeenCalledTimes(2);
    f.load.mockImplementation(async () => diskLines("recovered native", "reply"));
    await f.reload();
    expect(f.load.mock.calls.map((call) => call[3])).toEqual(["native_codex", "codex_rpc", "native_codex"]);
    expect(f.session.messages).not.toBe(fallback.messages);
    expect(f.session.messages[0]?.content).toBe("recovered native");
    expect(f.cache.get(f.session)?.revisions).toEqual(["v1"]);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(3);
  });

  test.each([
    ["empty sources", [], undefined, 3],
    ["unparseable lines", ["not json"], undefined, 1],
    ["cleared history", diskLines("disk", "reply"), 3000, 1],
  ] as const)("%s is not cached", async (_name, lines, historyClearedAt, attempts) => {
    const f = fixture({ historyClearedAt });
    const original = f.session;
    f.state.lines = [...lines];
    expect(await f.reload()).toBe(false);
    expect(await f.reload()).toBe(false);
    expect(f.load).toHaveBeenCalledTimes(attempts * 2);
    expect(f.setSessions).not.toHaveBeenCalled();
    expect(f.session).toBe(original);
    expect(f.cache.has(original)).toBe(false);
    expect(f.diskTailLinesBySession.size).toBe(0);
  });

  test("a rejected terminal merge removes the old checkpoint and is retried", async () => {
    const f = fixture({ repositoryName: "demo/员工:终端02" });
    await f.reload();
    const applied = f.session;
    expect(f.cache.has(applied)).toBe(true);
    f.state.lines = diskLines("disk", "different disk reply", "another turn");
    f.state.revisions[0] = "v2";
    expect(await f.reload()).toBe(true);
    expect(f.cache.has(applied)).toBe(false);
    expect(await f.reload()).toBe(true);
    expect(f.load).toHaveBeenCalledTimes(3);
    expect(f.setSessions).toHaveBeenCalledTimes(3);
    expect(f.session).toBe(applied);
    expect(f.session.messages).toBe(applied.messages);
    expect(f.diskTailLinesBySession.get(applied.id)).toBe(2);
  });

  test("manual reloads without sync always read even after a successful cached poll", async () => {
    const f = fixture();
    await f.reload();
    for (let reload = 0; reload < 2; reload += 1) {
      const previous = f.session;
      expect(await f.reload(false)).toBe(true);
      expect(f.session).not.toBe(previous);
      expect(f.session.messages).not.toBe(previous.messages);
      expect(f.cache.has(f.session)).toBe(false);
    }
    expect(f.load).toHaveBeenCalledTimes(3);
    expect(f.load.mock.calls.every((call) => call[2] === null)).toBe(true);
    expect(f.setSessions).toHaveBeenCalledTimes(3);
    expect(f.getRevisions).toHaveBeenCalledTimes(1);
    expect(f.getSession).not.toHaveBeenCalled();
  });

  test.each([
    ["memory edit", { messages: [{ role: "user", content: "local edit", timestamp: 9 }] }],
    ["memory eviction", { messages: [], diskTranscriptPartial: true, transcriptMemoryUnlimited: false }],
    ["history clear", { historyClearedAt: 500 }],
    ["status", { status: "completed" }],
    ["repository", { repositoryPath: "/other-repo" }],
    ["tab id", { id: "other-tab" }],
    ["disk id", { claudeSessionId: "other-disk-session" }],
  ] satisfies [string, Partial<ClaudeSession>][])("a new session object after %s invalidates unchanged revisions", async (_name, patch) => {
    const f = fixture();
    await f.reload();
    const cached = f.session;
    const changed = { ...cached, ...patch };
    f.state.sessions = [changed];
    const candidates = resolveDiskTranscriptCandidates(changed, f.state.engine);
    f.state.revisions = candidates.map(() => "v1");
    expect(f.cache.has(cached)).toBe(true);
    expect(f.cache.has(changed)).toBe(false);
    expect(await f.reload()).toBe(true);
    expect(f.load).toHaveBeenCalledTimes(2);
    expect(f.load).toHaveBeenLastCalledWith(changed, candidates[0]!.key, null, candidates[0]!.source);
    expect(f.getRevisions).toHaveBeenLastCalledWith(changed.repositoryPath, candidates);
    expect(f.session).not.toBe(changed);
    expect(f.session.messages).not.toBe(changed.messages);
    expect(f.cache.has(changed)).toBe(false);
    expect(f.cache.has(f.session)).toBe(true);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(2);
  });

  test("a different engine invalidates the same object even with identical candidates and revisions", async () => {
    const f = fixture();
    await f.reload();
    const cached = f.session;
    const candidates = resolveDiskTranscriptCandidates(cached, f.state.engine);
    f.state.engine = "qoder";
    expect(resolveDiskTranscriptCandidates(cached, f.state.engine)).toEqual(candidates);
    expect(f.session).toBe(cached);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(2);
    expect(f.session.messages).not.toBe(cached.messages);
    expect(f.cache.get(f.session)?.engine).toBe("qoder");
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(2);
  });

  test("candidate ordering invalidates the same object with the same engine and revision values", async () => {
    const f = fixture({ id: "tab-a", claudeSessionId: "disk-b" }, "deepseek");
    await f.reload();
    const cached = f.session;
    const before = resolveDiskTranscriptCandidates(cached, f.state.engine);
    Object.assign(cached, { id: "disk-b", claudeSessionId: "tab-a" });
    const after = resolveDiskTranscriptCandidates(cached, f.state.engine);
    expect(after).not.toEqual(before);
    expect(after.map((candidate) => JSON.stringify(candidate)).sort())
      .toEqual(before.map((candidate) => JSON.stringify(candidate)).sort());
    expect(f.session).toBe(cached);
    expect(f.cache.has(cached)).toBe(true);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(2);
    expect(f.load).toHaveBeenLastCalledWith(cached, "disk-b", null, "claude");
    expect(f.session.messages).not.toBe(cached.messages);
    expect(f.cache.get(f.session)?.candidateKeys).toBe(JSON.stringify(after));
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(2);
  });

  test.each(["replaced", "removed"])("a session %s during the revision await cannot cause a stale cache hit", async (change) => {
    const f = fixture();
    await f.reload();
    const cached = f.session;
    const revisions = deferred<(string | null)[]>();
    f.getRevisions.mockImplementationOnce(() => revisions.promise);
    const reload = f.reload();
    expect(f.getRevisions).toHaveBeenCalledTimes(2);
    f.state.sessions = change === "removed" ? [] : [{ ...cached, messages: [] }];
    revisions.resolve([...f.state.revisions]);
    expect(await reload).toBe(true);
    expect(f.getSession).toHaveBeenLastCalledWith(cached.id);
    expect(f.load).toHaveBeenCalledTimes(2);
    expect(f.setSessions).toHaveBeenCalledTimes(2);
    expect(f.cache.has(cached)).toBe(false);
    if (change === "removed") {
      expect(f.state.sessions).toEqual([]);
    } else {
      expect(f.session).not.toBe(cached);
      expect(f.session.messages).not.toBe(cached.messages);
      expect(f.cache.has(f.session)).toBe(true);
    }
  });

  test.each(["running", "connecting"] as const)("%s protection does not cache an unapplied transcript", async (status) => {
    const f = fixture({ status, messages: [{ role: "user", content: "just sent", timestamp: 9 }] });
    const original = f.session;
    expect(await f.reload()).toBe(false);
    expect(await f.reload()).toBe(false);
    expect(f.load).toHaveBeenCalledTimes(2);
    expect(f.setSessions).not.toHaveBeenCalled();
    expect(f.session).toBe(original);
    expect(f.cache.has(original)).toBe(false);
    expect(f.diskTailLinesBySession.size).toBe(0);
    f.state.sessions = [{ ...original, status: "idle" }];
    expect(await f.reload()).toBe(true);
    expect(f.cache.has(f.session)).toBe(true);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(3);
  });

  test.each(["running", "clear"])("%s protection during a full read is not incorrectly cached", async (change) => {
    const f = fixture();
    const original = f.session;
    const started = deferred<void>();
    const read = deferred<string[]>();
    f.load.mockImplementationOnce(() => { started.resolve(); return read.promise; });
    const reload = f.reload();
    await started.promise;
    const latest: ClaudeSession = change === "running"
      ? { ...original, status: "running", messages: [{ role: "user", content: "just sent", timestamp: 9 }] }
      : { ...original, historyClearedAt: 1000, messages: [] };
    f.state.sessions = [latest];
    read.resolve(f.state.lines);
    expect(await reload).toBe(true);
    expect(f.session).toBe(latest);
    expect(f.session.messages).toBe(latest.messages);
    expect(f.cache.has(original)).toBe(false);
    expect(f.cache.has(latest)).toBe(false);
    expect(f.diskTailLinesBySession.size).toBe(0);
    expect(await f.reload()).toBe(change === "clear");
    expect(f.load).toHaveBeenCalledTimes(2);
    if (change === "running") {
      expect(f.session).toBe(latest);
      expect(f.cache.has(latest)).toBe(false);
    } else {
      expect(f.session.messages.map((message) => message.content)).toEqual(["reply"]);
      expect(f.cache.has(f.session)).toBe(true);
      await f.reload();
      expect(f.load).toHaveBeenCalledTimes(2);
    }
  });

  test("remembers the pre-read revision so a write during the full read is loaded next poll", async () => {
    const f = fixture();
    const started = deferred<void>();
    const read = deferred<string[]>();
    const oldLines = f.state.lines;
    f.load.mockImplementationOnce(() => { started.resolve(); return read.promise; });
    const reload = f.reload();
    await started.promise;
    expect(f.getRevisions).toHaveBeenCalledTimes(1);
    f.state.revisions[0] = "v2";
    f.state.lines = diskLines("disk", "reply", "written during read");
    read.resolve(oldLines);
    await reload;
    const applied = f.session;
    expect(f.cache.get(applied)?.revisions).toEqual(["v1"]);
    expect(f.getRevisions).toHaveBeenCalledTimes(1);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(2);
    expect(f.session.messages).not.toBe(applied.messages);
    expect(f.session.messages.map((message) => message.content)).toEqual(["disk", "reply", "written during read"]);
    expect(f.cache.get(f.session)?.revisions).toEqual(["v2"]);
    await f.reload();
    expect(f.load).toHaveBeenCalledTimes(2);
    expect(f.getRevisions).toHaveBeenCalledTimes(3);
  });
});

describe("progressive history loading", () => {
  test("retains more than 64 messages when loading an older disk page", async () => {
    const session: ClaudeSession = {
      id: "history-tab", claudeSessionId: "claude-history", repositoryPath: "/repo", repositoryName: "repo",
      model: "sonnet", status: "idle", createdAt: 1, pendingPrompt: "", messages: [], diskTranscriptPartial: true,
    };
    let sessions = [session];
    const lines = Array.from({ length: 120 }, (_, index) => JSON.stringify({
      type: "user", timestamp: new Date(1000 + index * 1000).toISOString(),
      message: { role: "user", content: `message-${index}` },
    }));
    await applyDiskTranscriptTail({
      session, tailLines: 550, setSessions: (update) => { sessions = update(sessions); },
      diskTailLinesBySession: new Map(), resolveSessionExecutionEngine: () => "claude",
      loadSessionTranscriptLines: async () => lines,
    });
    expect(sessions[0]!.messages).toHaveLength(120);
    expect(sessions[0]!.messages[0]!.content).toBe("message-0");
    expect(sessions[0]!.transcriptMemoryUnlimited).toBe(true);
  });
});

describe("reloadFullDiskTranscriptByKey user message preservation", () => {
  test("does not wipe in-memory user messages when idle disk reload returns assistant-only transcript", async () => {
    const sessions: ClaudeSession[] = [
      {
        id: "wise-tab-idle",
        claudeSessionId: "019fb8a4-4a38-77c0-a390-cfd7f1b9edfc",
        repositoryPath: "/repo",
        repositoryName: "demo",
        model: "gpt-5",
        executionEngine: "codex-rpc",
        status: "idle",
        createdAt: 1,
        pendingPrompt: "",
        messages: [
          { id: 1, role: "user", content: "我的问题", timestamp: 1000, parts: [{ type: "text", text: "我的问题" }] },
          { id: 2, role: "assistant", content: "助手回复", timestamp: 2000, parts: [{ type: "text", text: "助手回复" }] },
        ],
      },
    ];
    let nextSessions = sessions;
    const result = await reloadFullDiskTranscriptByKey({
      sessionKey: "wise-tab-idle",
      sessions,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "codex-rpc",
      loadSessionTranscriptLines: async () => [
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "仅助手回复" }] },
        }),
      ],
    });
    expect(result).toBe(false);
    expect(nextSessions[0]!.messages).toHaveLength(2);
    expect(nextSessions[0]!.messages[0]!.content).toBe("我的问题");
  });

  test("falls back from assistant-only native_codex rollout to codex_rpc transcript that contains user messages", async () => {
    const sessions: ClaudeSession[] = [
      {
        id: "wise-tab-codex",
        claudeSessionId: "019fb8a4-4a38-77c0-a390-cfd7f1b9edfc",
        nativeCliSource: "codex",
        repositoryPath: "/repo",
        repositoryName: "demo",
        model: "gpt-5",
        executionEngine: "codex-rpc",
        status: "completed",
        createdAt: 1,
        pendingPrompt: "",
        messages: [],
      },
    ];
    let nextSessions = sessions;
    const calledSources: string[] = [];
    const result = await reloadFullDiskTranscriptByKey({
      sessionKey: "wise-tab-codex",
      sessions,
      setSessions: (updater) => {
        nextSessions = updater(nextSessions);
      },
      diskTailLinesBySession: new Map(),
      resolveSessionExecutionEngine: () => "codex-rpc",
      loadSessionTranscriptLines: async (_session, _key, _tail, source) => {
        calledSources.push(source ?? "unknown");
        if (source === "native_codex") {
          return [
            JSON.stringify({
              type: "assistant",
              message: { role: "assistant", content: [{ type: "text", text: "仅有助手输出" }] },
            }),
          ];
        }
        if (source === "codex_rpc") {
          return [
            JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "我的原始提问" }] } }),
            JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "完整回复" }] } }),
          ];
        }
        return [];
      },
    });
    expect(result).toBe(true);
    expect(calledSources).toEqual(["native_codex", "codex_rpc"]);
    expect(nextSessions[0]!.messages.map((m) => `${m.role}:${m.content}`)).toEqual([
      "user:我的原始提问",
      "assistant:完整回复",
    ]);
  });
});
