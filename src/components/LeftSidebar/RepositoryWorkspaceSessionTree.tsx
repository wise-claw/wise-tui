import { Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Dropdown, Input, Modal, message } from "antd";
import {
  BookOutlined,
  BorderOuterOutlined,
  CopyOutlined,
  DatabaseOutlined,
  EditOutlined,
  ExportOutlined,
  EyeOutlined,
  FileTextOutlined,
  InboxOutlined,
  MoreOutlined,
  PushpinFilled,
  PushpinOutlined,
  StopOutlined,
} from "@ant-design/icons";
import { useWorkspaceHoverPrefetch } from "./useWorkspaceHoverPrefetch";
import { prefetchRepositorySession } from "../../services/repositorySessionPrefetch";
import { openFloatingSession } from "../../stores/floatingSessionStore";
import { resolveSidebarSessionTitle, sidebarSessionPreferenceKey, updateSidebarSessionPreference, useSidebarSessionPreferences } from "../../stores/sidebarSessionPreferencesStore";
import type {
  ClaudeSession,
  EmployeeMonitorItem,
  SessionConversationTaskItem,
  TeamMonitorItem,
} from "../../types";
import { useWorkspaceSidebarRowPreviewLimit } from "../../hooks/useWorkspaceSidebarRowPreviewLimit";
import { useMinuteTick } from "../../stores/minuteTickStore";
import { getSessionPreview } from "../ProgressMonitorPanel/historySessionDrawerChrome";
import { canStopSessionConversationTask } from "../../utils/sessionConversationTasks";
import {
  WORKSPACE_SIDEBAR_ROW_MORE_STEP,
  buildWorkspaceSidebarTreeRows,
  formatWorkspaceSidebarRelativeTime,
  workspaceSidebarSessionUpdatedAt,
} from "../../utils/repositoryWorkspaceTree";
import { WorkspaceSessionRowStatusSlot } from "./WorkspaceSessionRowStatus";
import { CodexResidentSessionStatus } from "./CodexResidentSessionStatus";
import { isKeyboardMenuClick, withPointerActivateMenuItems, type SidebarMenuKey } from "./menuPointerActivate";
import "./RepositoryWorkspaceSessionTree.css";

const LazySessionDistillSkillModal = lazy(() =>
  import("./SessionKnowledgeModals").then((m) => ({ default: m.SessionDistillSkillModal })),
);
const LazySessionSaveMemoryModal = lazy(() =>
  import("./SessionKnowledgeModals").then((m) => ({ default: m.SessionSaveMemoryModal })),
);

export type RepositoryWorkspaceSessionTreeProps = {
  repositoryPath: string;
  repositoryName: string;
  sessions: ReadonlyArray<ClaudeSession>;
  activeSessionId: string | null;
  showRunItems?: boolean;
  employeeMonitorItems?: ReadonlyArray<EmployeeMonitorItem>;
  sessionConversationTaskItems?: ReadonlyArray<SessionConversationTaskItem>;
  teamMonitorItems?: ReadonlyArray<TeamMonitorItem>;
  onSelectSession?: (sessionId: string) => void;
  onRestoreHistorySessionAsMain?: (sessionId: string) => void | Promise<void>;
  onHistoryDrawerSessionIdChange?: (sessionId: string | null) => void;
  onRefreshHistorySessions?: (scope: {
    repositoryPath: string;
    repositoryName: string;
  }) => void | Promise<void>;
  onStopEmployeeMonitor?: (employeeId: string) => void;
  onStopTeamMonitor?: (workflowId: string) => void;
  onOpenTeamMonitorDetail?: (workflowId: string) => void;
  onCancelSessionFromMonitor?: (sessionId: string) => void;
  onOpenOmcBatchInvocationDetail?: (input: {
    sessionId: string;
    repositoryPath: string;
    invocationKey: string;
  }) => void;
  onCancelOmcDirectBatchInvocation?: (invocationKey: string) => void;
  onStopSessionConversationTask?: (item: SessionConversationTaskItem) => void;
  /** 归档会话：从侧栏列表移除（保留磁盘历史，可从历史会话恢复）。 */
  onArchiveSession?: (sessionId: string) => void;
};

