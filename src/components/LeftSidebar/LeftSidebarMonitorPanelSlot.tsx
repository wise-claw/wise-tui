import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { memo, Suspense, useRef, type CSSProperties } from "react";
import type { LeftSidebarProps } from "./types";
import type { ClaudeSession } from "../../types";
import {
  MONITOR_PANEL_HEAD_HEIGHT_PX,
  MONITOR_PANEL_ROW_HEIGHT_PX,
} from "../../constants/monitorPanelLayout";
import { LEFT_SIDEBAR_SCROLLING_CLASS } from "../../constants/leftSidebarScrollPerformance";
import { useMonitorPanelVisibleRows } from "../../hooks/useMonitorPanelVisibleRows";
import { useScrollEndClass } from "../../hooks/useScrollEndClass";
import { prefetchModule } from "../../utils/prefetchModule";

const ProgressMonitorPanel = lazyWithRetry(() =>
  import("../ProgressMonitorPanel").then((module) => ({ default: module.ProgressMonitorPanel })),
);

export type LeftSidebarMonitorPanelSlotProps = {
  visible?: boolean;
  monitorPanelSectionCollapsed: boolean;
  onMonitorPanelSectionCollapsedChange: (collapsed: boolean) => void;
  monitorPanelSessions: ClaudeSession[];
  transcriptSourceSessions: ClaudeSession[];
  employeeMonitorItems: LeftSidebarProps["employeeMonitorItems"];
  repositoryMemberMonitorItems: LeftSidebarProps["repositoryMemberMonitorItems"];
  sessionConversationTaskItems: LeftSidebarProps["sessionConversationTaskItems"];
  showSessionConversationTasks?: boolean;
  executionEnvironmentDispatchHistoryDays?: LeftSidebarProps["executionEnvironmentDispatchHistoryDays"];
  onExecutionEnvironmentDispatchHistoryDaysChange?: LeftSidebarProps["onExecutionEnvironmentDispatchHistoryDaysChange"];
  executionEnvironmentDispatchHistoryDaysSaving?: LeftSidebarProps["executionEnvironmentDispatchHistoryDaysSaving"];
  teamMonitorItems: LeftSidebarProps["teamMonitorItems"];
  activeSessionId: LeftSidebarProps["activeSessionId"];
  monitorActiveTarget: LeftSidebarProps["monitorActiveTarget"];
  onOpenTeamMonitorDetail?: LeftSidebarProps["onOpenTeamMonitorDetail"];
  onOpenEmployeeConfig?: LeftSidebarProps["onOpenEmployeeConfig"];
  onOpenWorkflowConfig?: LeftSidebarProps["onOpenWorkflowConfig"];
  onStopEmployeeMonitor?: LeftSidebarProps["onStopEmployeeMonitor"];
  onStopTeamMonitor?: LeftSidebarProps["onStopTeamMonitor"];
  hideEmployeeUi?: LeftSidebarProps["hideEmployeeUi"];
  onCancelSessionFromMonitor?: LeftSidebarProps["onCancelSessionFromMonitor"];
  onOpenTaskDetailFromMonitor?: LeftSidebarProps["onOpenTaskDetailFromMonitor"];
  onOpenOmcBatchInvocationDetail?: LeftSidebarProps["onOpenOmcBatchInvocationDetail"];
  onCancelOmcDirectBatchInvocation?: LeftSidebarProps["onCancelOmcDirectBatchInvocation"];
  onStopSessionConversationTask?: LeftSidebarProps["onStopSessionConversationTask"];
  onReloadFullDiskTranscript?: LeftSidebarProps["onReloadFullDiskTranscript"];
  onRefreshHistorySessions?: LeftSidebarProps["onRefreshHistorySessions"];
  onCompactSessionHistory?: LeftSidebarProps["onCompactSessionHistory"];
  projectId?: LeftSidebarProps["projectId"];
  historyDrawerSessionId?: LeftSidebarProps["historyDrawerSessionId"];
  onHistoryDrawerSessionIdChange?: LeftSidebarProps["onHistoryDrawerSessionIdChange"];
  onRestoreHistorySessionAsMain?: LeftSidebarProps["onRestoreHistorySessionAsMain"];
  onCreateTerminalEmployeeSession?: LeftSidebarProps["onCreateTerminalEmployeeSession"];
  onResumeSession?: LeftSidebarProps["onResumeSession"];
  onPrepareSessionForMonitorDrawer?: LeftSidebarProps["onPrepareSessionForMonitorDrawer"];
  onRespondToQuestion?: LeftSidebarProps["onRespondToQuestion"];
  onDismissQuestion?: LeftSidebarProps["onDismissQuestion"];
  onRespondToPermission?: LeftSidebarProps["onRespondToPermission"];
  onToggleTodo?: LeftSidebarProps["onToggleTodo"];
  onSendFollowup?: LeftSidebarProps["onSendFollowup"];
  onRestoreRevert?: LeftSidebarProps["onRestoreRevert"];
  onClearFollowups?: LeftSidebarProps["onClearFollowups"];
  onClearRevertItems?: LeftSidebarProps["onClearRevertItems"];
  repositoryMainSessionBindings: LeftSidebarProps["repositoryMainSessionBindings"];
  repositories: LeftSidebarProps["repositories"];
  /** 由 LeftSidebar useMemo 预计算，避免 memo 比较时重复扫描 sessions。 */
  monitorSessionsFingerprint: string;
  transcriptSessionsFingerprint: string;
};

