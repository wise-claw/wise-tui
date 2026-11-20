import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { Button, Empty, Input, Space, Spin } from "antd";
import {
  DeploymentUnitOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { AppShortcutsPopoverBody } from "../AppShortcutsPopoverBody";
import type { ArtifactsPanel as ArtifactsPanelComponent } from "../ArtifactsPanel";
import type { AssistantsPanel as AssistantsPanelComponent } from "../AssistantsPanel";
import type { AutomationPanel as AutomationPanelComponent } from "../AutomationPanel";
import type { ClaudeHooksConfigPanelHandle } from "../ClaudeHooksConfigPanel";
import { ClaudeSandboxHelpPopoverBody } from "../ClaudeSandboxHelpPopoverBody";
import type { EmployeeConfigModal as EmployeeConfigModalComponent } from "../EmployeeConfigModal";
import type { McpHub as McpHubComponent } from "../McpHub";
import { SettingsViewModeProvider } from "../SettingsView";
import type { SkillsHub as SkillsHubComponent } from "../SkillsHub";
import type { WorkflowConfigModal as WorkflowConfigModalComponent } from "../WorkflowConfigModal";
import { AUTHOR_TABS, AUTHOR_TAB_GROUPS, type AuthorPane } from "./AuthorPanelTabs";
import { writeAuthorPaneToStorage } from "./authorPaneStorage";
import { AuthorPanelPageShell, AuthorPanelEmptyShell, AuthorPanelPageGroupContext } from "./AuthorPanelPageShell";
import { AuthorPaneCache } from "./AuthorPaneCache";
import { WorkspacesTab } from "./tabs/WorkspacesTab";
import "./index.css";
import "./AuthorPanelSurfaces.css";

// Only one pane is visible at a time; loading every pane (x6 canvas, plugin
// market, hooks editor, ...) up front made the first open of the
// configuration center pay for all of them.
const ArtifactsPanel = lazyWithRetry(() =>
  import("../ArtifactsPanel").then((m) => ({ default: m.ArtifactsPanel })),
);
const WorktreeInboxPanel = lazyWithRetry(() =>
  import("../WorktreeInboxPanel/WorktreeInboxPanel").then((m) => ({
    default: m.WorktreeInboxPanel,
  })),
);
const IncidentPipelinePanel = lazyWithRetry(() =>
  import("../IncidentPipelinePanel/IncidentPipelinePanel").then((m) => ({
    default: m.IncidentPipelinePanel,
  })),
);
const AssistantsPanel = lazyWithRetry(() =>
  import("../AssistantsPanel").then((m) => ({ default: m.AssistantsPanel })),
);
const AutomationPanel = lazyWithRetry(() =>
  import("../AutomationPanel").then((m) => ({ default: m.AutomationPanel })),
);
const ChannelsPanel = lazyWithRetry(() =>
  import("../ChannelsPanel").then((m) => ({ default: m.ChannelsPanel })),
);
const ClaudeHooksConfigPanel = lazyWithRetry(() =>
  import("../ClaudeHooksConfigPanel").then((m) => ({ default: m.ClaudeHooksConfigPanel })),
);
const AutoApprovePanel = lazyWithRetry(() =>
  import("../AutoApprovePanel").then((m) => ({ default: m.AutoApprovePanel })),
);
const CodeReviewSettingsPanel = lazyWithRetry(() =>
  import("../CodeReviewSettingsPanel").then((m) => ({ default: m.CodeReviewSettingsPanel })),
);
const DataCleanupPanel = lazyWithRetry(() =>
  import("../DataCleanupPanel").then((m) => ({ default: m.DataCleanupPanel })),
);
const DefaultConfigPanel = lazyWithRetry(() =>
  import("../DefaultConfigPanel").then((m) => ({ default: m.DefaultConfigPanel })),
);
const AgentRegistrySection = lazyWithRetry(() =>
  import("../ClaudeConfigDirPanel/AgentRegistrySection").then((m) => ({
    default: m.AgentRegistrySection,
  })),
);
const EmployeeConfigModal = lazyWithRetry(() =>
  import("../EmployeeConfigModal").then((m) => ({ default: m.EmployeeConfigModal })),
);
const ExtensionsPanel = lazyWithRetry(() =>
  import("../ExtensionsPanel").then((m) => ({ default: m.ExtensionsPanel })),
);
const MyExtensionsPanel = lazyWithRetry(() =>
  import("../MyExtensionsPanel").then((m) => ({ default: m.MyExtensionsPanel })),
);
const ClaudePluginMarketHub = lazyWithRetry(() =>
  import("../ClaudePluginMarketHub").then((m) => ({ default: m.ClaudePluginMarketHub })),
);
const McpHub = lazyWithRetry(() => import("../McpHub").then((m) => ({ default: m.McpHub })));
const SkillsHub = lazyWithRetry(() => import("../SkillsHub").then((m) => ({ default: m.SkillsHub })));
const AgentManagementPage = lazyWithRetry(() =>
  import("../AgentsExplorerPanel/AgentManagementPage").then((m) => ({ default: m.AgentManagementPage })),
);
const WorkflowConfigModal = lazyWithRetry(() =>
  import("../WorkflowConfigModal").then((m) => ({ default: m.WorkflowConfigModal })),
);

const PANELS_WITH_OWN_SHELL = new Set<AuthorPane>([
  "agents",
  "workspaces",
  "extensions",
  "my-extensions",
  "assistants",
  "collab-agents",
  "mcp",
  "skills",
  "agents-explorer",
  "claude-plugins",
  "hooks",
  "workflows",
  "channels",
  "automation",
  "worktree-inbox",
  "incident-pipeline",
  "artifacts",
  "engine-registry",
  "sandbox",
]);

type EmployeeConfigProps = ComponentProps<typeof EmployeeConfigModalComponent>;
type WorkflowConfigProps = ComponentProps<typeof WorkflowConfigModalComponent>;
type McpHubProps = ComponentProps<typeof McpHubComponent>;
type SkillsHubProps = ComponentProps<typeof SkillsHubComponent>;
type WorkspacesTabProps = ComponentProps<typeof WorkspacesTab>;
type AssistantsPanelProps = ComponentProps<typeof AssistantsPanelComponent>;

export interface AuthorPanelProps {
  pane: AuthorPane;
  onPaneChange: (pane: AuthorPane) => void;
  onBack: () => void;
  workspacesTabProps: WorkspacesTabProps;
  employeeConfigProps: EmployeeConfigProps | null;
  workflowConfigProps: WorkflowConfigProps | null;
  mcpHubProps: McpHubProps;
  skillsHubProps: SkillsHubProps;
  assistantsPanelProps?: AssistantsPanelProps;
  repositoryPath?: string | null;
  automationPanelProps: ComponentProps<typeof AutomationPanelComponent>;
  artifactsPanelProps: ComponentProps<typeof ArtifactsPanelComponent>;
  workflowStudioAction?: ReactNode;
  /** 工作台配置主内容区是否在前台展示 */
  configLayerActive?: boolean;
}

export function AuthorPanel(props: AuthorPanelProps) {
  useEffect(() => {
    writeAuthorPaneToStorage(props.pane);
  }, [props.pane]);
  const activeTab = AUTHOR_TABS.find((item) => item.key === props.pane) ?? AUTHOR_TABS[0];
  return (
    <SettingsViewModeProvider value="page">
      <div className="author-panel">
        <main
          className="author-panel__main author-panel__main--inline-page-head"
          aria-label={activeTab.label}
        >
          <AuthorPaneCache
            key={props.repositoryPath ?? ""}
            pane={props.pane}
            active={props.configLayerActive ?? true}
            fallback={<Spin size="small" />}
          >
            {(pane) => <AuthorPaneContent {...props} pane={pane} />}
          </AuthorPaneCache>
        </main>
      </div>
    </SettingsViewModeProvider>
  );
}

const AuthorPaneContent = memo(function AuthorPaneContent({
  pane,
  onPaneChange: _onPaneChange,
  onBack,
  workspacesTabProps,
  employeeConfigProps,
  workflowConfigProps,
  mcpHubProps,
  skillsHubProps,
  assistantsPanelProps,
  repositoryPath,
  automationPanelProps,
  artifactsPanelProps,
  workflowStudioAction,
  configLayerActive = true,
}: AuthorPanelProps) {
  const [hooksSearch, setHooksSearch] = useState("");
  const hooksPanelRef = useRef<ClaudeHooksConfigPanelHandle | null>(null);
  const activeTab = AUTHOR_TABS.find((item) => item.key === pane) ?? AUTHOR_TABS[0];
  const hooksRepositoryPath = repositoryPath?.trim() || undefined;

  const content = useMemo(() => {
    switch (pane) {
      case "workspaces":
        return <WorkspacesTab {...workspacesTabProps} />;
      case "agents":
        return employeeConfigProps ? (
          <AuthorPanelPageShell
            className="author-panel-page--terminals"
            icon={activeTab.icon}
            title={activeTab.label}
            subtitle={activeTab.description}
          >
            <EmployeeConfigModal {...employeeConfigProps} open inline />
          </AuthorPanelPageShell>
        ) : (
          <AuthorUnavailable label="终端" />
        );
      case "workflows":
        return workflowConfigProps ? (
          <AuthorPanelPageShell
            icon={activeTab.icon}
            title={activeTab.label}
            subtitle={activeTab.description}
            actions={workflowStudioAction}
          >
            <div className="author-panel-workflows">
              <WorkflowConfigModal {...workflowConfigProps} open inline />
            </div>
          </AuthorPanelPageShell>
        ) : (
          <AuthorUnavailable label="工作流" />
        );
      case "mcp":
        return <McpHub {...mcpHubProps} onClose={undefined} />;
      case "skills":
        return <SkillsHub {...skillsHubProps} onClose={undefined} />;
      case "agents-explorer":
      case "collab-agents":
        return <AgentManagementPage />;
      case "claude-plugins":
        return <ClaudePluginMarketHub onClose={undefined} />;
      case "hooks":
        return (
          <AuthorPanelPageShell
            icon={activeTab.icon}
            title={activeTab.label}
            subtitle={activeTab.description}
            actions={
              <Space size={8} wrap>
                <Input
                  allowClear
                  size="small"
                  className="author-panel-hooks__search"
                  prefix={<SearchOutlined />}
                  placeholder="搜索事件、匹配器或处理器"
                  value={hooksSearch}
                  onChange={(event) => setHooksSearch(event.target.value)}
                />
                <Button
                  title="刷新"
                  size="small"
                  icon={<ReloadOutlined />}
                  onClick={() => void hooksPanelRef.current?.refresh()}
                >
                  刷新
                </Button>
                <Button
                  title="新增触发器"
                  size="small"
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={() => hooksPanelRef.current?.openCreateModal()}
                >
                  新增触发器
                </Button>
                <Button
                  title="事件流程"
                  size="small"
                  icon={<DeploymentUnitOutlined />}
                  onClick={() => window.dispatchEvent(new CustomEvent("wise:open-hooks-flow"))}
                >
                  事件流程
                </Button>
              </Space>
            }
          >
            <div className="author-panel-hooks">
              <ClaudeHooksConfigPanel
                repositoryPath={hooksRepositoryPath}
                active
                listSearch={hooksSearch}
                onBindActions={(actions) => {
                  hooksPanelRef.current = actions;
                }}
              />
            </div>
          </AuthorPanelPageShell>
        );
      case "defaults":
        return <DefaultConfigPanel />;
      case "data-cleanup":
        return <DataCleanupPanel />;
      case "auto-approve":
        return <AutoApprovePanel />;
      case "code-review":
        return <CodeReviewSettingsPanel repositoryPath={repositoryPath} />;
      case "my-extensions":
        return (
          <MyExtensionsPanel
            repositoryPath={repositoryPath}
            configLayerActive={configLayerActive}
          />
        );
      case "extensions":
        return <ExtensionsPanel />;
      case "assistants":
        return <AssistantsPanel {...assistantsPanelProps} />;
      case "engine-registry":
        return <AgentRegistrySection />;
      case "automation":
        return automationPanelProps ? (
          <AutomationPanel {...automationPanelProps} onClose={onBack} />
        ) : (
          <AuthorUnavailable label="定时自动化" />
        );
      case "worktree-inbox":
        return (
          <WorktreeInboxPanel
            repositories={artifactsPanelProps?.repositories ?? []}
            activeRepositoryId={artifactsPanelProps?.activeRepositoryId ?? null}
          />
        );
      case "incident-pipeline":
        return (
          <IncidentPipelinePanel
            repositories={artifactsPanelProps?.repositories ?? []}
            activeRepositoryId={artifactsPanelProps?.activeRepositoryId ?? null}
          />
        );
      case "artifacts":
        return artifactsPanelProps ? (
          <ArtifactsPanel {...artifactsPanelProps} />
        ) : (
          <AuthorUnavailable label="产物检查台" />
        );
      case "channels":
        return <ChannelsPanel />;
      case "shortcuts":
        return <AppShortcutsPopoverBody density="default" />;
      case "sandbox":
        return (
          <AuthorPanelPageShell
            icon={activeTab.icon}
            title={activeTab.label}
            subtitle={activeTab.description}
          >
            <ClaudeSandboxHelpPopoverBody />
          </AuthorPanelPageShell>
        );
      default:
        return <AuthorUnavailable label="工作台配置" />;
    }
  }, [
    activeTab.description,
    activeTab.icon,
    activeTab.label,
    automationPanelProps,
    artifactsPanelProps,
    assistantsPanelProps,
    employeeConfigProps,
    hooksSearch,
    hooksRepositoryPath,
    mcpHubProps,
    onBack,
    pane,
    repositoryPath,
    skillsHubProps,
    workflowConfigProps,
    workflowStudioAction,
    workspacesTabProps,
    configLayerActive,
  ]);

  const wrappedContent =
    content && !PANELS_WITH_OWN_SHELL.has(pane) ? (
      <AuthorPanelPageShell
        icon={activeTab.icon}
        title={activeTab.label}
        subtitle={activeTab.description}
        className={
          pane === "defaults"
            ? "author-panel-page--default-config"
            : pane === "data-cleanup"
              ? "author-panel-page--data-cleanup"
              : pane === "auto-approve"
                ? "author-panel-page--auto-approve"
                : undefined
        }
      >
        {content}
      </AuthorPanelPageShell>
    ) : (
      content
    );

  const group = AUTHOR_TAB_GROUPS.find((entry) => entry.items.some((tab) => tab.key === pane));
  return (
    <AuthorPanelPageGroupContext.Provider value={group?.title ?? "工作区"}>
      {wrappedContent ?? <Spin size="small" />}
    </AuthorPanelPageGroupContext.Provider>
  );
});

function AuthorUnavailable({ label }: { label: string }) {
  return (
    <AuthorPanelPageShell title={label} subtitle="选择工作区或仓库后，继续管理此项配置。">
      <AuthorPanelEmptyShell>
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`${label} 在当前上下文不可用`} />
      </AuthorPanelEmptyShell>
    </AuthorPanelPageShell>
  );
}
