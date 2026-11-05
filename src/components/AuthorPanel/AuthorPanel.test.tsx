import { describe, expect, mock, test } from "bun:test";
import { App as AntApp } from "antd";
import { renderToReadableStream } from "react-dom/server";
import type { AuthorPane } from "../../types/viewMode";

/**
 * AuthorPanel composes heavy children (EmployeeConfigModal, WorkflowConfigModal,
 * McpHub, SkillsHub, ClaudeHooksConfigPanel, and settings center panels),
 * each of which transitively pulls in Tauri commands, antd Modals, etc.
 *
 * We mock just those children with lightweight stubs so the test can assert
 * which one is mounted and how props flow. We deliberately do NOT mock antd
 * — that would pollute the global module registry (`mock.module` is per
 * process in bun) and break unrelated tests in the same suite.
 *
 * We render with `react-dom/server` (static markup) instead of
 * `react-test-renderer`. That sidesteps the need for a JSDOM environment,
 * avoids the cyclic-children issue with `JSON.stringify(node.children)`,
 * and lets real antd Button / Empty / Typography render as plain HTML.
 */

mock.module("../EmployeeConfigModal", () => ({
  EmployeeConfigModal: ({
    defaultRepositoryIds,
  }: {
    defaultRepositoryIds?: number[];
  }) => <section data-stub="agents">agents:{(defaultRepositoryIds ?? []).join(",")}</section>,
}));

mock.module("../WorkflowConfigModal", () => ({
  WorkflowConfigModal: ({ initialWorkflowId }: { initialWorkflowId?: string | null }) => (
    <section data-stub="workflows">workflows:{initialWorkflowId ?? ""}</section>
  ),
}));

mock.module("../AgentsExplorerPanel/AgentManagementPage", () => ({
  AgentManagementPage: () => <section data-stub="agent-management">统一智能体管理</section>,
}));

mock.module("../ClaudeHooksConfigPanel", () => ({
  ClaudeHooksConfigPanel: ({ listSearch }: { listSearch?: string }) => (
    <section data-stub="hooks">Hooks:{listSearch ?? ""}</section>
  ),
}));

mock.module("../PromptRichTextField", () => ({
  PromptRichTextField: ({ label, hint }: { label: string; hint?: string }) => (
    <section data-stub="prompt-editor">
      {label}
      {hint ?? ""}
    </section>
  ),
}));

mock.module("../../services/splitPromptLayersStore", () => ({
  loadPlatformSplitPromptLayers: mock(async () => null),
  clearProjectSplitPromptLayers: mock(async () => undefined),
  clearRepositorySplitPromptLayers: mock(async () => undefined),
  loadProjectSplitPromptLayers: mock(async () => null),
  loadRepositorySplitPromptLayers: mock(async () => null),
  saveProjectSplitPromptLayers: mock(async () => undefined),
  saveRepositorySplitPromptLayers: mock(async () => undefined),
}));

mock.module("../../services/appSettingsStore", () => ({
  WISE_CLAUDE_DEFAULT_SETTINGS_KEY: "wise.claudeDefaultSettings.v1",
  WISE_CODEX_DEFAULT_SETTINGS_KEY: "wise.codexDefaultSettings.v1",
  WISE_OPENCODE_DEFAULT_SETTINGS_KEY: "wise.opencodeDefaultSettings.v1",
  getAppSetting: mock(async () => null),
  getAppSettingJson: mock(async () => null),
  getAppSettingsBatch: mock(async () => ({})),
  setAppSetting: mock(async () => undefined),
  setAppSettingJson: mock(async () => undefined),
  deleteAppSetting: mock(async () => undefined),
}));

mock.module("../../services/repositoryScheduledClaudeTasksStore", () => ({
  readRepositoryScheduledClaudeTasks: mock(async () => []),
  writeRepositoryScheduledClaudeTasks: mock(async () => undefined),
  patchRepositoryScheduledClaudeTask: mock(async () => []),
  initialLastScheduledSlotForCron: mock(() => undefined),
}));

