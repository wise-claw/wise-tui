import {
  readWindowScopedUiStorage,
  writeWindowScopedUiStorage,
} from "../../utils/windowScopedStorage";

export type InspectorSectionId = "quickActions" | "memos" | "todos" | "repositorySession";

const STORAGE_KEYS: Record<InspectorSectionId, string> = {
  quickActions: "wise.rightPanel.quickActionsCollapsed",
  memos: "wise.rightPanel.memosCollapsed",
  todos: "wise.rightPanel.todosCollapsed",
  repositorySession: "wise.rightPanel.repositorySessionCollapsed",
};

export function readInspectorSectionCollapsedFromStorage(sectionId: InspectorSectionId): boolean {
  return readWindowScopedUiStorage(STORAGE_KEYS[sectionId]) === "1";
}

export function writeInspectorSectionCollapsedToStorage(
  sectionId: InspectorSectionId,
  collapsed: boolean,
): void {
  writeWindowScopedUiStorage(STORAGE_KEYS[sectionId], collapsed ? "1" : "0");
}
