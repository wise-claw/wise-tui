import { CodeOutlined, FolderOpenOutlined } from "@ant-design/icons";
import { Button, Dropdown, type MenuProps } from "antd";
import { HoverHint } from "../shared/HoverHint";
import { useRepositoryShortcutHints, withRepositoryShortcutHint } from "../../hooks/useRepositoryShortcutHints";
import { useMemo, useState } from "react";
import type { OpenAppTarget } from "../../types";
import { canOpenAppTarget, openWorkspaceWithOpenAppTarget } from "../../services/openWorkspaceWithPreference";
import { isTerminalOpenAppId } from "../../services/macosTerminal";
import {
  DEFAULT_OPEN_APP_ID,
  DEFAULT_OPEN_APP_TARGETS,
} from "./constants";
import { getKnownOpenAppIcon } from "./openAppIcons";
import { setOpenAppPreference } from "../../services/openAppPreference";
import "./index.css";

// ── Types ──

type OpenTarget = {
  id: string;
  label: string;
  icon: string;
  target: OpenAppTarget;
};

interface Props {
  path: string;
  openTargets?: OpenAppTarget[];
  selectedOpenAppId: string;
  onSelectOpenAppId: (id: string) => void;
  onOpenInTerminal?: () => void;
  onOpenDirectory?: () => void;
}

// ── Helpers ──

function canOpenTarget(target: OpenTarget): boolean {
  return canOpenAppTarget(target.target);
}

export function OpenAppMenu({
  path,
  openTargets,
  selectedOpenAppId,
  onSelectOpenAppId,
  onOpenInTerminal,
  onOpenDirectory,
}: Props) {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const shortcutHints = useRepositoryShortcutHints();
  const availableTargets = useMemo(
    () => (openTargets && openTargets.length > 0 ? openTargets : DEFAULT_OPEN_APP_TARGETS)
      .filter(target => !isTerminalOpenAppId(target.id) && target.kind !== "finder"),
    [openTargets],
  );

  const resolvedOpenAppId =
    availableTargets.find((t) => t.id === selectedOpenAppId)?.id ??
    availableTargets[0]?.id ??
    DEFAULT_OPEN_APP_ID;

  const resolvedTargets: OpenTarget[] = useMemo(
    () =>
      availableTargets.map((target) => ({
        id: target.id,
        label: target.label,
        icon: getKnownOpenAppIcon(target.id) ?? "",
        target,
      })),
    [availableTargets],
  );

  const selectedTarget =
    resolvedTargets.find((t) => t.id === resolvedOpenAppId) ??
    resolvedTargets[0] ??
    null;

  const canOpen = selectedTarget ? canOpenTarget(selectedTarget) : false;
  const openLabel = canOpen
    ? `在 ${selectedTarget.label} 中打开`
    : selectedTarget?.target.kind === "command"
      ? "在设置中配置命令"
      : "在设置中配置应用名称";

  async function handleOpen() {
    if (!selectedTarget || !canOpen) return;
    await openWorkspaceWithOpenAppTarget(path, selectedTarget.target);
  }

  async function handleSelect(target: OpenTarget) {
    if (!canOpenTarget(target)) return;
    onSelectOpenAppId(target.id);
    void setOpenAppPreference(target.id);
    setDropdownOpen(false);
    await openWorkspaceWithOpenAppTarget(path, target.target);
  }

  const hasExtraActions = Boolean(onOpenInTerminal || onOpenDirectory);
  const menuItems: NonNullable<MenuProps["items"]> = [
    ...resolvedTargets.map((target) => ({
      key: target.id,
      label: (
        <div className="app-open-app-option">
          <img
            className="app-open-app-option-icon"
            src={target.icon}
            alt=""
            aria-hidden
          />
          <span>{target.label}</span>
        </div>
      ),
      disabled: !canOpenTarget(target),
    })),
    ...(hasExtraActions ? [{ type: "divider" as const }] : []),
    ...(onOpenInTerminal
      ? [
          {
            key: "__open-in-terminal__",
            label: (
              <div className="app-open-app-option">
                <CodeOutlined className="app-open-app-option-icon" aria-hidden />
                <span>在外部终端打开</span>
              </div>
            ),
            disabled: !path,
          },
        ]
      : []),
    ...(onOpenDirectory
      ? [
          {
            key: "__open-directory__",
            label: (
              <div className="app-open-app-option">
                <FolderOpenOutlined className="app-open-app-option-icon" aria-hidden />
                <span>在访达中打开目录</span>
              </div>
            ),
            disabled: !path,
          },
        ]
      : []),
  ];

  return (
    <div className="app-open-app-menu">
      <HoverHint title={withRepositoryShortcutHint(canOpen ? `${openLabel}（右键切换 IDE）` : openLabel, shortcutHints.editor)}>
        <Button
          type="text"
          size="small"
          className="app-open-app-btn"
          onClick={handleOpen}
          onContextMenu={(event) => {
            event.preventDefault();
            setDropdownOpen(true);
          }}
          disabled={!canOpen}
        >
          {selectedTarget && (
            <img
              className="app-open-app-btn-icon"
              src={selectedTarget.icon}
              alt=""
              aria-hidden
            />
          )}
        </Button>
      </HoverHint>
      <Dropdown
        menu={{
          items: menuItems,
          onClick: ({ key }) => {
            if (key === "__open-in-terminal__") {
              setDropdownOpen(false);
              onOpenInTerminal?.();
              return;
            }
            if (key === "__open-directory__") {
              setDropdownOpen(false);
              onOpenDirectory?.();
              return;
            }
            const target = resolvedTargets.find((t) => t.id === key);
            if (target) void handleSelect(target);
          },
        }}
        placement="bottomLeft"
        trigger={["click"]}
        open={dropdownOpen}
        onOpenChange={setDropdownOpen}
        rootClassName="app-open-app-dropdown"
      >
        <Button
          title="更多打开方式（编辑器 / 终端 / 目录）"
          type="text"
          size="small"
          className="app-open-app-chevron"
          aria-label="更多打开方式"
        >
          <svg viewBox="0 0 16 16" fill="none" width="12" height="12">
            <path d="M4 6L8 10L12 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </Button>
      </Dropdown>
    </div>
  );
}