function monitorTaskItemsFingerprint(
  items: LeftSidebarMonitorPanelSlotProps["sessionConversationTaskItems"],
): string {
  if (!items?.length) return "0";
  return items
    .map((item) => `${item.key}|${item.status}|${item.updatedAt}`)
    .join("\n");
}

function employeeMonitorItemsFingerprint(
  items: LeftSidebarMonitorPanelSlotProps["employeeMonitorItems"],
): string {
  if (!items?.length) return "0";
  return items
    .map((item) => `${item.employeeId}|${item.status}|${item.name}`)
    .join("\n");
}

function teamMonitorItemsFingerprint(
  items: LeftSidebarMonitorPanelSlotProps["teamMonitorItems"],
): string {
  if (!items?.length) return "0";
  return items
    .map((item) => `${item.workflowId}|${item.status}|${item.workflowName}`)
    .join("\n");
}

function repositoryMemberMonitorItemsFingerprint(
  items: LeftSidebarMonitorPanelSlotProps["repositoryMemberMonitorItems"],
): string {
  if (!items?.length) return "0";
  return items.map((item) => `${item.repositoryPath}|${item.subagents.length}`).join("\n");
}

function monitorPanelPropsEqual(
  prev: LeftSidebarMonitorPanelSlotProps,
  next: LeftSidebarMonitorPanelSlotProps,
): boolean {
  return (
    prev.visible === next.visible &&
    prev.monitorPanelSectionCollapsed === next.monitorPanelSectionCollapsed &&
    prev.onMonitorPanelSectionCollapsedChange === next.onMonitorPanelSectionCollapsedChange &&
    prev.monitorSessionsFingerprint === next.monitorSessionsFingerprint &&
    prev.transcriptSessionsFingerprint === next.transcriptSessionsFingerprint &&
    employeeMonitorItemsFingerprint(prev.employeeMonitorItems) ===
      employeeMonitorItemsFingerprint(next.employeeMonitorItems) &&
    repositoryMemberMonitorItemsFingerprint(prev.repositoryMemberMonitorItems) ===
      repositoryMemberMonitorItemsFingerprint(next.repositoryMemberMonitorItems) &&
    teamMonitorItemsFingerprint(prev.teamMonitorItems) ===
      teamMonitorItemsFingerprint(next.teamMonitorItems) &&
    prev.activeSessionId === next.activeSessionId &&
    prev.monitorActiveTarget === next.monitorActiveTarget &&
    prev.executionEnvironmentDispatchHistoryDays === next.executionEnvironmentDispatchHistoryDays &&
    prev.executionEnvironmentDispatchHistoryDaysSaving ===
      next.executionEnvironmentDispatchHistoryDaysSaving &&
    prev.hideEmployeeUi === next.hideEmployeeUi &&
    prev.projectId === next.projectId &&
    prev.historyDrawerSessionId === next.historyDrawerSessionId &&
    monitorTaskItemsFingerprint(prev.sessionConversationTaskItems) ===
      monitorTaskItemsFingerprint(next.sessionConversationTaskItems)
  );
}