mock.module("../RepositoryScheduledTasksModal", () => ({
  RepositoryScheduledTasksModal: ({ repositoryPath }: { repositoryPath: string }) => (
    <section data-stub="scheduled-tasks-modal">Scheduled:{repositoryPath}</section>
  ),
}));

mock.module("../DingTalkEnterpriseBotPopoverBody", () => ({
  DingTalkEnterpriseBotPopoverBody: () => <section data-stub="dingtalk-config">DingTalk</section>,
}));

mock.module("../../services/dingtalkEnterpriseBot", () => ({
  loadDingTalkEnterpriseBotConfig: mock(async () => null),
}));

mock.module("../../services/dingtalkStreamGateway", () => ({
  dingtalkStreamGatewayIsRunning: mock(async () => false),
  dingtalkStreamGatewayStart: mock(async () => undefined),
  dingtalkStreamGatewayStatus: mock(async () => ({ running: false, phase: "stopped" })),
  dingtalkStreamGatewayStop: mock(async () => undefined),
}));

mock.module("../../services/repositoryFiles", () => ({
  searchRepositoryFiles: mock(async () => []),
  listRepositoryExplorerEntries: mock(async () => []),
  listRepositoryExplorerChildren: mock(async () => []),
}));

mock.module("@tauri-apps/plugin-opener", () => ({
  openPath: mock(async () => undefined),
  openUrl: mock(async () => undefined),
}));

mock.module("@tauri-apps/api/path", () => ({
  homeDir: mock(async () => "/Users/test"),
}));

const claudeConfigInfo = {
  rawValue: null,
  resolvedPath: "/Users/test/.claude",
  defaultResolvedPath: "/Users/test/.claude",
  isDefault: true,
  exists: true,
};

mock.module("../ClaudeConfigDirPanel/useClaudeConfigDir", () => ({
  useClaudeConfigDir: () => ({
    info: claudeConfigInfo,
    loading: false,
    saving: false,
    refresh: mock(async () => undefined),
    save: mock(async () => claudeConfigInfo),
    reset: mock(async () => undefined),
  }),
}));

mock.module("../ClaudeConfigDirPanel/useClaudeConfigDirChoice", () => ({
  useClaudeConfigDirChoice: () => ({
    state: { choice: "default", customDraft: "" },
    setChoice: mock(() => undefined),
    setCustomDraft: mock(() => undefined),
    dirty: false,
    resolveValueToSave: mock(() => null),
    syncToInfo: mock(() => undefined),
  }),
}));

mock.module("../ClaudeConfigDirPanel/useClaudeConnectionModeSetting", () => ({
  useClaudeConnectionModeSetting: () => ({
    kind: "streaming" as const,
    loading: false,
    saving: false,
    refresh: mock(async () => undefined),
    save: mock(async () => undefined),
    labels: {
      streaming: { title: "长驻会话（推荐）", description: "stream-json" },
      oneshot: { title: "逐轮独立进程", description: "-p" },
    },
  }),
}));

mock.module("../../services/agentRegistry", () => ({
  deleteCustomAgent: mock(async () => undefined),
  installBuiltinAgent: mock(async () => []),
  uninstallBuiltinAgent: mock(async () => []),
  updateBuiltinAgent: mock(async () => []),
  listAgents: mock(async () => []),
  refreshAgents: mock(async () => []),
  saveCustomAgent: mock(async () => ({
    id: "custom:test",
    name: "Test Agent",
    kind: "custom",
    available: true,
    backend: "custom",
    command: "test-agent",
    args: [],
    env: {},
    detectedAt: "2026-05-17T00:00:00.000Z",
  })),
  testCustomAgent: mock(async () => ({ ok: true, resolvedPath: "/usr/local/bin/test-agent" })),
  getAgent: mock(async () => null),
  checkBuiltinAgentLatest: mock(async () => null),
  checkAllBuiltinAgentUpdates: mock(async () => ({})),
}));

