import { beforeEach, describe, expect, mock, test } from "bun:test";

const materializeClaudeSpawnMcpConfig = mock(async () => "/tmp/wise-spawn-mcp/test.json");

mock.module("./claude", () => ({
  materializeClaudeSpawnMcpConfig,
}));

mock.module("./assistantPromptLayers", () => ({
  resolveAssistantRuntime: mock(async () => ({
    assistantId: "builtin:test",
    source: "builtin",
    systemPrompt: "You are a test assistant.",
    tools: ["Read", "Edit", "Bash"],
    model: null,
    engineId: "claude",
    promptBundleJson: "{}",
    skillBundleJson: "{}",
    mcpBundleJson: JSON.stringify({
      disabled: [],
      custom: [{ id: "user::demo-mcp", label: "Demo MCP", origin: "builtin" }],
    }),
    engineeringJson: "{}",
  })),
}));

// ultracode 全局开关默认关闭；按测试需要可 override。
let mockedGlobalUltracodeRaw: string | null = '{"ultracode": false}';
// 会话回复语言默认 auto（不注入）；按测试需要可 override。
let mockedSessionDisplayLanguageRaw: string | null = null;
const SESSION_DISPLAY_LANGUAGE_KEY = "wise.sessionDisplayLanguage.v1";
const getAppSetting = mock(async (key: string) => {
  if (key === SESSION_DISPLAY_LANGUAGE_KEY) return mockedSessionDisplayLanguageRaw;
  return mockedGlobalUltracodeRaw;
});
mock.module("./appSettingsStore", () => ({
  getAppSetting,
  setAppSetting: mock(async () => undefined),
  WISE_CLAUDE_DEFAULT_SETTINGS_KEY: "wise.claudeDefaultSettings.v1",
}));

// 反馈神经网默认关闭，避免影响 appendSystemPrompt 断言。
const defaultFeedbackSettings = { enabled: false, injectHabitsToSystemPrompt: false, injectGlobalRules: false, globalRules: [] };
const loadFeedbackSettings = mock(async () => defaultFeedbackSettings);
mock.module("./wiseDefaultConfigStore", () => ({
  loadSessionFeedbackLoopSettingsFromStore: loadFeedbackSettings,
}));

import {
  buildClaudeSpawnExtrasFromAssistantRuntime,
  claudeAllowedToolsFromRuntimeTools,
  claudeSpawnExtrasForNativeSlashCommand,
  compactClaudeSpawnCliExtras,
  resolveClaudeSpawnExtrasForSession,
} from "./claudeSpawnExtras";
import { ULTRACODE_SYSTEM_PROMPT_BLOCK } from "../constants/ultracodeSystemPrompt";