const WORKSPACE_SESSION_ROW_NESTED_ACTION_SELECTOR =
  ".app-workspace-session-tree__stop, .app-workspace-session-tree__archive";

function isWorkspaceSessionRowNestedActionTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(WORKSPACE_SESSION_ROW_NESTED_ACTION_SELECTOR));
}

function activateSession(
  sessionId: string,
  props: Pick<
    RepositoryWorkspaceSessionTreeProps,
    "onSelectSession" | "onRestoreHistorySessionAsMain" | "onHistoryDrawerSessionIdChange"
  >,
) {
  // 侧栏会话行：优先切到会话窗口（含执行环境 worker）。
  // restore-as-main 仅作无 onSelectSession 时的兜底（会改主会话绑定，不适合 worker）。
  if (props.onSelectSession) {
    props.onSelectSession(sessionId);
    return;
  }
  if (props.onRestoreHistorySessionAsMain) {
    void props.onRestoreHistorySessionAsMain(sessionId);
    return;
  }
  props.onHistoryDrawerSessionIdChange?.(sessionId);
}

/**
 * 主按钮在 pointerdown 激活（与 SessionQuickActionsBar 同模式）：
 * 焦点在 Composer 时，首次 click 常被失焦/重渲吞掉，导致要点两次。
 * 部分 WebView 仍会派发后续 click，只保留键盘和辅助技术合成的激活。
 */
function handleWorkspaceSessionRowPointerDown(
  event: ReactPointerEvent<HTMLButtonElement>,
  activate: () => void,
) {
  if (event.button !== 0) return;
  if (isWorkspaceSessionRowNestedActionTarget(event.target)) return;
  event.preventDefault();
  activate();
}

function handleNestedActionPointerDown(
  event: ReactPointerEvent<HTMLElement>,
  activate: () => void,
) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  activate();
}

