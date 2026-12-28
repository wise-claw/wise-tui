import {
  readWindowScopedUiStorage,
  writeWindowScopedUiStorage,
} from "../../utils/windowScopedStorage";

const LEFT_FILES_EXPLORER_COLLAPSED_KEY = "wise.leftPanel.filesExplorerCollapsed.v2";
const LEFT_WORKSPACE_LIST_COLLAPSED_KEY = "wise.leftPanel.workspaceListCollapsed";
const LEFT_MONITOR_PANEL_COLLAPSED_KEY = "wise.leftPanel.monitorPanelCollapsed";
const LEFT_REQUIREMENTS_PANEL_COLLAPSED_KEY = "wise.leftPanel.requirementsPanelCollapsed";
const LEFT_BOTTOM_TAB_KEY = "wise.leftPanel.bottomTab";

export function readLeftFilesExplorerCollapsedFromStorage(): boolean {
  return readWindowScopedUiStorage(LEFT_FILES_EXPLORER_COLLAPSED_KEY) !== "0";
}

export function writeLeftFilesExplorerCollapsedToStorage(collapsed: boolean): void {
  writeWindowScopedUiStorage(LEFT_FILES_EXPLORER_COLLAPSED_KEY, collapsed ? "1" : "0");
}

export function readLeftWorkspaceListCollapsedFromStorage(): boolean {
  return readWindowScopedUiStorage(LEFT_WORKSPACE_LIST_COLLAPSED_KEY) === "1";
}

export function writeLeftWorkspaceListCollapsedToStorage(collapsed: boolean): void {
  writeWindowScopedUiStorage(LEFT_WORKSPACE_LIST_COLLAPSED_KEY, collapsed ? "1" : "0");
}

export function readLeftMonitorPanelCollapsedFromStorage(): boolean {
  return readWindowScopedUiStorage(LEFT_MONITOR_PANEL_COLLAPSED_KEY) === "1";
}

export function writeLeftMonitorPanelCollapsedToStorage(collapsed: boolean): void {
  writeWindowScopedUiStorage(LEFT_MONITOR_PANEL_COLLAPSED_KEY, collapsed ? "1" : "0");
}

export function readLeftRequirementsPanelCollapsedFromStorage(): boolean {
  return readWindowScopedUiStorage(LEFT_REQUIREMENTS_PANEL_COLLAPSED_KEY) === "1";
}

export function writeLeftRequirementsPanelCollapsedToStorage(collapsed: boolean): void {
  writeWindowScopedUiStorage(LEFT_REQUIREMENTS_PANEL_COLLAPSED_KEY, collapsed ? "1" : "0");
}

export type LeftBottomTab = "git" | "files";

export function readLeftBottomTabFromStorage(): LeftBottomTab {
  const stored = readWindowScopedUiStorage(LEFT_BOTTOM_TAB_KEY);
  if (stored === "git") return "git";
  return "files";
}

export function writeLeftBottomTabToStorage(tab: LeftBottomTab): void {
  writeWindowScopedUiStorage(LEFT_BOTTOM_TAB_KEY, tab);
}
