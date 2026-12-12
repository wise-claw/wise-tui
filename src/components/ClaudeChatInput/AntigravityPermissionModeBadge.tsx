import {
  CheckOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  FileSearchOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
} from "@ant-design/icons";
import { Popover, Spin } from "antd";
import { useCallback, useState, type ReactNode } from "react";
import type { AntigravityPermissionMode } from "../DefaultConfigPanel/antigravityDefaultSettings";
import { useAntigravityDefaultSettingsSetting } from "../DefaultConfigPanel/useAntigravityDefaultSettingsSetting";
import "./CodexPermissionModeBadge.css";

const PRESET_OPTIONS: Array<{
  value: AntigravityPermissionMode;
  label: string;
  hint: string;
  icon: ReactNode;
  tone?: "danger";
}> = [
  {
    value: "auto",
    label: "沙箱自动",
    hint: "开启终端沙箱，安全编辑与沙箱内命令自动放行",
    icon: <SafetyCertificateOutlined />,
  },
  {
    value: "accept-edits",
    label: "接受编辑",
    hint: "自动批准工作区文件编辑，命令遵循 CLI 规则",
    icon: <EditOutlined />,
  },
  {
    value: "plan",
    label: "仅计划",
    hint: "只读规划分析，不直接修改仓库",
    icon: <FileSearchOutlined />,
  },
  {
    value: "full",
    label: "完全访问",
    hint: "跳过所有权限提示（--dangerously-skip-permissions）",
    icon: <ExclamationCircleOutlined />,
    tone: "danger",
  },
  {
    value: "custom",
    label: "自定义",
    hint: "遵循 ~/.gemini/antigravity-cli/settings.json 规则",
    icon: <SettingOutlined />,
  },
];

const PILL_LABEL: Record<AntigravityPermissionMode, string> = {
  auto: "沙箱自动",
  "accept-edits": "接受编辑",
  plan: "仅计划",
  full: "完全访问",
  custom: "自定义",
};

/**
 * Antigravity CLI Composer 底栏权限模式选择器（对齐 Codex / Claude 输入栏样式）。
 * 写入与「工作台配置 → 引擎与默认权限 → Antigravity」同源的 `wise.antigravityDefaultSettings.v1`；
 * 对下一次 `agy -p` 执行生效。
 */
export function AntigravityPermissionModeBadge({ iconOnly = false }: { iconOnly?: boolean }) {
  const settings = useAntigravityDefaultSettingsSetting();
  const [open, setOpen] = useState(false);
  const mode = settings.effectivePermissionMode;

  const handleSelect = useCallback(
    async (next: AntigravityPermissionMode) => {
      if (next === mode && settings.permissionMode != null) {
        setOpen(false);
        return;
      }
      try {
        await settings.savePermissionMode(next);
        setOpen(false);
      } catch {
        // savePermissionMode 已 toast
      }
    },
    [mode, settings],
  );

  if (settings.loading && !settings.value) {
    return <Spin size="small" style={{ marginLeft: 2 }} />;
  }

  const activeTone = mode === "full" ? "danger" : "default";

  return (
    <Popover
      trigger="click"
      placement="topLeft"
      open={open}
      onOpenChange={setOpen}
      arrow={false}
      overlayClassName="app-codex-permission-mode-popover"
      content={
        <div
          className="app-codex-permission-mode-menu"
          role="menu"
          aria-label="Antigravity CLI 权限模式"
        >
          <div className="app-codex-permission-mode-menu__header">
            Antigravity CLI 应如何批准操作？
          </div>
          {PRESET_OPTIONS.map((opt) => {
            const selected = opt.value === mode;
            return (
              <button
                title={`${opt.label}：${opt.hint}`}
                key={opt.value}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={`app-codex-permission-mode-menu__item${selected ? " is-selected" : ""}${
                  opt.tone === "danger" ? " is-danger" : ""
                }`}
                disabled={settings.saving}
                onClick={() => void handleSelect(opt.value)}
              >
                <span className="app-codex-permission-mode-menu__icon">{opt.icon}</span>
                <span className="app-codex-permission-mode-menu__text">
                  <span className="app-codex-permission-mode-menu__label">{opt.label}</span>
                  <span className="app-codex-permission-mode-menu__hint">{opt.hint}</span>
                </span>
                {selected ? (
                  <CheckOutlined className="app-codex-permission-mode-menu__check" />
                ) : null}
              </button>
            );
          })}
        </div>
      }
    >
      <button
        type="button"
        className={`app-codex-permission-mode-pill app-codex-permission-mode-pill--${activeTone}${
          iconOnly ? " app-codex-permission-mode-pill--icon-only" : ""
        }`}
        data-antigravity-permission-mode={mode}
        aria-label={`Antigravity 权限：${PILL_LABEL[mode]}`}
        title={PILL_LABEL[mode]}
        disabled={settings.saving}
      >
        {mode === "full" ? <ExclamationCircleOutlined /> : <SafetyCertificateOutlined />}
        {iconOnly ? null : (
          <span className="app-codex-permission-mode-pill__label">{PILL_LABEL[mode]}</span>
        )}
      </button>
    </Popover>
  );
}
