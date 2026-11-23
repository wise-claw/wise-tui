import { useWorkspaceRepositoryNumbers } from "../../hooks/useWorkspaceRepositoryNumbers";
import { SettingOutlined } from "@ant-design/icons";
import { App as AntdApp, Checkbox, Dropdown, InputNumber, Switch } from "antd";
import { useMemo, useState, type ReactNode } from "react";
import { WORKSPACE_SIDEBAR_ROW_PREVIEW_LIMIT_OPTIONS } from "../../constants/workspaceSidebarLayout";
import { useWorkspaceSidebarRowPreviewLimitSetting } from "../../hooks/useWorkspaceSidebarRowPreviewLimitSetting";
import { useWorkspaceRequirementAutoDispatchSetting } from "../../hooks/useWorkspaceRequirementAutoDispatch";
import { WORKSPACE_REQUIREMENTS_AUTO_DISPATCH_CONCURRENCY_MIN } from "../../services/workspaceRequirementsStore";
import { useWorkspaceTodoIncompleteCount } from "../../hooks/useWorkspaceTodoIncompleteCount";
import { toggleWorkspaceTodosPanel } from "../../stores/workspaceTodosPanelStore";
import type { CollabAgentSummary } from "../../types/collaboration";
import type { Repository } from "../../types";
import { repositorySidebarDisplayName } from "../../utils/repositoryType";
import "./WorkspaceSettingsDropdown.css";