const { AuthorPanel } = await import("./AuthorPanel");
const { resolveAuthorNavPane, readAuthorPaneFromSettings, writeAuthorPaneToStorage } = await import("./authorPaneStorage");
const { AuthorPanelNav } = await import("./AuthorPanelNav");

/** Panes are `lazy`; wait for every Suspense boundary so assertions see pane content. */
async function renderAuthorPanel(props: Parameters<typeof AuthorPanel>[0]): Promise<string> {
  const stream = await renderToReadableStream(
    <AntApp>
      <AuthorPanelNav
        pane={props.pane}
        onPaneChange={props.onPaneChange}
        onBack={props.onBack}
      />
      <AuthorPanel {...props} />
    </AntApp>,
  );
  await stream.allReady;
  const html = await new Response(stream).text();
  return html.replace(/<!--[^]*?-->/g, "");
}

const workspace = {
  id: "w1",
  name: "Wise",
  repositoryIds: [1],
  createdAt: 0,
  updatedAt: 0,
  rootPath: "/repo",
  sddMode: "wise_trellis" as const,
};

const repo = {
  id: 2,
  name: "standalone",
  path: "/repo/standalone",
  repositoryType: "frontend" as const,
  createdAt: "",
  updatedAt: "",
};

function buildProps(
  overrides: Partial<Parameters<typeof AuthorPanel>[0]> = {},
): {
  props: Parameters<typeof AuthorPanel>[0];
  onPaneChange: ReturnType<typeof mock<(p: AuthorPane) => void>>;
  onBack: ReturnType<typeof mock<() => void>>;
} {
  const onPaneChange = mock((_: AuthorPane) => {});
  const onBack = mock(() => {});
  const props: Parameters<typeof AuthorPanel>[0] = {
    pane: "agents",
    onPaneChange,
    onBack,
    workspacesTabProps: {
      workspaces: [workspace],
      repositories: [repo],
      standaloneRepos: [repo],
      activeWorkspaceId: "w1",
      activeRepositoryId: null,
      onCreateWorkspace: mock(() => {}),
      onAddStandaloneRepo: mock(() => {}),
      onSelectWorkspace: mock(() => {}),
      onSelectStandaloneRepo: mock(() => {}),
    },
    employeeConfigProps: {
      open: true,
      loading: false,
      employees: [],
      workflowTemplates: [],
      workflowGraphsByWorkflowId: {},
      repositories: [repo],
      projects: [workspace],
      agentTypeOptions: ["executor"],
      defaultRepositoryIds: [2],
      onClose: mock(() => {}),
      onCreate: mock(async () => {}),
      onUpdate: mock(async () => {}),
      onDelete: mock(async () => {}),
    },
    workflowConfigProps: {
      open: true,
      loading: false,
      employees: [],
      repositoryPath: "/repo",
      templates: [],
      projects: [workspace],
      workflowProjectIds: {},
      selectableEmployeeIds: [],
      onClose: mock(() => {}),
      onSaveTemplate: mock(async () => ({
        id: "wf",
        name: "wf",
        isDefault: false,
        stages: [],
        createdAt: 0,
        updatedAt: 0,
      })),
      onLoadGraphItem: mock(async () => null),
      onSaveGraph: mock(async () => {}),
      onValidateGraph: mock(async () => ({ ok: true, errors: [] })),
      onDeleteTemplate: mock(async () => {}),
      initialWorkflowId: "wf",
    },
    mcpHubProps: { repositoryPath: "/repo" },
    skillsHubProps: { repositoryPath: "/repo" },
    repositoryPath: "/repo",
    automationPanelProps: {
      repositories: [repo],
      activeRepositoryId: repo.id,
      workflowTemplates: [],
    },
    artifactsPanelProps: {
      repositories: [repo],
      activeRepositoryId: repo.id,
      onOpenRepositoryFile: mock(() => {}),
    },
    ...overrides,
  };
  return { props, onPaneChange, onBack };
}

