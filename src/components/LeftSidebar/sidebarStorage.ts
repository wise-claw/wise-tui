const LEFT_FILES_EXPLORER_COLLAPSED_KEY = "wise.leftPanel.filesExplorerCollapsed";
const LEFT_WORKSPACE_LIST_COLLAPSED_KEY = "wise.leftPanel.workspaceListCollapsed";
const LEFT_MONITOR_PANEL_COLLAPSED_KEY = "wise.leftPanel.monitorPanelCollapsed";
const LEFT_REQUIREMENTS_PANEL_COLLAPSED_KEY = "wise.leftPanel.requirementsPanelCollapsed";
const LEFT_BOTTOM_TAB_KEY = "wise.leftPanel.bottomTab";

export function readLeftFilesExplorerCollapsedFromStorage(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(LEFT_FILES_EXPLORER_COLLAPSED_KEY) === "1";
}

export function writeLeftFilesExplorerCollapsedToStorage(collapsed: boolean): void {
  try {
    window.localStorage.setItem(LEFT_FILES_EXPLORER_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    /* ignore quota / private mode */
  }
}

export function readLeftWorkspaceListCollapsedFromStorage(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(LEFT_WORKSPACE_LIST_COLLAPSED_KEY) === "1";
}

export function writeLeftWorkspaceListCollapsedToStorage(collapsed: boolean): void {
  try {
    window.localStorage.setItem(LEFT_WORKSPACE_LIST_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    /* ignore quota / private mode */
  }
}

export function readLeftMonitorPanelCollapsedFromStorage(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(LEFT_MONITOR_PANEL_COLLAPSED_KEY) === "1";
}

export function writeLeftMonitorPanelCollapsedToStorage(collapsed: boolean): void {
  try {
    window.localStorage.setItem(LEFT_MONITOR_PANEL_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    /* ignore quota / private mode */
  }
}

export function readLeftRequirementsPanelCollapsedFromStorage(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(LEFT_REQUIREMENTS_PANEL_COLLAPSED_KEY) === "1";
}

export function writeLeftRequirementsPanelCollapsedToStorage(collapsed: boolean): void {
  try {
    window.localStorage.setItem(LEFT_REQUIREMENTS_PANEL_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    /* ignore quota / private mode */
  }
}

function getStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis.localStorage !== "undefined" && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    /* ignore restricted storage */
  }
  return null;
}

export type LeftBottomTab = "git" | "files";

export function readLeftBottomTabFromStorage(): LeftBottomTab {
  const storage = getStorage();
  if (!storage) return "files";
  const stored = storage.getItem(LEFT_BOTTOM_TAB_KEY);
  if (stored === "git") return "git";
  return "files";
}

export function writeLeftBottomTabToStorage(tab: LeftBottomTab): void {
  try {
    getStorage()?.setItem(LEFT_BOTTOM_TAB_KEY, tab);
  } catch {
    /* ignore quota / private mode */
  }
}
