import { useMemo } from "react";
import { Select } from "antd";
import type { ClaudeSession } from "../../types";
import type { PaneCount, PaneSlot } from "../../constants/mainLayoutWidths";
import { markPaneActive } from "../../stores/activePaneIndexStore";
import { useClaudeSessionsStructureSnapshot } from "../../stores/claudeSessionsLiveStore";
import {
  resolveSidebarSessionTitle,
  sidebarSessionPreferenceKey,
  useSidebarSessionPreferences,
  type SidebarSessionPreference,
} from "../../stores/sidebarSessionPreferencesStore";
import {
  buildPaneSessionOptions,
  filterPaneSessionOptions,
  type PaneSessionOption,
} from "../../utils/paneSessionOptions";
import { getSessionPreview } from "./claudeChatHelpers";
import { WorkspaceSessionRowStatusSlot } from "../LeftSidebar/WorkspaceSessionRowStatus";

export interface PaneSessionPickerProps {
  value: string | undefined;
  options: PaneSessionOption[];
  onSelect: (sessionId: string) => void;
}

/** 左栏展开并停留在「文件」视图时，顶栏会话标题改用可搜索会话选择器。 */
export function shouldShowLeftFilesSessionPicker(input: {
  collapsed: boolean;
  leftSidebarFilesActive: boolean;
  hasSessionSelector: boolean;
  canSwitchSession: boolean;
  hasSessionContext: boolean;
}): boolean {
  return (
    !input.collapsed &&
    !input.hasSessionSelector &&
    input.leftSidebarFilesActive &&
    input.canSwitchSession &&
    input.hasSessionContext
  );
}

/** antd Select 会把原始选项放进 flatten 项的 `data` 字段，兼容直接读取字段的场景。 */
export function resolvePaneSessionOptionStatus(
  option: unknown,
): PaneSessionOption["status"] {
  const candidate = option as {
    status?: PaneSessionOption["status"];
    data?: { status?: PaneSessionOption["status"] };
  };
  return candidate.data?.status ?? candidate.status ?? "idle";
}

/** 顶栏可搜索会话切换器（第二屏、收起态第一屏与左栏文件视图共用）。 */
export function PaneSessionPicker({ value, options, onSelect }: PaneSessionPickerProps) {
  const selectedOption = useMemo(
    () => options.find((option) => option.value === value),
    [options, value],
  );
  const displayLabel = String(selectedOption?.label ?? "选择会话继续");

  return (
    <div className="app-claude-pane-session-picker" title={displayLabel}>
      <span className="app-claude-pane-session-picker__sizer" aria-hidden="true">
        {displayLabel}
      </span>
      <Select
        size="small"
        variant="borderless"
        showSearch={{ optionFilterProp: "label" }}
        aria-label="选择会话继续"
        placeholder="选择会话继续"
        value={value}
        options={options}
        onChange={onSelect}
        className="app-claude-pane-session-select"
        classNames={{ popup: { root: "app-claude-pane-session-popup" } }}
        getPopupContainer={() =>
          (typeof document !== "undefined"
            ? document.querySelector<HTMLElement>(".ant-app")
            : null) ?? document.body
        }
        popupMatchSelectWidth={320}
        styles={{ popup: { root: { maxWidth: "calc(100vw - 32px)" } } }}
        optionRender={(option) => {
          const status = resolvePaneSessionOptionStatus(option);
          const label = String(option.label ?? "");
          return (
            <span className="app-claude-pane-session-option" title={label}>
              <WorkspaceSessionRowStatusSlot liveStatus={status} />
              <span className="app-claude-pane-session-option__label">{label}</span>
            </span>
          );
        }}
      />
    </div>
  );
}

export function buildCollapsedTopbarSessionOptions(input: {
  sessions: readonly ClaudeSession[];
  currentSession: ClaudeSession | null;
  repositoryPath: string;
  paneCount: PaneCount;
  extraPanes?: readonly PaneSlot[];
  preferences?: Readonly<Record<string, SidebarSessionPreference>>;
}): PaneSessionOption[] {
  const {
    sessions,
    currentSession,
    repositoryPath,
    paneCount,
    extraPanes = [],
    preferences = {},
  } = input;
  const currentSessionId = currentSession?.id ?? "";
  const activeExtraPanes = paneCount > 1 ? extraPanes : [];
  const targetRepositoryPath = currentSession?.repositoryPath?.trim() || repositoryPath.trim();
  const built = buildPaneSessionOptions(sessions, currentSessionId, activeExtraPanes, preferences);
  const filtered = filterPaneSessionOptions(built, targetRepositoryPath).map((option) => ({
    ...option,
    disabled: option.disabled && option.value !== currentSessionId,
  }));
  if (
    currentSession &&
    currentSessionId &&
    !filtered.some((option) => option.value === currentSessionId)
  ) {
    const fallbackLabel = resolveSidebarSessionTitle(
      preferences[sidebarSessionPreferenceKey(targetRepositoryPath, currentSession)],
      getSessionPreview(currentSession),
    );
    return [
      {
        value: currentSessionId,
        repositoryPath: targetRepositoryPath,
        label: fallbackLabel,
        disabled: false,
        status: currentSession.status,
      },
      ...filtered,
    ];
  }
  return filtered;
}

export interface CollapsedTopbarSessionPickerProps {
  currentSession: ClaudeSession | null;
  repositoryPath: string;
  paneIndex: number;
  paneCount: PaneCount;
  extraPanes?: readonly PaneSlot[];
  getClaudeSessions?: () => readonly ClaudeSession[];
  onSwitchSession: (sessionId: string) => void;
}

export function CollapsedTopbarSessionPicker({
  currentSession,
  repositoryPath,
  paneIndex,
  paneCount,
  extraPanes,
  getClaudeSessions,
  onSwitchSession,
}: CollapsedTopbarSessionPickerProps) {
  const liveStructureSessions = useClaudeSessionsStructureSnapshot(true);
  const preferences = useSidebarSessionPreferences();
  const sessions =
    liveStructureSessions.length > 0 ? liveStructureSessions : (getClaudeSessions?.() ?? []);

  const options = useMemo(
    () =>
      buildCollapsedTopbarSessionOptions({
        sessions,
        currentSession,
        repositoryPath,
        paneCount,
        extraPanes,
        preferences,
      }),
    [sessions, currentSession, repositoryPath, paneCount, extraPanes, preferences],
  );

  return (
    <PaneSessionPicker
      value={currentSession?.id}
      options={options}
      onSelect={(sessionId) => {
        markPaneActive(paneIndex);
        onSwitchSession(sessionId);
      }}
    />
  );
}