describe("AuthorPanel", () => {
  test("renders configuration center tab labels", async () => {
    const { props } = buildProps();
    const html = await renderAuthorPanel(props);
    for (const label of [
      "快捷操作",
      "智能体",
      "执行环境",
      "技能",
      "MCP 工具",
      "插件",
      "扩展市场",
      "我的扩展",
      "工作流",
      "钩子",
      "默认配置",
      "数据清理",
      "代码审查",
      "定时自动化",
      "远程入口",
      "快捷键",
      "能力",
      "自动化",
      "通道",
      "运行",
    ]) {
      expect(html).toContain(label);
    }
    expect(html).not.toContain("Claude Code");
    expect(html).not.toContain("委派协议");
    expect(html).not.toContain("产物检查台");
  });

  test("pane change and back callbacks remain shell-owned", async () => {
    const { props, onPaneChange, onBack } = buildProps();
    props.onPaneChange("agents");
    props.onBack();
    expect(onPaneChange).toHaveBeenCalledWith("agents");
    expect(onBack).toHaveBeenCalled();
  });

  test("persists the last Author pane through the settings store", async () => {
    const { setAppSetting } = await import("../../services/appSettingsStore");
    writeAuthorPaneToStorage("skills");
    expect(setAppSetting).toHaveBeenCalledWith("wise.author.lastPane", "skills");
  });

  test("restores the last selected capability page from settings", async () => {
    const { getAppSetting } = await import("../../services/appSettingsStore");
    for (const pane of ["skills", "mcp", "claude-plugins", "extensions", "my-extensions", "workflows", "hooks"]) {
      (getAppSetting as ReturnType<typeof mock>).mockResolvedValueOnce(pane);
      expect(await readAuthorPaneFromSettings()).toBe(pane);
    }
  });

  test("persists workbench panes through the settings store", async () => {
    const { setAppSetting } = await import("../../services/appSettingsStore");
    writeAuthorPaneToStorage("agents");
    expect(setAppSetting).toHaveBeenCalledWith("wise.author.lastPane", "agents");
    writeAuthorPaneToStorage("workflows");
    expect(setAppSetting).toHaveBeenCalledWith("wise.author.lastPane", "workflows");
  });

  test("keeps direct-entry workspaces pane routable", async () => {
    expect(resolveAuthorNavPane("workspaces")).toBe("workspaces");
  });

  test("removed artifacts route falls back to the default configuration pane", async () => {
    expect(resolveAuthorNavPane("artifacts")).toBe("assistants");
    const { props } = buildProps({ pane: resolveAuthorNavPane("artifacts") });
    const html = await renderAuthorPanel(props);
    expect(html).not.toContain("产物检查台");
    expect(html).not.toContain('data-stub="agents"');
  });

  test("does not persist the removed artifacts pane as the last settings page", async () => {
    const { setAppSetting } = await import("../../services/appSettingsStore");
    writeAuthorPaneToStorage("artifacts");
    expect(setAppSetting).toHaveBeenCalledWith("wise.author.lastPane", "assistants");
  });

  test("workspaces pane renders the workspace list", async () => {
    const { props } = buildProps({ pane: "workspaces" });
    const html = await renderAuthorPanel(props);
    expect(html).toContain("Wise");
  });

  test("agents pane mounts EmployeeConfigModal and forwards defaultRepositoryIds", async () => {
    const { props } = buildProps({ pane: "agents" });
    const html = await renderAuthorPanel(props);
    expect(html).toContain('data-stub="agents"');
    expect(html).toContain("agents:2");
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toContain("终端");
  });

  test("workflows pane mounts WorkflowConfigModal with the initial workflow id", async () => {
    const { props } = buildProps({ pane: "workflows" });
    const html = await renderAuthorPanel(props);
    expect(html).toContain('data-stub="workflows"');
    expect(html).toContain("workflows:wf");
  });

  test("hooks pane mounts ClaudeHooksConfigPanel", async () => {
    const { props } = buildProps({ pane: "hooks" });
    const html = await renderAuthorPanel(props);
    expect(html).toContain("新增触发器");
    expect(html).toContain('data-stub="hooks"');
  });

  test("mcp pane mounts McpHub", async () => {
    const { props } = buildProps({ pane: "mcp" });
    const html = await renderAuthorPanel(props);
    expect(html).toContain("MCP");
  });

  test("skills pane mounts SkillsHub", async () => {
    const { props } = buildProps({ pane: "skills" });
    const html = await renderAuthorPanel(props);
    expect(html).toContain("技能");
  });

  test("legacy collab-agents pane mounts unified agent management", async () => {
    const { props } = buildProps({ pane: "collab-agents" });
    const html = await renderAuthorPanel(props);
    expect(html).toContain('data-stub="agent-management"');
    expect(html).toContain("统一智能体管理");
  });

  test("agents-explorer pane mounts unified agent management", async () => {
    const { props } = buildProps({ pane: "agents-explorer" });
    const html = await renderAuthorPanel(props);
    expect(html).toContain('data-stub="agent-management"');
    expect(html).toContain("统一智能体管理");
  });

  test("claude-plugins pane mounts ClaudePluginMarketHub", async () => {
    const { props } = buildProps({ pane: "claude-plugins" });
    const html = await renderAuthorPanel(props);
    expect(html).toContain("插件市场");
    expect(html).toContain("精选市场");
  });

  test("defaults pane renders all settings groups", async () => {
    const { props } = buildProps({ pane: "defaults" });
    const html = await renderAuthorPanel(props);
    expect(html).toContain("会话处理方式");
    for (const category of ["新建会话", "引擎与默认权限", "侧栏与工作区", "Git / 文件树", "反馈与自我优化", "版本更新"]) {
      expect(html).toContain(category);
    }
    expect(html).toContain("输入框");
    expect(html).toContain("长驻");
    expect(html).toContain("逐轮");
  });

  test("data-cleanup pane renders wise cache cleanup", async () => {
    const { props } = buildProps({ pane: "data-cleanup" });
    const html = await renderAuthorPanel(props);
    expect(html).toContain("数据清理");
    expect(html).toContain("清理全部图片");
    expect(html).toContain("Composer 图片");
  });

  test("application setting panes mount inside configuration center", async () => {
    for (const pane of [
      "defaults",
      "data-cleanup",
      "assistants",
      "engine-registry",
      "shortcuts",
      "sandbox",
      "extensions",
      "automation",
      "channels",
    ] as const) {
      const { props } = buildProps({ pane });
      await renderAuthorPanel(props);
    }

    const channelsHtml = await renderAuthorPanel(buildProps({ pane: "channels" }).props);
    expect(channelsHtml).toContain("远程入口");
    expect(channelsHtml).toContain('data-stub="dingtalk-config"');

    const automationHtml = await renderAuthorPanel(buildProps({ pane: "automation" }).props);
    expect(automationHtml).toContain("app-automation-global-toolbar");
    expect(automationHtml).toContain("新建任务");
    expect(automationHtml).not.toContain('data-stub="scheduled-tasks-modal"');
  });
});

test("sandbox keeps one page heading and the shared configuration location", async () => {
  const html = await renderAuthorPanel(buildProps({ pane: "sandbox" }).props);
  expect(html.match(/<h1\b/g)).toHaveLength(1);
  expect(html.match(/aria-label="配置位置"/g)).toHaveLength(1);
  expect(html).toContain("权限、隔离和运行说明");
});