describe("claudeSpawnExtras", () => {
  test("reads independent spawn settings concurrently and feedback settings once", async () => {
    let release!: () => void;
    loadFeedbackSettings.mockClear();
    getAppSetting.mockClear();
    loadFeedbackSettings.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(defaultFeedbackSettings);
    }));
    const pending = resolveClaudeSpawnExtrasForSession({
      session: { id: "s", repositoryPath: "/repo", repositoryName: "repo" },
      projects: [], repositories: [], preferredProjectId: null,
    });
    expect(loadFeedbackSettings).toHaveBeenCalledTimes(1);
    // 语言与 ultracode 是相互独立的设置，应在反馈设置返回前就并发发起；
    // 自定义语言条目走 hydrate 缓存，是否命中缓存不影响这里的并发断言。
    expect(getAppSetting).toHaveBeenCalledWith(SESSION_DISPLAY_LANGUAGE_KEY);
    expect(getAppSetting).toHaveBeenCalledWith("wise.claudeDefaultSettings.v1");
    release();
    await pending;
    expect(loadFeedbackSettings).toHaveBeenCalledTimes(1);
  });
  test("claudeAllowedToolsFromRuntimeTools joins tool names", () => {
    expect(claudeAllowedToolsFromRuntimeTools(["Read", " Edit ", ""])).toBe("Read, Edit");
    expect(claudeAllowedToolsFromRuntimeTools([])).toBeUndefined();
  });

  test("buildClaudeSpawnExtrasFromAssistantRuntime maps runtime fields", async () => {
    const extras = await buildClaudeSpawnExtrasFromAssistantRuntime({
      assistantId: "builtin:test",
      projectId: "p1",
      repositoryId: 3,
      repositoryPath: "/repo/a",
    });
    expect(extras).toEqual({
      allowedTools: "Read, Edit, Bash",
      appendSystemPrompt: "You are a test assistant.",
      mcpConfigPath: "/tmp/wise-spawn-mcp/test.json",
    });
    expect(materializeClaudeSpawnMcpConfig).toHaveBeenCalledWith({
      repositoryPath: "/repo/a",
      serverKeys: ["user::demo-mcp"],
      extraConfigPaths: [],
    });
  });

  test("compactClaudeSpawnCliExtras drops empty payload", () => {
    expect(compactClaudeSpawnCliExtras({})).toBeNull();
    expect(compactClaudeSpawnCliExtras({ addDirs: ["  ", ""] })).toBeNull();
  });

  test("claudeSpawnExtrasForNativeSlashCommand strips assistant runtime overrides", () => {
    expect(
      claudeSpawnExtrasForNativeSlashCommand({
        allowedTools: "Read",
        disallowedTools: "Bash",
        appendSystemPrompt: "You are Wise.",
        mcpConfigPath: "/tmp/mcp.json",
        strictMcpConfig: true,
        addDirs: ["/extra"],
      }),
    ).toEqual({ addDirs: ["/extra"] });
  });

  test("native slash commands skip discarded assistant, MCP and prompt settings while preserving effort", async () => {
    for (const globalEnabled of [false, true]) {
      for (const override of [undefined, false, true]) {
        mockedGlobalUltracodeRaw = JSON.stringify({ ultracode: globalEnabled });
        const params = {
          session: { id: "s", repositoryPath: "/repo", repositoryName: "repo", ultracodeEnabled: override, claudeReasoningEffort: "low" },
          projects: [], repositories: [], preferredProjectId: null, activeAssistantId: "builtin:test",
        };
        const expected = claudeSpawnExtrasForNativeSlashCommand(await resolveClaudeSpawnExtrasForSession(params));
        materializeClaudeSpawnMcpConfig.mockClear();
        getAppSetting.mockClear();
        loadFeedbackSettings.mockClear();
        const actual = await resolveClaudeSpawnExtrasForSession({ ...params, nativeSlashCommand: true });
        expect(actual).toEqual(expected);
        expect(materializeClaudeSpawnMcpConfig).not.toHaveBeenCalled();
        expect(loadFeedbackSettings).not.toHaveBeenCalled();
        expect(getAppSetting).toHaveBeenCalledTimes(1);
        expect(getAppSetting.mock.calls[0]?.[0]).not.toBe(SESSION_DISPLAY_LANGUAGE_KEY);
      }
    }
    mockedGlobalUltracodeRaw = '{"ultracode": false}';
  });

  describe("resolveClaudeSpawnExtrasForSession ultracode merging", () => {
    const baseSession = {
      id: "s1",
      repositoryPath: "/repo/a",
      repositoryName: "repo",
    };
    const baseParams = {
      session: baseSession,
      projects: [],
      repositories: [],
      preferredProjectId: null,
      activeAssistantId: null,
    };

    test("全局关闭 + 未设 override → 不注入", async () => {
      mockedGlobalUltracodeRaw = '{"ultracode": false}';
      const extras = await resolveClaudeSpawnExtrasForSession(baseParams);
      // 仅 assistant runtime 注入；ultracode 不追加
      if (extras?.appendSystemPrompt) {
        expect(extras.appendSystemPrompt).not.toContain(ULTRACODE_SYSTEM_PROMPT_BLOCK);
      }
    });

    test("全局开启 → 注入 ultracode block", async () => {
      mockedGlobalUltracodeRaw = '{"ultracode": true}';
      const extras = await resolveClaudeSpawnExtrasForSession(baseParams);
      expect(extras?.appendSystemPrompt).toContain(ULTRACODE_SYSTEM_PROMPT_BLOCK);
      expect(extras?.effort).toBe("max");
    });

    test("per-session true beats global false → 注入", async () => {
      mockedGlobalUltracodeRaw = '{"ultracode": false}';
      const extras = await resolveClaudeSpawnExtrasForSession({
        ...baseParams,
        session: { ...baseSession, ultracodeEnabled: true },
      });
      expect(extras?.appendSystemPrompt).toContain(ULTRACODE_SYSTEM_PROMPT_BLOCK);
      expect(extras?.effort).toBe("max");
    });

    test("per-session false beats global true → 不注入", async () => {
      mockedGlobalUltracodeRaw = '{"ultracode": true}';
      const extras = await resolveClaudeSpawnExtrasForSession({
        ...baseParams,
        session: { ...baseSession, ultracodeEnabled: false },
      });
      expect(extras?.appendSystemPrompt ?? "").not.toContain(ULTRACODE_SYSTEM_PROMPT_BLOCK);
    });

    test("全局 JSON 读取失败时按关闭处理", async () => {
      mockedGlobalUltracodeRaw = "{not-json}";
      const extras = await resolveClaudeSpawnExtrasForSession(baseParams);
      expect(extras?.appendSystemPrompt ?? "").not.toContain(ULTRACODE_SYSTEM_PROMPT_BLOCK);
    });
  });

  describe("resolveClaudeSpawnExtrasForSession 回复语言", () => {
    const baseParams = {
      session: { id: "s1", repositoryPath: "/repo/a", repositoryName: "repo" },
      projects: [],
      repositories: [],
      preferredProjectId: null,
      activeAssistantId: null,
    };

    beforeEach(() => {
      mockedSessionDisplayLanguageRaw = null;
      mockedGlobalUltracodeRaw = '{"ultracode": false}';
    });

    test("auto（默认）不注入语言块", async () => {
      const extras = await resolveClaudeSpawnExtrasForSession(baseParams);
      expect(extras?.appendSystemPrompt ?? "").not.toContain("会话回复语言");
    });

    test("指定语言后注入语言块", async () => {
      mockedSessionDisplayLanguageRaw = "zh-CN";
      const extras = await resolveClaudeSpawnExtrasForSession(baseParams);
      expect(extras?.appendSystemPrompt).toContain("会话回复语言");
      expect(extras?.appendSystemPrompt).toContain("简体中文");
    });
  });

  describe("resolveClaudeSpawnExtrasForSession claudeReasoningEffort", () => {
    const baseSession = {
      id: "s1",
      repositoryPath: "/repo/a",
      repositoryName: "repo",
    };
    const baseParams = {
      session: baseSession,
      projects: [],
      repositories: [],
      preferredProjectId: null,
      activeAssistantId: null,
    };

    test("未设档位 → 默认 high", async () => {
      mockedGlobalUltracodeRaw = '{"ultracode": false}';
      const extras = await resolveClaudeSpawnExtrasForSession(baseParams);
      expect(extras?.effort).toBe("high");
    });

    test("会话档位透传", async () => {
      mockedGlobalUltracodeRaw = '{"ultracode": false}';
      const extras = await resolveClaudeSpawnExtrasForSession({
        ...baseParams,
        session: { ...baseSession, claudeReasoningEffort: "xhigh" },
      });
      expect(extras?.effort).toBe("xhigh");
    });

    test("会话档位透传 ultracode", async () => {
      mockedGlobalUltracodeRaw = '{"ultracode": false}';
      const extras = await resolveClaudeSpawnExtrasForSession({
        ...baseParams,
        session: { ...baseSession, claudeReasoningEffort: "ultracode" },
      });
      expect(extras?.effort).toBe("ultracode");
    });

    test("ultracode 开启时后置覆盖为 max", async () => {
      mockedGlobalUltracodeRaw = '{"ultracode": false}';
      const extras = await resolveClaudeSpawnExtrasForSession({
        ...baseParams,
        session: {
          ...baseSession,
          claudeReasoningEffort: "low",
          ultracodeEnabled: true,
        },
      });
      expect(extras?.effort).toBe("max");
      expect(extras?.appendSystemPrompt).toContain(ULTRACODE_SYSTEM_PROMPT_BLOCK);
    });

    test("per-session 关 ultracode 时保留会话档位", async () => {
      mockedGlobalUltracodeRaw = '{"ultracode": true}';
      const extras = await resolveClaudeSpawnExtrasForSession({
        ...baseParams,
        session: {
          ...baseSession,
          claudeReasoningEffort: "medium",
          ultracodeEnabled: false,
        },
      });
      expect(extras?.effort).toBe("medium");
      expect(extras?.appendSystemPrompt ?? "").not.toContain(ULTRACODE_SYSTEM_PROMPT_BLOCK);
    });
  });

  describe("resolveClaudeSpawnExtrasForSession 多仓同步范围注入", () => {
    test("动态注入多仓 --add-dir 与严格范围系统提示，并随成员增减实时变化", async () => {
      const {
        __resetMultiRepoWorkspaceStoreForTest,
        addRepositoriesToMultiRepoWorkspace,
        createMultiRepoWorkspace,
        removeRepositoryFromMultiRepoWorkspace,
      } = await import("../stores/multiRepoWorkspaceStore");
      __resetMultiRepoWorkspaceStoreForTest();
      mockedGlobalUltracodeRaw = '{"ultracode": false}';

      const repos = [
        {
          id: 1,
          name: "wise-tui",
          path: "/work/wise-tui",
          repositoryType: "frontend" as const,
          createdAt: "",
          updatedAt: "",
        },
        {
          id: 2,
          name: "ai-agent-book",
          path: "/work/ai-agent-book",
          repositoryType: "document" as const,
          createdAt: "",
          updatedAt: "",
        },
        {
          id: 3,
          name: "extra-service",
          path: "/work/extra-service",
          repositoryType: "backend" as const,
          createdAt: "",
          updatedAt: "",
        },
      ];
      const ws = createMultiRepoWorkspace({ name: "全栈协同", repositoryIds: [1, 2] });
      const session = {
        id: "mrw-sess",
        repositoryPath: "/work/wise-tui",
        repositoryName: "多仓: 全栈协同",
        multiRepoWorkspaceId: ws.id,
      };

      const initial = await resolveClaudeSpawnExtrasForSession({
        session,
        projects: [],
        repositories: repos,
        preferredProjectId: null,
        activeAssistantId: null,
      });
      expect(initial?.addDirs).toEqual(["/work/ai-agent-book"]);
      expect(initial?.appendSystemPrompt).toContain("/work/wise-tui");
      expect(initial?.appendSystemPrompt).toContain("/work/ai-agent-book");
      expect(initial?.appendSystemPrompt).not.toContain("/work/extra-service");

      // 动态追加第 3 个仓库
      addRepositoriesToMultiRepoWorkspace(ws.id, [3]);
      const expanded = await resolveClaudeSpawnExtrasForSession({
        session,
        projects: [],
        repositories: repos,
        preferredProjectId: null,
        activeAssistantId: null,
      });
      expect(expanded?.addDirs).toEqual(["/work/ai-agent-book", "/work/extra-service"]);
      expect(expanded?.appendSystemPrompt).toContain("/work/extra-service");

      // 动态移出第 2 个仓库
      removeRepositoryFromMultiRepoWorkspace(ws.id, 2);
      const narrowed = await resolveClaudeSpawnExtrasForSession({
        session,
        projects: [],
        repositories: repos,
        preferredProjectId: null,
        activeAssistantId: null,
      });
      expect(narrowed?.addDirs).toEqual(["/work/extra-service"]);
      expect(narrowed?.appendSystemPrompt).not.toContain("/work/ai-agent-book");

      __resetMultiRepoWorkspaceStoreForTest();
    });
  });
});