/** Only the two selected rows need to rerender when focus moves through a long history. */
const WorkspaceSessionHistoryRow = memo(function WorkspaceSessionHistoryRow({
  session, repositoryPath, isActive, rowPreference, onRename,
  onDistillSkill, onSaveMemory, onCopyMarkdown, onExportMarkdown,
  ...props
}: Pick<
  RepositoryWorkspaceSessionTreeProps,
  "onSelectSession" | "onRestoreHistorySessionAsMain" | "onHistoryDrawerSessionIdChange" | "onArchiveSession" | "onCancelSessionFromMonitor"
> & {
  session: ClaudeSession;
  repositoryPath: string;
  isActive: boolean;
  rowPreference: { pinned?: boolean; title?: string; autoTitle?: string } | undefined;
  onRename: (value: { key: string; title: string }) => void;
  onDistillSkill: (target: { session: ClaudeSession; title: string }) => void;
  onSaveMemory: (target: { session: ClaudeSession; title: string }) => void;
  onCopyMarkdown: (target: { session: ClaudeSession; title: string }) => void;
  onExportMarkdown: (target: { session: ClaudeSession; title: string }) => void;
}) {
  useMinuteTick();
  const preferenceKey = sidebarSessionPreferenceKey(repositoryPath, session);
  const preference = rowPreference;
  const title = resolveSidebarSessionTitle(preference, getSessionPreview(session));
  const updatedAt = workspaceSidebarSessionUpdatedAt(session);
  const running = session.status === "running" || session.status === "connecting";
  const hoverPrefetch = useWorkspaceHoverPrefetch(() => {
    if (!isActive && !session.messages.length) prefetchRepositorySession(repositoryPath, session.id);
  }, session.id);
  const openSession = () => activateSession(session.id, props);
  const [menuOpen, setMenuOpen] = useState(false);
  const runMenuAction = (key: SidebarMenuKey) => {
    if (key === "pin") {
      void updateSidebarSessionPreference(preferenceKey, { pinned: !preference?.pinned })
        .catch(() => message.error("保存置顶状态失败"));
    } else if (key === "rename") {
      onRename({ key: preferenceKey, title });
    } else if (key === "open-floating") {
      openFloatingSession({ sessionId: session.id });
    } else if (key === "inspect") {
      props.onHistoryDrawerSessionIdChange?.(session.id);
    } else if (key === "cancel") {
      props.onCancelSessionFromMonitor?.(session.id);
    } else if (key === "distill-skill") {
      onDistillSkill({ session, title });
    } else if (key === "save-memory") {
      onSaveMemory({ session, title });
    } else if (key === "copy-markdown") {
      onCopyMarkdown({ session, title });
    } else if (key === "export-markdown") {
      onExportMarkdown({ session, title });
    } else if (key === "copy") {
      void (async () => {
        try {
          await navigator.clipboard.writeText(session.claudeSessionId?.trim() || session.id);
          message.success("已复制会话 ID");
        } catch { message.error("复制会话 ID 失败"); }
      })();
    } else if (key === "archive") props.onArchiveSession?.(session.id);
  };
  return (
    <button
      title={title}
      key={`session:${session.id}`}
      type="button"
      className={`app-workspace-session-tree__row${isActive ? " app-workspace-session-tree__row--active" : ""}${running ? " app-workspace-session-tree__row--running" : ""}`}
      {...hoverPrefetch}
      onPointerDown={(event) => handleWorkspaceSessionRowPointerDown(event, openSession)}
      onClick={(event) => { if (event.detail === 0) openSession(); }}
    >
      <WorkspaceSessionRowStatusSlot liveStatus={session.status} />
      <span className="app-workspace-session-tree__title" title={title}>
        {title}
      </span>
      {preference?.pinned ? <PushpinFilled className="app-workspace-session-tree__pin" aria-label="已置顶" /> : null}
      <CodexResidentSessionStatus session={session} />
      <span className="app-workspace-session-tree__meta">
        <span className="app-workspace-session-tree__time">
          {formatWorkspaceSidebarRelativeTime(updatedAt)}
        </span>
        <Dropdown classNames={{ root: "app-workspace-session-actions-dropdown" }} trigger={["click"]}
          open={menuOpen} onOpenChange={(nextOpen) => setMenuOpen(nextOpen)}
          menu={{
            items: withPointerActivateMenuItems([
              { key: "pin", icon: preference?.pinned ? <PushpinFilled /> : <PushpinOutlined />, label: preference?.pinned ? "取消置顶" : "置顶" },
              { key: "open-floating", icon: <BorderOuterOutlined />, label: "在浮窗中打开" },
              { key: "rename", icon: <EditOutlined />, label: "重命名" },
              ...(props.onHistoryDrawerSessionIdChange ? [{ key: "inspect", icon: <EyeOutlined />, label: "查看完整记录" }] : []),
              ...(running && props.onCancelSessionFromMonitor ? [{ key: "cancel", icon: <StopOutlined />, label: "停止运行", danger: true }] : []),
              { type: "divider" as const },
              { key: "distill-skill", icon: <BookOutlined />, label: "沉淀为技能" },
              { key: "save-memory", icon: <DatabaseOutlined />, label: "添加到记忆" },
              { type: "divider" as const },
              { key: "copy-markdown", icon: <FileTextOutlined />, label: "复制对话 (Markdown)" },
              { key: "export-markdown", icon: <ExportOutlined />, label: "导出为 Markdown" },
              { key: "copy", icon: <CopyOutlined />, label: "复制会话 ID" },
              ...(props.onArchiveSession ? [{ type: "divider" as const }, { key: "archive", icon: <InboxOutlined />, label: "归档会话" }] : []),
            ], (key) => { runMenuAction(key); setMenuOpen(false); }),
            onClick: ({ key, domEvent }) => {
              domEvent.stopPropagation();
              if (!isKeyboardMenuClick(domEvent)) return;
              runMenuAction(key);
              setMenuOpen(false);
            },
          }}>
          <span className="app-workspace-session-tree__archive" role="button" tabIndex={0}
            aria-label="更多会话操作" title="更多"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.currentTarget.click();
              }
            }}>
            <MoreOutlined />
          </span>
        </Dropdown>
      </span>
    </button>
  );
});

