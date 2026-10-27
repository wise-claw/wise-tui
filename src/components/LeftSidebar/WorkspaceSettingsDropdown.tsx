import { useWorkspaceRepositoryNumbers } from "../../hooks/useWorkspaceRepositoryNumbers";
import { SettingOutlined } from "@ant-design/icons";
import { App as AntdApp, Dropdown, InputNumber, Switch } from "antd";
import { useState, type ReactNode } from "react";
import { WORKSPACE_SIDEBAR_ROW_PREVIEW_LIMIT_OPTIONS } from "../../constants/workspaceSidebarLayout";
import { useWorkspaceSidebarRowPreviewLimitSetting } from "../../hooks/useWorkspaceSidebarRowPreviewLimitSetting";
import { useWorkspaceRequirementAutoDispatchSetting } from "../../hooks/useWorkspaceRequirementAutoDispatch";
import { WORKSPACE_REQUIREMENTS_AUTO_DISPATCH_CONCURRENCY_MIN } from "../../services/workspaceRequirementsStore";
import "./WorkspaceSettingsDropdown.css";

function SettingsDropdown({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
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

export function WorkspaceSettingsDropdown() {
  const numbers = useWorkspaceRepositoryNumbers();
  const { message } = AntdApp.useApp();
  const { previewLimit, loading, saving, savePreviewLimit } = useWorkspaceSidebarRowPreviewLimitSetting();

  return (
    <SettingsDropdown label="工作区设置">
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

