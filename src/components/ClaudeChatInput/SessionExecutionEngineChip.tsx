import { Dropdown, Menu, type MenuProps } from "antd";
import { HoverHint } from "../shared/HoverHint";
import { useMemo, useState } from "react";
import {
  isSessionExecutionEngine,
  SESSION_EXECUTION_ENGINE_LABELS,
  SESSION_EXECUTION_ENGINES_OFFERED,
  type SessionExecutionEngine,
} from "../../constants/sessionExecutionEngine";
import {
  isExecutionEngineVisible,
  useExecutionEngineVisibility,
} from "../../hooks/useExecutionEngineVisibility";
import { ExecutionEnvironmentDropdownHeader } from "./ExecutionEnvironmentDropdownHeader";
import { ExecutionEnvironmentVisibilityEditor } from "./ExecutionEnvironmentVisibilityEditor";

interface PickerSectionProps {
  engine: SessionExecutionEngine;
  codexAvailable?: boolean;
  cursorAvailable?: boolean;
  geminiAvailable?: boolean;
  opencodeAvailable?: boolean;
  qoderAvailable?: boolean;
  antigravityAvailable?: boolean;
  deepseekAvailable?: boolean;
  codebuddyAvailable?: boolean;
  onEngineChange?: (engine: SessionExecutionEngine) => void;
  onOpenExecutionEnvironment?: () => void;
}

interface ChipProps extends PickerSectionProps {
  disabled?: boolean;
  className?: string;
}

function isEngineAvailable(
  key: SessionExecutionEngine,
  codexAvailable: boolean,
  cursorAvailable: boolean,
  geminiAvailable: boolean,
  opencodeAvailable: boolean,
  qoderAvailable: boolean,
  antigravityAvailable: boolean,
  deepseekAvailable: boolean,
  codebuddyAvailable: boolean,
): boolean {
  if (key === "codex" || key === "codex-rpc") return codexAvailable;
  if (key === "cursor") return cursorAvailable;
  if (key === "gemini") return geminiAvailable;
  if (key === "opencode") return opencodeAvailable;
  if (key === "qoder") return qoderAvailable;
  if (key === "antigravity") return antigravityAvailable;
  if (key === "deepseek") return deepseekAvailable;
  if (key === "codebuddy") return codebuddyAvailable;
  return true;
}

function visibleExecutionEngines(
  cursorAvailable: boolean,
): readonly SessionExecutionEngine[] {
  return SESSION_EXECUTION_ENGINES_OFFERED.filter((key) => {
    if (key === "cursor" && !cursorAvailable) return false;
    return true;
  });
}

export function listInstalledExecutionEngines({
  codexAvailable = true,
  cursorAvailable = true,
  geminiAvailable = false,
  opencodeAvailable = false,
  qoderAvailable = false,
  antigravityAvailable = false,
  deepseekAvailable = false,
  codebuddyAvailable = false,
  engines,
}: {
  codexAvailable?: boolean;
  cursorAvailable?: boolean;
  geminiAvailable?: boolean;
  opencodeAvailable?: boolean;
  qoderAvailable?: boolean;
  antigravityAvailable?: boolean;
  deepseekAvailable?: boolean;
  codebuddyAvailable?: boolean;
  engines?: readonly SessionExecutionEngine[];
}): SessionExecutionEngine[] {
  const candidates = engines ?? visibleExecutionEngines(cursorAvailable);
  return candidates.filter((key) => {
    if (key === "claude") return true;
    return isEngineAvailable(
      key,
      codexAvailable,
      cursorAvailable,
      geminiAvailable,
      opencodeAvailable,
      qoderAvailable,
      antigravityAvailable,
      deepseekAvailable,
      codebuddyAvailable,
    );
  });
}

