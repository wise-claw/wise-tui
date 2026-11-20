import type { LeftSidebarProps } from "./types";
import { monitorSessionsOverviewFingerprint } from "../../hooks/useMonitorSessionsForOverview";

export type LeftSidebarContentProps = Omit<
  LeftSidebarProps,
  "dark" | "collapsed" | "siderWidth" | "parked" | "onOpenActiveRepositoryFile"
>;

function monitorTaskItemsFingerprint(
  items: LeftSidebarProps["sessionConversationTaskItems"],
): string {
  if (!items?.length) return "0";
  return items
    .map((item) => `${item.key}|${item.status}|${item.updatedAt}`)
    .join("\n");
}

function employeeMonitorItemsFingerprint(
  items: LeftSidebarProps["employeeMonitorItems"],
): string {
  if (!items?.length) return "0";
  return items
    .map((item) => `${item.employeeId}|${item.status}|${item.name}`)
    .join("\n");
}

function teamMonitorItemsFingerprint(
  items: LeftSidebarProps["teamMonitorItems"],
): string {
  if (!items?.length) return "0";
  return items
    .map((item) => `${item.workflowId}|${item.status}|${item.workflowName}`)
    .join("\n");
}

function shouldBustSidebarOnActiveSessionIdChange(
  prev: LeftSidebarContentProps,
  next: LeftSidebarContentProps,
): boolean {
  if (prev.activeSessionId === next.activeSessionId) {
    return false;
  }
  // 工作区会话树用 activeSessionId 画选中高亮；跳过重渲染会导致要点两次才看起来切过去。
  if (prev.showLeftSidebarWorkspaceList || next.showLeftSidebarWorkspaceList) {
    return true;
  }
  if (prev.showLeftSidebarMonitorPanel || next.showLeftSidebarMonitorPanel) {
    return true;
  }
  if (prev.historyDrawerSessionId !== next.historyDrawerSessionId) {
    return true;
  }
  if (prev.monitorActiveTarget !== next.monitorActiveTarget) {
    return true;
  }
  if (
    next.activeWorkspaceFocus === "repository" &&
    next.activeRepositoryId != null &&
    prev.activeRepositoryId === next.activeRepositoryId &&
    prev.activeProjectId === next.activeProjectId &&
    prev.activeWorkspaceFocus === next.activeWorkspaceFocus
  ) {
    return false;
  }
  if (
    next.activeWorkspaceFocus === "project" &&
    prev.activeWorkspaceFocus === next.activeWorkspaceFocus &&
    prev.activeProjectId === next.activeProjectId &&
    prev.activeRepositoryId === next.activeRepositoryId
  ) {
    return false;
  }
  return true;
}