function SettingsDropdown({
  label,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  children,
}: {
  label: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = controlledOnOpenChange ?? setUncontrolledOpen;
  return (
    <Dropdown
      trigger={["click"]}
      placement="bottomRight"
      open={open}
      onOpenChange={setOpen}
      popupRender={() => (
        <div className="app-workspace-settings-dropdown" role="dialog" aria-label={label}
          onClick={(event) => event.stopPropagation()} onWheel={(event) => event.stopPropagation()}>
          {children}
        </div>
      )}
    >
      <button
        type="button"
        title={label}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={`app-repository-header-btn${open ? " app-repository-header-btn--active" : ""}`}
      >
        <SettingOutlined className="app-sidebar-settings-icon" />
      </button>
    </Dropdown>
  );
}

export function RequirementsSettingsDropdown() {
  const { message } = AntdApp.useApp();
  const [dispatchSaving, setDispatchSaving] = useState(false);
  const { enabled, setEnabled, concurrency, setConcurrency } = useWorkspaceRequirementAutoDispatchSetting();

  const saveDispatchSetting = async (save: () => Promise<void>) => {
    setDispatchSaving(true);
    try {
      await save();
    } catch (error) {
      message.error(`保存失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setDispatchSaving(false);
    }
  };

  return (
    <SettingsDropdown label="需求设置">
      <div className="app-workspace-settings-dropdown__row" title="新增或编辑待办需求后，自动派发到当前执行环境。">
        <span>自动派发</span>
        <Switch
          size="small"
          aria-label="自动派发"
          checked={enabled}
          loading={dispatchSaving}
          onChange={checked => void saveDispatchSetting(() => setEnabled(checked))}
        />
      </div>
      <div className="app-workspace-settings-dropdown__row" title="按当前运行会话数动态控制派发数量。">
        <span>派发并发数</span>
        <InputNumber
          size="small"
          aria-label="自动派发并发数"
          min={WORKSPACE_REQUIREMENTS_AUTO_DISPATCH_CONCURRENCY_MIN}
          precision={0}
          value={concurrency}
          disabled={dispatchSaving}
          onChange={value => {
            if (typeof value === "number" && Number.isFinite(value) && value >= WORKSPACE_REQUIREMENTS_AUTO_DISPATCH_CONCURRENCY_MIN && value !== concurrency) {
              void saveDispatchSetting(() => setConcurrency(value));
            }
          }}
        />
      </div>
    </SettingsDropdown>
  );
}

export interface WorkspaceSettingsDropdownProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  repositories?: readonly Repository[];
  hiddenIds?: readonly number[];
  onSetHidden?: (repositoryId: number, hidden: boolean) => void;
  onShowAll?: () => void;
  agents?: readonly CollabAgentSummary[];
  hiddenAgentIds?: readonly string[];
  onSetAgentHidden?: (id: string, hidden: boolean) => void;
  onShowAllAgents?: () => void;
  sectionCollapsed?: boolean;
  onToggleSectionCollapsed?: () => void;
}

export function WorkspaceSettingsDropdown({
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  repositories = [],
  hiddenIds = [],
  onSetHidden,
  onShowAll,
  agents = [],
  hiddenAgentIds = [],
  onSetAgentHidden,
  onShowAllAgents,
  sectionCollapsed,
  onToggleSectionCollapsed,
}: WorkspaceSettingsDropdownProps = {}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = controlledOnOpenChange ?? setUncontrolledOpen;
  const [visibilityExpanded, setVisibilityExpanded] = useState(false);

  const numbers = useWorkspaceRepositoryNumbers();
  const { message } = AntdApp.useApp();
  const { previewLimit, loading, saving, savePreviewLimit } = useWorkspaceSidebarRowPreviewLimitSetting();
  const todoIncompleteCount = useWorkspaceTodoIncompleteCount();

  const hiddenSet = useMemo(() => new Set(hiddenIds), [hiddenIds]);
  const hiddenAgentSet = useMemo(() => new Set(hiddenAgentIds), [hiddenAgentIds]);
  const hiddenTotal =
    repositories.reduce((count, repo) => count + (hiddenSet.has(repo.id) ? 1 : 0), 0) +
    agents.filter((agent) => hiddenAgentSet.has(agent.id)).length;
  const hasVisibilityItems = (Boolean(onSetHidden) && repositories.length > 0) || agents.length > 0;

  return (
    <SettingsDropdown
      label="工作区管理与设置"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setVisibilityExpanded(false);
      }}
    >
      <button
        type="button"
        className="app-workspace-settings-dropdown__action"
        onClick={() => {
          toggleWorkspaceTodosPanel();
          setOpen(false);
        }}
      >
        <span>待办事项</span>
        {todoIncompleteCount > 0 ? (
          <span className="app-workspace-settings-dropdown__badge">
            {todoIncompleteCount > 99 ? "99+" : todoIncompleteCount}
          </span>
        ) : null}
      </button>

      {hasVisibilityItems ? (
        <>
          <button
            type="button"
            className="app-workspace-settings-dropdown__action"
            aria-expanded={visibilityExpanded}
            onClick={() => setVisibilityExpanded((prev) => !prev)}
          >
            <span>显示/隐藏仓库</span>
            <span className="app-workspace-settings-dropdown__meta">
              {hiddenTotal > 0 ? `已隐藏 ${hiddenTotal}` : visibilityExpanded ? "收起" : "展开"}
            </span>
          </button>
          {visibilityExpanded ? (
            <div className="app-workspace-settings-dropdown__visibility">
              {agents.map((agent) => (
                <div key={agent.id} className="app-workspace-settings-dropdown__visibility-row">
                  <Checkbox
                    checked={!hiddenAgentSet.has(agent.id)}
                    onChange={(event) => onSetAgentHidden?.(agent.id, !event.target.checked)}
                  >
                    <span title={agent.name}>{agent.name}（全局智能体）</span>
                  </Checkbox>
                </div>
              ))}
              {repositories.map((repository) => {
                const name = repositorySidebarDisplayName(repository);
                return (
                  <div key={repository.id} className="app-workspace-settings-dropdown__visibility-row">
                    <Checkbox
                      checked={!hiddenSet.has(repository.id)}
                      onChange={(event) => onSetHidden?.(repository.id, !event.target.checked)}
                    >
                      <span title={name}>{name}</span>
                    </Checkbox>
                  </div>
                );
              })}
              {hiddenTotal > 0 ? (
                <button
                  type="button"
                  className="app-workspace-settings-dropdown__show-all"
                  onClick={() => {
                    onShowAll?.();
                    onShowAllAgents?.();
                  }}
                >
                  全部显示
                </button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}

      {onToggleSectionCollapsed ? (
        <button
          type="button"
          className="app-workspace-settings-dropdown__action"
          onClick={() => {
            onToggleSectionCollapsed();
            setOpen(false);
          }}
        >
          <span>{sectionCollapsed ? "展开工作区列表" : "收起工作区列表"}</span>
        </button>
      ) : null}

      <div className="app-workspace-settings-dropdown__divider" />

      <label className="app-workspace-settings-dropdown__row" title="按列表顺序编号；⌘1–9 / ⌘0 切换前十个仓库，隐藏序号后快捷键仍可用。">
        <span className="app-workspace-settings-dropdown__label">显示仓库序号 <kbd className="app-workspace-settings-dropdown__shortcut">⌘1–9 / ⌘0</kbd></span>
        <Switch size="small" aria-label="显示仓库序号" checked={numbers.visible} disabled={numbers.loading}
          loading={numbers.saving} onChange={next => void numbers.save(next).catch(() => message.error("保存仓库序号设置失败"))} />
      </label>
      <label className="app-workspace-settings-dropdown__row" title="会话与运行项合计，超出可展开更多。">
        <span>会话展示行数</span>
        <select
          aria-label="会话展示行数"
          value={previewLimit}
          disabled={loading || saving}
          onChange={(event) => {
            void savePreviewLimit(Number(event.target.value)).catch(() => {});
          }}
        >
          {WORKSPACE_SIDEBAR_ROW_PREVIEW_LIMIT_OPTIONS.map(rows => (
            <option key={rows} value={rows}>{rows} 行</option>
          ))}
        </select>
      </label>
    </SettingsDropdown>
  );
}