export function buildSessionExecutionEngineMenuItems({
  engine,
  codexAvailable = true,
  cursorAvailable = true,
  geminiAvailable = false,
  opencodeAvailable = false,
  qoderAvailable = false,
  antigravityAvailable = false,
  deepseekAvailable = false,
  codebuddyAvailable = false,
  engines,
  hiddenEngines,
}: PickerSectionProps & {
  engines?: readonly SessionExecutionEngine[];
  hiddenEngines?: ReadonlySet<SessionExecutionEngine>;
}): MenuProps["items"] {
  const installedEngines = listInstalledExecutionEngines({
    codexAvailable,
    cursorAvailable,
    geminiAvailable,
    opencodeAvailable,
    qoderAvailable,
    antigravityAvailable,
    deepseekAvailable,
    codebuddyAvailable,
    engines,
  });
  return installedEngines
    .filter((key) => isExecutionEngineVisible(key, hiddenEngines))
    .map((key) => {
    const itemMeta = SESSION_EXECUTION_ENGINE_LABELS[key];
    const isSelected = engine === key;

    return {
      key,
      className: `app-claude-connection-kind-menu-item-wrapper ${isSelected ? "app-claude-connection-kind-menu-item-wrapper--selected" : ""}`,
      label: (
        <div
          className={`app-claude-connection-kind-menu-item ${
            isSelected ? "app-claude-connection-kind-menu-item--selected" : ""
          }`}
        >
          <div className="app-claude-connection-kind-menu-item__icon-wrap">
            {key === "claude" ? (
              <svg className="app-claude-connection-kind-menu-item__icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="4 17 10 11 4 5" />
                <line x1="12" y1="19" x2="20" y2="19" />
              </svg>
            ) : key === "codex" || key === "codex-rpc" ? (
              <svg className="app-claude-connection-kind-menu-item__icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="12 2 2 7 12 12 22 7 12 2" />
                <polyline points="2 17 12 22 22 17" />
                <polyline points="2 12 12 17 22 12" />
              </svg>
            ) : (
              <svg className="app-claude-connection-kind-menu-item__icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" />
                <path d="M12 12l8-4.5" />
                <path d="M12 12v9" />
                <path d="M12 12L4 7.5" />
              </svg>
            )}
          </div>
          <div className="app-claude-connection-kind-menu-item__body">
            <div className="app-claude-connection-kind-menu-item__title-row">
              <span className="app-claude-connection-kind-menu-item__title">{itemMeta.title}</span>
              {key === "claude" ? (
                <span className="app-claude-connection-kind-menu-item__badge">默认</span>
              ) : null}
              {key === "codex" || key === "codex-rpc" ? (
                <span className="app-claude-connection-kind-menu-item__badge app-claude-connection-kind-menu-item__badge--codex">本地</span>
              ) : null}
              {key === "cursor" ? (
                <span className="app-claude-connection-kind-menu-item__badge app-claude-connection-kind-menu-item__badge--cursor">CLI</span>
              ) : null}
              {(key === "gemini" || key === "opencode" || key === "qoder" || key === "antigravity" || key === "deepseek" || key === "codebuddy") ? (
                <span className="app-claude-connection-kind-menu-item__badge app-claude-connection-kind-menu-item__badge--codex">本地</span>
              ) : null}
            </div>
            <span className="app-claude-connection-kind-menu-item__desc">
              {itemMeta.description}
            </span>
          </div>
          <div className="app-claude-connection-kind-menu-item__action-wrap">
            {isSelected ? (
              <svg className="app-claude-connection-kind-menu-item__checkmark" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : null}
          </div>
        </div>
      ),
    };
  });
}

export function SessionExecutionEnginePickerSection({
  engine,
  codexAvailable = true,
  cursorAvailable = true,
  geminiAvailable = false,
  opencodeAvailable = false,
  qoderAvailable = false,
  antigravityAvailable = false,
  deepseekAvailable = false,
  codebuddyAvailable = false,
  onEngineChange,
  onOpenExecutionEnvironment,
}: PickerSectionProps) {
  const [editingVisibility, setEditingVisibility] = useState(false);
  const { hiddenEngines, setEngineVisible, showAllEngines } = useExecutionEngineVisibility();
  const installedEngines = useMemo(
    () =>
      listInstalledExecutionEngines({
        codexAvailable,
        cursorAvailable,
        geminiAvailable,
        opencodeAvailable,
        qoderAvailable,
        antigravityAvailable,
        deepseekAvailable,
        codebuddyAvailable,
      }),
    [
      codexAvailable,
      cursorAvailable,
      geminiAvailable,
      opencodeAvailable,
      qoderAvailable,
      antigravityAvailable,
      deepseekAvailable,
      codebuddyAvailable,
    ],
  );
  const menuItems = useMemo(
    () =>
      buildSessionExecutionEngineMenuItems({
        engine,
        codexAvailable,
        cursorAvailable,
        geminiAvailable,
        opencodeAvailable,
        qoderAvailable,
        antigravityAvailable,
        deepseekAvailable,
        codebuddyAvailable,
        hiddenEngines,
      }),
    [
      codexAvailable,
      cursorAvailable,
      geminiAvailable,
      opencodeAvailable,
      qoderAvailable,
      antigravityAvailable,
      deepseekAvailable,
      codebuddyAvailable,
      engine,
      hiddenEngines,
    ],
  );

  return (
    <>
      <ExecutionEnvironmentDropdownHeader
        editingVisibility={editingVisibility}
        onToggleEditingVisibility={
          installedEngines.length > 1
            ? () => setEditingVisibility((prev) => !prev)
            : undefined
        }
        onOpenConfig={onOpenExecutionEnvironment}
      />
      {editingVisibility ? (
        <ExecutionEnvironmentVisibilityEditor
          installedEngines={installedEngines}
          hiddenEngines={hiddenEngines}
          onToggleVisible={setEngineVisible}
          onShowAll={showAllEngines}
        />
      ) : (
        <Menu
          className="app-composer-runtime-settings-menu"
          items={menuItems}
          selectable
          selectedKeys={[engine]}
          onClick={({ key }) => {
            if (typeof key === "string" && isSessionExecutionEngine(key) && key !== engine) {
              onEngineChange?.(key);
            }
          }}
        />
      )}
    </>
  );
}

export function SessionExecutionEngineChip({
  engine,
  codexAvailable = true,
  cursorAvailable = true,
  geminiAvailable = false,
  opencodeAvailable = false,
  qoderAvailable = false,
  antigravityAvailable = false,
  deepseekAvailable = false,
  codebuddyAvailable = false,
  onEngineChange,
  onOpenExecutionEnvironment,
  disabled = false,
  className,
}: ChipProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [editingVisibility, setEditingVisibility] = useState(false);
  const { hiddenEngines, setEngineVisible, showAllEngines } = useExecutionEngineVisibility();
  const meta = SESSION_EXECUTION_ENGINE_LABELS[engine];
  const interactive = Boolean(onEngineChange) && !disabled;
  const engineReady = isEngineAvailable(
    engine,
    codexAvailable,
    cursorAvailable,
    geminiAvailable,
    opencodeAvailable,
    qoderAvailable,
    antigravityAvailable,
    deepseekAvailable,
    codebuddyAvailable,
  );
  const installedEngines = useMemo(
    () =>
      listInstalledExecutionEngines({
        codexAvailable,
        cursorAvailable,
        geminiAvailable,
        opencodeAvailable,
        qoderAvailable,
        antigravityAvailable,
        deepseekAvailable,
        codebuddyAvailable,
      }),
    [
      codexAvailable,
      cursorAvailable,
      geminiAvailable,
      opencodeAvailable,
      qoderAvailable,
      antigravityAvailable,
      deepseekAvailable,
      codebuddyAvailable,
    ],
  );

  const menuItems = useMemo(
    () =>
      buildSessionExecutionEngineMenuItems({
        engine,
        codexAvailable,
        cursorAvailable,
        geminiAvailable,
        opencodeAvailable,
        qoderAvailable,
        antigravityAvailable,
        deepseekAvailable,
        codebuddyAvailable,
        hiddenEngines,
      }),
    [
      codexAvailable,
      cursorAvailable,
      geminiAvailable,
      opencodeAvailable,
      qoderAvailable,
      antigravityAvailable,
      deepseekAvailable,
      codebuddyAvailable,
      engine,
      hiddenEngines,
    ],
  );

  const chipTooltip = !engineReady
    ? engine === "cursor"
      ? "Cursor 未就绪；请安装 agent 并 login / 配置 API Key"
      : engine === "gemini"
        ? "未检测到 Gemini CLI；可在下拉菜单中点击「探测」"
        : engine === "opencode"
          ? "未检测到 OpenCode；可在下拉菜单中点击「探测」"
          : engine === "qoder"
            ? "未检测到 Qoder CLI；可在下拉菜单中点击「探测」"
            : engine === "antigravity"
              ? "未检测到 Antigravity CLI；可在下拉菜单中点击「探测」"
              : engine === "codebuddy"
                ? "未检测到 CodeBuddy CLI；可在下拉菜单中点击「探测」"
                : "未检测到 codex；可在下拉菜单中点击「探测」"
    : `执行引擎：${meta.title}；点击切换`;

  const chip = (
    <span
      className={`app-claude-connection-kind-chip${
        interactive ? " app-claude-connection-kind-chip--interactive" : ""
      } app-claude-connection-kind-chip--${engine}${className ? ` ${className}` : ""}`}
      aria-label={chipTooltip}
      aria-haspopup={interactive ? "menu" : undefined}
    >
      {meta.short}
      {interactive ? (
        <svg
          className="app-claude-connection-kind-chip__chevron"
          width="8"
          height="8"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      ) : null}
    </span>
  );

  if (!interactive) {
    return (
      <HoverHint title={chipTooltip} placement="top">
        {chip}
      </HoverHint>
    );
  }

  return (
    <Dropdown
      classNames={{ root: "app-claude-connection-kind-dropdown" }}
      menu={{
        items: menuItems,
        selectable: true,
        selectedKeys: [engine],
        onClick: ({ key }) => {
          if (typeof key === "string" && isSessionExecutionEngine(key) && key !== engine) {
            onEngineChange?.(key);
          }
          setMenuOpen(false);
        },
      }}
      trigger={["click"]}
      placement="top"
      disabled={disabled}
      open={menuOpen}
      onOpenChange={(open) => {
        setMenuOpen(open);
        if (!open) setEditingVisibility(false);
      }}
      popupRender={(menu) => (
        <div className="app-claude-connection-kind-dropdown-container">
          <ExecutionEnvironmentDropdownHeader
            editingVisibility={editingVisibility}
            onToggleEditingVisibility={
              installedEngines.length > 1
                ? () => setEditingVisibility((prev) => !prev)
                : undefined
            }
            onOpenConfig={
              onOpenExecutionEnvironment
                ? () => {
                    setMenuOpen(false);
                    setEditingVisibility(false);
                    onOpenExecutionEnvironment();
                  }
                : undefined
            }
          />
          {editingVisibility ? (
            <ExecutionEnvironmentVisibilityEditor
              installedEngines={installedEngines}
              hiddenEngines={hiddenEngines}
              onToggleVisible={setEngineVisible}
              onShowAll={showAllEngines}
            />
          ) : (
            menu
          )}
        </div>
      )}
    >
      <HoverHint title={chipTooltip} placement="top" open={menuOpen ? false : undefined}>
        <button type="button" className="app-claude-connection-kind-chip-btn">
          {chip}
        </button>
      </HoverHint>
    </Dropdown>
  );
}