/** 侧栏内容 props memo：不含 `dark` / `collapsed` 等壳层字段。 */
export function areLeftSidebarContentPropsEqual(
  prev: LeftSidebarContentProps,
  next: LeftSidebarContentProps,
): boolean {
  if (prev === next) return true;
  if (prev.executionToolsEngine !== next.executionToolsEngine) return false;
  if (prev.executionToolsSessionId !== next.executionToolsSessionId) return false;
  if (prev.executionToolsRepositoryPath !== next.executionToolsRepositoryPath) return false;
  if (prev.sessionsStructureKey !== next.sessionsStructureKey) return false;
  if (
    prev.monitorPanelSessions !== next.monitorPanelSessions &&
    monitorSessionsOverviewFingerprint(prev.monitorPanelSessions ?? []) !==
      monitorSessionsOverviewFingerprint(next.monitorPanelSessions ?? [])
  ) {
    return false;
  }
  if (
    prev.sessionConversationTaskItems !== next.sessionConversationTaskItems &&
    monitorTaskItemsFingerprint(prev.sessionConversationTaskItems) !==
      monitorTaskItemsFingerprint(next.sessionConversationTaskItems)
  ) {
    return false;
  }
  if (
    prev.employeeMonitorItems !== next.employeeMonitorItems &&
    employeeMonitorItemsFingerprint(prev.employeeMonitorItems) !==
      employeeMonitorItemsFingerprint(next.employeeMonitorItems)
  ) {
    return false;
  }
  if (shouldBustSidebarOnActiveSessionIdChange(prev, next)) return false;
  if (prev.activeProjectId !== next.activeProjectId) return false;
  if (prev.activeRepositoryId !== next.activeRepositoryId) return false;
  if (prev.activeWorkspaceFocus !== next.activeWorkspaceFocus) return false;
  if (prev.showLeftSidebarMonitorPanel !== next.showLeftSidebarMonitorPanel) return false;
  if (prev.showLeftSidebarWorkspaceList !== next.showLeftSidebarWorkspaceList) return false;
  if (prev.showLeftSidebarRequirementsPanel !== next.showLeftSidebarRequirementsPanel) return false;
  if (
    prev.leftSidebarSectionOrder !== next.leftSidebarSectionOrder &&
    JSON.stringify(prev.leftSidebarSectionOrder ?? null) !==
      JSON.stringify(next.leftSidebarSectionOrder ?? null)
  ) {
    return false;
  }
  if (prev.workspaceListPlacement !== next.workspaceListPlacement) return false;
  if (prev.showRepositoryIconBadgesInWorkspaceList !== next.showRepositoryIconBadgesInWorkspaceList) {
    return false;
  }
  if (prev.historyDrawerSessionId !== next.historyDrawerSessionId) return false;
  if (prev.monitorActiveTarget !== next.monitorActiveTarget) return false;
  if (
    prev.teamMonitorItems !== next.teamMonitorItems &&
    teamMonitorItemsFingerprint(prev.teamMonitorItems) !==
      teamMonitorItemsFingerprint(next.teamMonitorItems)
  ) {
    return false;
  }
  if (prev.repositoryMemberMonitorItems !== next.repositoryMemberMonitorItems) return false;
  if (prev.projects !== next.projects) return false;
  if (prev.repositories !== next.repositories) return false;
  if (prev.repositoryChildrenByParentPath !== next.repositoryChildrenByParentPath) return false;
  if (prev.floatingRepositories !== next.floatingRepositories) return false;
  if (prev.workspaceRepositoryOrder !== next.workspaceRepositoryOrder) {
    const a = prev.workspaceRepositoryOrder ?? [];
    const b = next.workspaceRepositoryOrder ?? [];
    if (a.length !== b.length || a.some((id, i) => id !== b[i])) return false;
  }
  if (prev.hiddenWorkspaceRepositoryIds !== next.hiddenWorkspaceRepositoryIds) {
    const a = prev.hiddenWorkspaceRepositoryIds ?? [];
    const b = next.hiddenWorkspaceRepositoryIds ?? [];
    if (a.length !== b.length || a.some((id, i) => id !== b[i])) return false;
  }
  if (prev.repositoryMainSessionBindings !== next.repositoryMainSessionBindings) return false;
  if (prev.pinnedProjectIds !== next.pinnedProjectIds) return false;
  if (prev.leftSidebarHubQuickEntryIds !== next.leftSidebarHubQuickEntryIds) return false;
  if (prev.executionEnvironmentDispatchHistoryDays !== next.executionEnvironmentDispatchHistoryDays) return false;
  if (prev.hideEmployeeUi !== next.hideEmployeeUi) return false;
  if (prev.mcpHubActive !== next.mcpHubActive) return false;
  if (prev.skillsHubActive !== next.skillsHubActive) return false;
  if (prev.automationHubActive !== next.automationHubActive) return false;
  if (prev.assistantsHubActive !== next.assistantsHubActive) return false;
  if (prev.claudePluginsHubActive !== next.claudePluginsHubActive) return false;
  if (prev.authorDisabled !== next.authorDisabled) return false;
  if (prev.workspaceCreateRequest !== next.workspaceCreateRequest) return false;
  if (prev.standaloneRepoAddRequest !== next.standaloneRepoAddRequest) return false;
  if (prev.gitPanelPlacement !== next.gitPanelPlacement) return false;
  if (prev.filesPanelPlacement !== next.filesPanelPlacement) return false;
  if (prev.repoPanelSplitMode !== next.repoPanelSplitMode) return false;
  if (prev.activeRepositoryPath !== next.activeRepositoryPath) return false;
  if (prev.activeRepositoryName !== next.activeRepositoryName) return false;
  if (prev.repoPanelRightRailAvailable !== next.repoPanelRightRailAvailable) return false;
  if (prev.fileTreeRailOpen !== next.fileTreeRailOpen) return false;
  return true;
}

/** 侧栏 memo：流式正文增长时 `sessions` 引用会变，但结构指纹不变则跳过重渲染。 */
export function areLeftSidebarPropsEqual(
  prev: LeftSidebarProps,
  next: LeftSidebarProps,
): boolean {
  if (prev.dark !== next.dark) return false;
  if (prev.collapsed !== next.collapsed) return false;
  if (prev.parked !== next.parked) return false;
  if (prev.siderWidth !== next.siderWidth) return false;
  return areLeftSidebarContentPropsEqual(prev, next);
}