function RepositoryWorkspaceSessionTreeInner(props: RepositoryWorkspaceSessionTreeProps) {
  const {
    repositoryPath,
    repositoryName,
    sessions,
    activeSessionId,
    showRunItems = true,
  } = props;
  // 仓库上下文改变会重建父回调；行内操作通过提交后的最新 ref 调用，
  // 避免所有历史行的 Dropdown 因回调引用变化一起重渲染。
  const actionsRef = useRef(props);
  useLayoutEffect(() => { actionsRef.current = props; });
  const hasSelect = Boolean(props.onSelectSession);
  const hasRestore = Boolean(props.onRestoreHistorySessionAsMain);
  const hasHistory = Boolean(props.onHistoryDrawerSessionIdChange);
  const hasArchive = Boolean(props.onArchiveSession);
  const hasCancel = Boolean(props.onCancelSessionFromMonitor);
  const rowActions = useMemo(() => ({
    onSelectSession: hasSelect ? (id: string) => actionsRef.current.onSelectSession?.(id) : undefined,
    onRestoreHistorySessionAsMain: hasRestore ? (id: string) => actionsRef.current.onRestoreHistorySessionAsMain?.(id) : undefined,
    onHistoryDrawerSessionIdChange: hasHistory ? (id: string | null) => actionsRef.current.onHistoryDrawerSessionIdChange?.(id) : undefined,
    onArchiveSession: hasArchive ? (id: string) => actionsRef.current.onArchiveSession?.(id) : undefined,
    onCancelSessionFromMonitor: hasCancel ? (id: string) => actionsRef.current.onCancelSessionFromMonitor?.(id) : undefined,
  }), [hasSelect, hasRestore, hasHistory, hasArchive, hasCancel]);
  const preferences = useSidebarSessionPreferences();
  const [renaming, setRenaming] = useState<{ key: string; title: string } | null>(null);
  const [savingName, setSavingName] = useState(false);
  const [skillModalTarget, setSkillModalTarget] = useState<{ session: ClaudeSession; title: string } | null>(null);
  const [memoryModalTarget, setMemoryModalTarget] = useState<{ session: ClaudeSession; title: string } | null>(null);

  const handleCopySessionMarkdown = useCallback((target: { session: ClaudeSession; title: string }) => {
    void (async () => {
      try {
        const mod = await import("../../services/sessionKnowledgeActions");
        const messages = await mod.loadSessionMessagesForActions(
          target.session,
          actionsRef.current.repositoryPath,
        );
        const markdown = mod.formatSessionTranscriptMarkdown({
          session: target.session,
          sessionTitle: target.title,
          repositoryName: actionsRef.current.repositoryName,
          messages,
        });
        await navigator.clipboard.writeText(markdown);
        message.success("已复制对话内容（Markdown）");
      } catch {
        message.error("复制对话内容失败");
      }
    })();
  }, []);

  const handleExportSessionMarkdown = useCallback((target: { session: ClaudeSession; title: string }) => {
    void (async () => {
      try {
        const mod = await import("../../services/sessionKnowledgeActions");
        const messages = await mod.loadSessionMessagesForActions(
          target.session,
          actionsRef.current.repositoryPath,
        );
        const res = await mod.exportSessionMarkdownFile({
          session: target.session,
          sessionTitle: target.title,
          repositoryName: actionsRef.current.repositoryName,
          messages,
        });
        if (res.saved) {
          message.success("已导出会话为 Markdown 文件");
        }
      } catch {
        message.error("导出会话失败");
      }
    })();
  }, []);
  const previewLimit = useWorkspaceSidebarRowPreviewLimit();
  const [rowLimit, setRowLimit] = useState(previewLimit);

  useEffect(() => {
    setRowLimit(previewLimit);
  }, [previewLimit, repositoryPath]);

  const allRows = useMemo(
    () =>
      buildWorkspaceSidebarTreeRows({
        sessions,
        repositoryPath,
        showRunItems,
        employeeMonitorItems: props.employeeMonitorItems,
        sessionConversationTaskItems: props.sessionConversationTaskItems,
        teamMonitorItems: props.teamMonitorItems,
      }),
    [
      sessions,
      repositoryPath,
      showRunItems,
      props.employeeMonitorItems,
      props.sessionConversationTaskItems,
      props.teamMonitorItems,
    ],
  );

  const sortedRows = useMemo(() => [...allRows].sort((a, b) => {
    const pinned = (row: typeof a) => row.kind === "session" && preferences[sidebarSessionPreferenceKey(repositoryPath, row.item)]?.pinned ? 1 : 0;
    return pinned(b) - pinned(a);
  }), [allRows, preferences, repositoryPath]);
  // 置顶行永远可见且不占默认展示行数：限额只约束未置顶的行，否则置顶会把普通会话挤进「更多」。
  const { pinnedRows, unpinnedRows } = useMemo(() => {
    const pinnedRows: typeof sortedRows = [];
    const unpinnedRows: typeof sortedRows = [];
    for (const row of sortedRows) {
      if (row.kind === "session" && preferences[sidebarSessionPreferenceKey(repositoryPath, row.item)]?.pinned) {
        pinnedRows.push(row);
      } else {
        unpinnedRows.push(row);
      }
    }
    return { pinnedRows, unpinnedRows };
  }, [sortedRows, preferences, repositoryPath]);
  const visibleRows = useMemo(
    () => [...pinnedRows, ...unpinnedRows.slice(0, rowLimit)],
    [pinnedRows, unpinnedRows, rowLimit],
  );
  const hiddenRowCount = Math.max(0, unpinnedRows.length - rowLimit);
  const hasMoreRows = hiddenRowCount > 0;
  const hasAny = allRows.length > 0;

  // 行内相对时间在渲染期计算，需分钟级心跳推动，否则会一直停在首次渲染的值。
  useMinuteTick();

  const handleMore = () => {
    void props.onRefreshHistorySessions?.({
      repositoryPath,
      repositoryName,
    });
    setRowLimit((prev) => prev + WORKSPACE_SIDEBAR_ROW_MORE_STEP);
  };

  if (!hasAny) {
    return (
      <div className="app-repository-sessions app-workspace-session-tree" aria-label="会话与运行">
        <div className="app-workspace-session-tree__empty">暂无会话</div>
      </div>
    );
  }

  return (
    <div className="app-repository-sessions app-workspace-session-tree" aria-label="会话与运行">
      <Modal title="重命名会话" open={Boolean(renaming)} destroyOnHidden
        okText="保存" cancelText="取消" confirmLoading={savingName}
        okButtonProps={{ disabled: !renaming?.title.trim() }}
        onCancel={() => { if (!savingName) setRenaming(null); }}
        onOk={async () => {
          if (!renaming?.title.trim() || savingName) return;
          setSavingName(true);
          try {
            await updateSidebarSessionPreference(renaming.key, { title: renaming.title.trim() });
            setRenaming(null);
          } catch { message.error("保存会话名称失败"); }
          finally { setSavingName(false); }
        }}>
        <Input autoFocus aria-label="侧栏会话名称" maxLength={200} value={renaming?.title ?? ""}
          disabled={savingName} placeholder="输入左侧显示的会话名称"
          onChange={(event) => setRenaming((current) => current ? { ...current, title: event.target.value } : null)} />
      </Modal>
      {skillModalTarget ? (
        <Suspense fallback={null}>
          <LazySessionDistillSkillModal
            open
            session={skillModalTarget.session}
            sessionTitle={skillModalTarget.title}
            repositoryPath={repositoryPath}
            repositoryName={repositoryName}
            onClose={() => setSkillModalTarget(null)}
          />
        </Suspense>
      ) : null}
      {memoryModalTarget ? (
        <Suspense fallback={null}>
          <LazySessionSaveMemoryModal
            open
            session={memoryModalTarget.session}
            sessionTitle={memoryModalTarget.title}
            repositoryPath={repositoryPath}
            repositoryName={repositoryName}
            onClose={() => setMemoryModalTarget(null)}
          />
        </Suspense>
      ) : null}
      {visibleRows.map((row) => {
        if (row.kind === "employee") {
          const item = row.item;
          const running = item.status === "in_progress";
          const openEmployee = () => {
            const sid = item.sessionId?.trim();
            if (sid) {
              props.onHistoryDrawerSessionIdChange?.(sid);
            }
          };
          return (
            <button
              key={`emp:${item.employeeId}`}
              type="button"
              className={`app-workspace-session-tree__row${running ? " app-workspace-session-tree__row--running" : ""}`}
              onPointerDown={(event) => handleWorkspaceSessionRowPointerDown(event, openEmployee)}
              onClick={(event) => { if (event.detail === 0) openEmployee(); }}
            >
              <WorkspaceSessionRowStatusSlot liveStatus={item.status} />
              <span className="app-workspace-session-tree__kind" data-kind="terminal">
                终端
              </span>
              <span className="app-workspace-session-tree__title" title={item.name}>
                {item.name}
              </span>
              <span className="app-workspace-session-tree__time">
                {formatWorkspaceSidebarRelativeTime(item.updatedAt)}
              </span>
              {running && props.onStopEmployeeMonitor ? (
                <span
                  title="结束终端"
                  className="app-workspace-session-tree__stop"
                  role="button"
                  tabIndex={0}
                  aria-label="结束终端"
                  onPointerDown={(event) =>
                    handleNestedActionPointerDown(event, () => {
                      props.onStopEmployeeMonitor?.(item.employeeId);
                    })
                  }
                  onClick={(event) => {
                    event.stopPropagation();
                    props.onStopEmployeeMonitor?.(item.employeeId);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.stopPropagation();
                    props.onStopEmployeeMonitor?.(item.employeeId);
                  }}
                >
                  停止
                </span>
              ) : null}
            </button>
          );
        }

        if (row.kind === "dispatch") {
          const item = row.item;
          const running = item.status === "running";
          const canStop = canStopSessionConversationTask(item, {
            onCancelSession: props.onCancelSessionFromMonitor,
            onCancelOmcDirectBatchInvocation: props.onCancelOmcDirectBatchInvocation,
            onStopSessionConversationTask: props.onStopSessionConversationTask,
          });
          const openDispatch = () => {
            if (item.invocationKey && item.sessionId && item.repositoryPath) {
              props.onOpenOmcBatchInvocationDetail?.({
                sessionId: item.sessionId,
                repositoryPath: item.repositoryPath,
                invocationKey: item.invocationKey,
              });
              return;
            }
            const sid = item.sessionId?.trim();
            if (!sid) return;
            // 执行环境派发：打开会话窗口，不再进历史 drawer。
            if (props.onSelectSession) {
              props.onSelectSession(sid);
              return;
            }
            props.onHistoryDrawerSessionIdChange?.(sid);
          };
          const stopDispatch = () => {
            if (props.onStopSessionConversationTask) {
              props.onStopSessionConversationTask(item);
              return;
            }
            if (item.cancelMode === "invocation" && item.invocationKey) {
              props.onCancelOmcDirectBatchInvocation?.(item.invocationKey);
              return;
            }
            const sid = item.sessionId?.trim();
            if (sid) props.onCancelSessionFromMonitor?.(sid);
          };
          return (
            <button
              key={`dispatch:${item.key}`}
              type="button"
              className={`app-workspace-session-tree__row${running ? " app-workspace-session-tree__row--running" : ""}`}
              onPointerDown={(event) => handleWorkspaceSessionRowPointerDown(event, openDispatch)}
              onClick={(event) => { if (event.detail === 0) openDispatch(); }}
            >
              <WorkspaceSessionRowStatusSlot liveStatus={item.status} />
              <span className="app-workspace-session-tree__kind" data-kind="dispatch">
                派发
              </span>
              <span className="app-workspace-session-tree__title" title={item.label}>
                {item.label}
              </span>
              <span className="app-workspace-session-tree__time">
                {formatWorkspaceSidebarRelativeTime(item.updatedAt)}
              </span>
              {canStop ? (
                <span
                  title="停止派发"
                  className="app-workspace-session-tree__stop"
                  role="button"
                  tabIndex={0}
                  aria-label="停止派发"
                  onPointerDown={(event) => handleNestedActionPointerDown(event, stopDispatch)}
                  onClick={(event) => {
                    event.stopPropagation();
                    stopDispatch();
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.stopPropagation();
                    props.onStopSessionConversationTask?.(item);
                  }}
                >
                  停止
                </span>
              ) : null}
            </button>
          );
        }

        if (row.kind === "team") {
          const item = row.item;
          const running = item.status === "in_progress";
          const openTeam = () => props.onOpenTeamMonitorDetail?.(item.workflowId);
          return (
            <button
              key={`team:${item.workflowId}`}
              type="button"
              className={`app-workspace-session-tree__row${running ? " app-workspace-session-tree__row--running" : ""}`}
              onPointerDown={(event) => handleWorkspaceSessionRowPointerDown(event, openTeam)}
              onClick={(event) => { if (event.detail === 0) openTeam(); }}
            >
              <WorkspaceSessionRowStatusSlot liveStatus={item.status} />
              <span className="app-workspace-session-tree__kind" data-kind="workflow">
                工作流
              </span>
              <span className="app-workspace-session-tree__title" title={item.workflowName}>
                {item.workflowName}
              </span>
              <span className="app-workspace-session-tree__time">
                {formatWorkspaceSidebarRelativeTime(item.updatedAt)}
              </span>
              {running && props.onStopTeamMonitor ? (
                <span
                  title="停止工作流"
                  className="app-workspace-session-tree__stop"
                  role="button"
                  tabIndex={0}
                  aria-label="停止工作流"
                  onPointerDown={(event) =>
                    handleNestedActionPointerDown(event, () => {
                      props.onStopTeamMonitor?.(item.workflowId);
                    })
                  }
                  onClick={(event) => {
                    event.stopPropagation();
                    props.onStopTeamMonitor?.(item.workflowId);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.stopPropagation();
                    props.onStopTeamMonitor?.(item.workflowId);
                  }}
                >
                  停止
                </span>
              ) : null}
            </button>
          );
        }

        const session = row.item;
        const activeKey = activeSessionId?.trim() ?? "";
        return <WorkspaceSessionHistoryRow key={`session:${session.id}`}
          session={session} repositoryPath={repositoryPath}
          isActive={Boolean(activeKey) && (session.id === activeKey || session.claudeSessionId?.trim() === activeKey)}
          rowPreference={preferences[sidebarSessionPreferenceKey(repositoryPath, session)]}
          onRename={setRenaming}
          onDistillSkill={setSkillModalTarget}
          onSaveMemory={setMemoryModalTarget}
          onCopyMarkdown={handleCopySessionMarkdown}
          onExportMarkdown={handleExportSessionMarkdown}
          {...rowActions} />;
      }).map((rowElement) => (
        <div key={rowElement.key} className="app-workspace-session-tree__line">
          {rowElement}
        </div>
      ))}
      {hasMoreRows ? (
        <button type="button" className="app-workspace-session-tree__more" onClick={handleMore}>
          更多会话（+{hiddenRowCount}）
        </button>
      ) : null}
    </div>
  );
}

export const RepositoryWorkspaceSessionTree = memo(RepositoryWorkspaceSessionTreeInner);