export const LeftSidebarMonitorPanelSlot = memo(function LeftSidebarMonitorPanelSlot({
  visible = true,
  monitorPanelSectionCollapsed,
  onMonitorPanelSectionCollapsedChange,
  monitorPanelSessions,
  transcriptSourceSessions,
  sessionConversationTaskItems,
  showSessionConversationTasks,
  employeeMonitorItems,
  repositoryMemberMonitorItems,
  teamMonitorItems,
  activeSessionId,
  monitorActiveTarget,
  onOpenTeamMonitorDetail,
  onOpenEmployeeConfig,
  onOpenWorkflowConfig,
  onStopEmployeeMonitor,
  onStopTeamMonitor,
  hideEmployeeUi,
  onCancelSessionFromMonitor,
  onOpenTaskDetailFromMonitor,
  onOpenOmcBatchInvocationDetail,
  onCancelOmcDirectBatchInvocation,
  onStopSessionConversationTask,
  onReloadFullDiskTranscript,
  onRefreshHistorySessions,
  onCompactSessionHistory,
  projectId,
  historyDrawerSessionId,
  onHistoryDrawerSessionIdChange,
  onRestoreHistorySessionAsMain,
  onCreateTerminalEmployeeSession,
  onResumeSession,
  onPrepareSessionForMonitorDrawer,
  onRespondToQuestion,
  onDismissQuestion,
  onRespondToPermission,
  onToggleTodo,
  onSendFollowup,
  onRestoreRevert,
  onClearFollowups,
  onClearRevertItems,
  repositoryMainSessionBindings,
  repositories,
  executionEnvironmentDispatchHistoryDays,
  onExecutionEnvironmentDispatchHistoryDaysChange,
  executionEnvironmentDispatchHistoryDaysSaving,
  monitorSessionsFingerprint: _monitorSessionsFingerprint,
  transcriptSessionsFingerprint: _transcriptSessionsFingerprint,
}: LeftSidebarMonitorPanelSlotProps) {
  const scrollRootRef = useRef<HTMLDivElement>(null);
  const monitorPanelVisibleRows = useMonitorPanelVisibleRows();
  useScrollEndClass(scrollRootRef, LEFT_SIDEBAR_SCROLLING_CLASS, 220, {
    relieveSidePanelPriority: true,
    rebindKey: monitorPanelSectionCollapsed,
  });

  return (
    <div
      className={
        "app-left-sidebar-monitor-panel" +
        (monitorPanelSectionCollapsed ? " app-left-sidebar-monitor-panel--section-collapsed" : "") +
        (!visible ? " app-left-sidebar-monitor-panel--hidden" : "")
      }
      style={
        {
          "--monitor-panel-row-height": `${MONITOR_PANEL_ROW_HEIGHT_PX}px`,
          "--monitor-panel-head-height": `${MONITOR_PANEL_HEAD_HEIGHT_PX}px`,
          "--monitor-panel-max-visible-rows": monitorPanelVisibleRows,
        } as CSSProperties
      }
      hidden={!visible ? true : undefined}
      aria-hidden={!visible ? true : undefined}
    >
      <Suspense fallback={<div role="status">正在加载运行面板…</div>}>
        <ProgressMonitorPanel
          compactSidebarScrollRootRef={scrollRootRef}
          monitorPanelVisibleRows={monitorPanelVisibleRows}
          sectionCollapsed={monitorPanelSectionCollapsed}
          onSectionCollapsedChange={onMonitorPanelSectionCollapsedChange}
          sessions={monitorPanelSessions}
          transcriptSourceSessions={transcriptSourceSessions}
          sessionConversationTaskItems={sessionConversationTaskItems ?? []}
          showSessionConversationTasks={showSessionConversationTasks}
          executionEnvironmentDispatchHistoryDays={executionEnvironmentDispatchHistoryDays}
          onExecutionEnvironmentDispatchHistoryDaysChange={
            onExecutionEnvironmentDispatchHistoryDaysChange
          }
          executionEnvironmentDispatchHistoryDaysSaving={executionEnvironmentDispatchHistoryDaysSaving}
          employeeItems={employeeMonitorItems ?? []}
          repositoryMemberItems={repositoryMemberMonitorItems ?? []}
          teamItems={teamMonitorItems ?? []}
          activeSessionId={activeSessionId}
          activeTarget={monitorActiveTarget}
          onOpenTeamDetail={onOpenTeamMonitorDetail}
          onOpenEmployeeConfig={onOpenEmployeeConfig}
          onOpenWorkflowConfig={onOpenWorkflowConfig}
          onStopEmployee={onStopEmployeeMonitor}
          onStopTeam={onStopTeamMonitor}
          hideEmployeeUi={hideEmployeeUi}
          onCancelSession={onCancelSessionFromMonitor}
          onOpenTaskDetail={onOpenTaskDetailFromMonitor}
          onOpenOmcBatchInvocationDetail={onOpenOmcBatchInvocationDetail}
          onCancelOmcDirectBatchInvocation={onCancelOmcDirectBatchInvocation}
          onStopSessionConversationTask={onStopSessionConversationTask}
          onReloadFullDiskTranscript={onReloadFullDiskTranscript}
          onRefreshHistorySessions={onRefreshHistorySessions}
          onCompactSessionHistory={onCompactSessionHistory}
          projectId={projectId}
          historyDrawerSessionId={historyDrawerSessionId}
          onHistoryDrawerSessionIdChange={onHistoryDrawerSessionIdChange}
          onRestoreHistorySessionAsMain={onRestoreHistorySessionAsMain}
          onCreateTerminalEmployeeSession={onCreateTerminalEmployeeSession}
          onResumeSession={onResumeSession}
          onPrepareSessionForMonitorDrawer={onPrepareSessionForMonitorDrawer}
          onRespondToQuestion={onRespondToQuestion}
          onDismissQuestion={onDismissQuestion}
          onRespondToPermission={onRespondToPermission}
          onToggleTodo={onToggleTodo}
          onSendFollowup={onSendFollowup}
          onRestoreRevert={onRestoreRevert}
          onClearFollowups={onClearFollowups}
          onClearRevertItems={onClearRevertItems}
          repositoryMainBindings={repositoryMainSessionBindings}
          repositories={repositories}
        />
      </Suspense>
    </div>
  );
}, monitorPanelPropsEqual);

/** 左栏挂载后预加载运行面板，避免首次展开 Suspense 卡顿。 */
export function preloadLeftSidebarMonitorPanel(): void {
  prefetchModule(() => import("../ProgressMonitorPanel"), "ProgressMonitorPanel");
  void import("../ProgressMonitorPanel/prefetchSessionConversationTaskDetailDrawer").then((mod) => {
    mod.prefetchSessionConversationTaskDetailDrawer();
  });
}
