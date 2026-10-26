import {
  CheckCircleOutlined,
  DeleteOutlined,
  EditOutlined,
  LoadingOutlined,
  MessageOutlined,
  MoreOutlined,
  SendOutlined,
  UndoOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import { App as AntdApp, Dropdown, Input, Modal, Switch, Tag } from "antd";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { dispatchRequirementToExecutionEnvironment } from "../../constants/pendingTaskQueueEvents";
import { useWorkspaceRequirementAutoDispatchSetting } from "../../hooks/useWorkspaceRequirementAutoDispatch";
import {
  REQUIREMENTS_PANEL_HEAD_HEIGHT_PX,
  REQUIREMENTS_PANEL_ROW_HEIGHT_PX,
} from "../../constants/requirementsPanelLayout";
import { LEFT_SIDEBAR_SCROLLING_CLASS } from "../../constants/leftSidebarScrollPerformance";
import { useRequirementsPanelVisibleRows } from "../../hooks/useRequirementsPanelVisibleRows";
import { useScrollEndClass } from "../../hooks/useScrollEndClass";
import { buildRequirementDispatchPayload } from "../../services/workspaceRequirementDispatch";
import {
  loadWorkspaceRequirements,
  saveWorkspaceRequirements,
  updateWorkspaceRequirement,
  WORKSPACE_REQUIREMENTS_AUTO_DISPATCH_CONCURRENCY_MIN,
  WISE_WORKSPACE_REQUIREMENTS_CHANGED,
} from "../../services/workspaceRequirementsStore";
import {
  openWorkspaceMemoPanel,
  openWorkspaceRequirementExecutionSession,
  requestWorkspaceRequirementCreate,
  requestWorkspaceRequirementEdit,
  toggleWorkspaceMemoPanel,
  useWorkspaceMemoPanelOpen,
} from "../../stores/workspaceMemoPanelStore";
import {
  type WorkspaceRequirementStatus,
} from "../../constants/workspaceRequirementStatusFilter";
import type { Repository } from "../../types";
import type {
  WorkspaceRequirementItem,
  WorkspaceRequirementsPayloadV1,
} from "../../types/workspaceRequirements";
import { repositoryFolderBasename } from "../../utils/repositoryType";
import { DeferredHoverTooltip } from "../shared/DeferredHoverTooltip";
import { ExpandIcon, PlusIcon, WorkspaceMemoIcon } from "./SidebarIcons";
import { useClaudeSessionsStructureSnapshot } from "../../stores/claudeSessionsLiveStore";
import { isRequirementExecutionActive, requirementExecutionState, type RequirementExecutionState } from "../../utils/workspaceRequirementExecution";
import { RequirementExecutionBadge } from "../WorkspaceMemoPanel/RequirementExecutionHistory";
import { CollabRequirementsSidebarList } from "../Collaboration/requirement/CollabRequirementsSidebarList";
import { describeCollabImportReport, formatCollabError, upgradeWorkspaceRequirementsToCollab } from "../../services/collaboration";
import { isMigratedToCollaboration } from "../../types/workspaceRequirements";
import { openCollabRequirementCreate } from "../../stores/collabUiStore";
import "./LeftSidebarRequirementsPanelSlot.css";

export type LeftSidebarRequirementsPanelSlotProps = {
  visible?: boolean;
  sectionCollapsed: boolean;
  onSectionCollapsedChange: (collapsed: boolean) => void;
  repositories: Repository[];
  activeRepositoryId: number | null;
};

function resolveRepoMeta(
  repositories: Repository[],
  repositoryId: string | null,
): { label: string; missing: boolean } {
  if (!repositoryId) {
    return { label: "未指定仓库", missing: true };
  }
  const repo = repositories.find((item) => String(item.id) === repositoryId);
  if (!repo) {
    return { label: "未知仓库", missing: true };
  }
  return { label: repositoryFolderBasename(repo), missing: false };
}

function stopRowAction(event: ReactMouseEvent) {
  event.preventDefault();
  event.stopPropagation();
}

function RequirementsPanelRow({
  item,
  repoLabel,
  repoMissing,
  dispatching,
  executionState,
  onOpenPanel,
  onDispatch,
  onEdit,
  onReset,
  onDelete,
  onVerifyDone,
}: {
  item: WorkspaceRequirementItem;
  repoLabel: string;
  repoMissing: boolean;
  dispatching: boolean;
  executionState: RequirementExecutionState;
  onOpenPanel: () => void;
  onDispatch: () => void;
  onEdit: () => void;
  onReset: () => void;
  onDelete: () => void;
  onVerifyDone: () => void;
}) {
  const executionActive = isRequirementExecutionActive(executionState);
  const done = item.status === "done";
  const verifying = item.status === "verifying";
  const latestExecutionSessionId =
    item.executionSessionIds[item.executionSessionIds.length - 1] ?? null;
  const [moreOpen, setMoreOpen] = useState(false);

  return (
      <div
        className={
          "app-left-sidebar-requirements-panel__row" +
          (done ? " app-left-sidebar-requirements-panel__row--done" : "") +
          (moreOpen ? " app-left-sidebar-requirements-panel__row--more-open" : "")
        }
        role="button"
        tabIndex={0}
        onClick={onOpenPanel}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onOpenPanel();
          }
        }}
        title={item.title}
      >
        {repoMissing ? (
          <DeferredHoverTooltip title={repoLabel}>
            <button
              title={repoLabel}
              type="button"
              className="app-left-sidebar-requirements-panel__row-repo-missing"
              aria-label={repoLabel}
              onClick={stopRowAction}
            >
              <WarningOutlined />
            </button>
          </DeferredHoverTooltip>
        ) : null}
        <span
          className={
            "app-left-sidebar-requirements-panel__row-badge " +
            (verifying
              ? "app-left-sidebar-requirements-panel__row-badge--verifying"
              : done
                ? "app-left-sidebar-requirements-panel__row-badge--verified"
                : "app-left-sidebar-requirements-panel__row-badge--open")
          }
          title={verifying ? "会话执行完成，等待验证" : done ? "已完成" : "待办"}
        >
          {verifying ? "待验证" : done ? "已完成" : "待办"}
        </span>
        {executionState !== "not_started" && <RequirementExecutionBadge state={executionState} />}
        <span className="app-left-sidebar-requirements-panel__row-title">{item.title}</span>
        <div
          className="app-left-sidebar-requirements-panel__row-actions"
          onClick={stopRowAction}
        >
          {verifying ? (
            <DeferredHoverTooltip title="标记为验证完成">
              <button
                title="验证完成"
                type="button"
                className="app-left-sidebar-requirements-panel__action-btn"
                disabled={executionActive}
                aria-label="验证完成"
                onClick={onVerifyDone}
              >
                <CheckCircleOutlined />
              </button>
            </DeferredHoverTooltip>
          ) : null}
          {!done ? (
            <DeferredHoverTooltip title="派发到当前执行环境（不占主会话）">
              <button
                title="派发执行"
                type="button"
                className={
                  "app-left-sidebar-requirements-panel__action-btn" +
                  (dispatching ? " app-left-sidebar-requirements-panel__action-btn--loading" : "")
                }
                aria-label="派发执行"
                disabled={dispatching || executionActive}
                onClick={onDispatch}
              >
                {dispatching ? <LoadingOutlined spin /> : <SendOutlined />}
              </button>
            </DeferredHoverTooltip>
          ) : null}
          {latestExecutionSessionId ? (
            <DeferredHoverTooltip
              title={
                item.executionSessionIds.length > 1
                  ? `打开关联会话（共 ${item.executionSessionIds.length} 个）`
                  : "打开关联执行会话"
              }
            >
              {item.executionSessionIds.length > 1 ? (
                <Dropdown
                  trigger={["click"]}
                  getPopupContainer={() => document.body}
                  menu={{
                    items: item.executionSessionIds.map((sessionId, index) => ({
                      key: sessionId,
                      icon: <MessageOutlined />,
                      label: `会话 ${index + 1}${index === item.executionSessionIds.length - 1 ? "（最近）" : ""}`,
                      onClick: () => openWorkspaceRequirementExecutionSession(sessionId),
                    })),
                  }}
                >
                  <button
                    title={`打开关联执行会话（共 ${item.executionSessionIds.length} 个）`}
                    type="button"
                    className="app-left-sidebar-requirements-panel__action-btn"
                    aria-label={`打开关联执行会话（共 ${item.executionSessionIds.length} 个）`}
                  >
                    <MessageOutlined />
                  </button>
                </Dropdown>
              ) : (
                <button
                  title="打开关联执行会话"
                  type="button"
                  className="app-left-sidebar-requirements-panel__action-btn"
                  aria-label="打开关联执行会话"
                  onClick={() => openWorkspaceRequirementExecutionSession(latestExecutionSessionId)}
                >
                  <MessageOutlined />
                </button>
              )}
            </DeferredHoverTooltip>
          ) : null}
          <DeferredHoverTooltip title="退回初始态">
            <button
              title="退回初始态"
              type="button"
              className="app-left-sidebar-requirements-panel__action-btn"
              aria-label="退回初始态"
              onClick={onReset}
            >
              <UndoOutlined />
            </button>
          </DeferredHoverTooltip>
          <Dropdown
            trigger={["click"]}
            getPopupContainer={() => document.body}
            open={moreOpen}
            onOpenChange={setMoreOpen}
            menu={{
              className: "app-workspace-requirements-more-menu",
              items: [
                { key: "edit", icon: <EditOutlined />, label: "编辑需求" },
                { type: "divider" },
                { key: "delete", icon: <DeleteOutlined />, label: "删除需求", danger: true },
              ],
              onClick: ({ key }) => {
                if (key === "edit") onEdit();
                if (key === "delete") onDelete();
              },
            }}
          >
            <button
              type="button"
              className="app-left-sidebar-requirements-panel__action-btn"
              aria-label="更多需求操作"
              title="更多操作"
            >
              <MoreOutlined />
            </button>
          </Dropdown>
        </div>
      </div>
  );
}

function LeftSidebarRequirementsPanelSlotInner({
  visible = true,
  sectionCollapsed,
  onSectionCollapsedChange,
  repositories,
  activeRepositoryId,
}: LeftSidebarRequirementsPanelSlotProps) {
  const { message } = AntdApp.useApp();
  const scrollRootRef = useRef<HTMLDivElement>(null);
  const visibleRows = useRequirementsPanelVisibleRows();
  const memoPanelOpen = useWorkspaceMemoPanelOpen();
  const sessions = useClaudeSessionsStructureSnapshot(visible && !sectionCollapsed);
  const [executionFilter, setExecutionFilter] = useState<"all" | "running" | "attention">("all");
  const [statusFilters, setStatusFilters] = useState<WorkspaceRequirementStatus[]>([
    "open",
    "verifying",
    "done",
  ]);
  const {
    enabled: autoDispatch,
    setEnabled: setAutoDispatch,
    concurrency: autoDispatchConcurrency,
    setConcurrency: setAutoDispatchConcurrency,
  } = useWorkspaceRequirementAutoDispatchSetting();
  const [items, setItems] = useState<WorkspaceRequirementItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [dispatchingId, setDispatchingId] = useState<string | null>(null);
  const [collabOpenCount, setCollabOpenCount] = useState(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const mountedRef = useRef(true);

  useScrollEndClass(scrollRootRef, LEFT_SIDEBAR_SCROLLING_CLASS, 220, {
    relieveSidePanelPriority: true,
    rebindKey: sectionCollapsed,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    setLoading(true);
    void loadWorkspaceRequirements()
      .then((payload) => {
        if (cancelled) return;
        setItems(payload.items);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("[LeftSidebarRequirements] load failed", err);
        setItems([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [visible]);

  useEffect(() => {
    function onChanged(event: Event) {
      const detail = (event as CustomEvent<WorkspaceRequirementsPayloadV1>).detail;
      if (!detail || !Array.isArray(detail.items)) return;
      setItems(detail.items);
    }
    window.addEventListener(WISE_WORKSPACE_REQUIREMENTS_CHANGED, onChanged);
    return () => {
      window.removeEventListener(WISE_WORKSPACE_REQUIREMENTS_CHANGED, onChanged);
    };
  }, []);

  const persist = useCallback(async (next: WorkspaceRequirementItem[]) => {
    const saved = await saveWorkspaceRequirements(next);
    if (mountedRef.current) {
      setItems(saved.items);
    }
  }, []);

  // 已升级到多仓库协作的旧需求由协作列表展示，避免重复与误走旧派发链路。
  const legacyItems = useMemo(() => items.filter((item) => !isMigratedToCollaboration(item)), [items]);
  const openItems = useMemo(
    () => legacyItems.filter((item) => item.status === "open"),
    [legacyItems],
  );
  const verifyingItems = useMemo(
    () => legacyItems.filter((item) => item.status === "verifying"),
    [legacyItems],
  );
  const doneItems = useMemo(
    () => legacyItems.filter((item) => item.status === "done"),
    [legacyItems],
  );
  const executionStates = useMemo(() => new Map(items.map((item) => [item.id, requirementExecutionState(item, sessions)])), [items, sessions]);
  const displayItems = useMemo(
    () => [...verifyingItems, ...openItems, ...doneItems].filter((item) =>
      executionFilter === "running"
        ? isRequirementExecutionActive(executionStates.get(item.id)!)
        : executionFilter === "attention"
          ? item.status !== "done" && (item.status === "verifying" || ["error", "cancelled"].includes(executionStates.get(item.id)!))
          : statusFilters.includes(item.status),
    ),
    [openItems, verifyingItems, doneItems, statusFilters, executionFilter, executionStates],
  );

  const handleCreate = useCallback(() => {
    requestWorkspaceRequirementCreate({
      defaultRepositoryId:
        activeRepositoryId != null ? String(activeRepositoryId) : null,
    });
  }, [activeRepositoryId]);

  const handleOpenFull = useCallback((item: WorkspaceRequirementItem) => {
    openWorkspaceMemoPanel(item.id);
  }, []);

  const handleVerifyDone = useCallback(
    async (item: WorkspaceRequirementItem) => {
      try {
        await updateWorkspaceRequirement(item.id, (row) =>
          row.status === "done"
            ? row
            : { ...row, status: "done", updatedAt: Date.now() },
        );
      } catch (err) {
        console.error("[LeftSidebarRequirements] verify done failed", err);
        message.error(err instanceof Error ? err.message : "验证完成失败");
      }
    },
    [message],
  );

  const handleEdit = useCallback((item: WorkspaceRequirementItem) => {
    requestWorkspaceRequirementEdit(item.id);
  }, []);

  const handleDelete = useCallback(
    async (item: WorkspaceRequirementItem) => {
      try {
        await persist(itemsRef.current.filter((row) => row.id !== item.id));
      } catch (err) {
        console.error("[LeftSidebarRequirements] delete failed", err);
        message.error(err instanceof Error ? err.message : "删除失败");
      }
    },
    [message, persist],
  );

  const resetRequirement = useCallback(
    (item: WorkspaceRequirementItem) => {
      Modal.confirm({
        title: "退回初始态？",
        content: "将恢复为待办，并清空派发记录、重试计数和关联会话。",
        okText: "退回初始态",
        cancelText: "取消",
        autoFocusButton: "cancel",
        onOk: async () => {
          const now = Date.now();
          await persist(
            itemsRef.current.map((row) =>
              row.id === item.id
                ? {
                    ...row,
                    status: "open",
                    lastDispatchedAt: null,
                    dispatchAttemptCount: 0,
                    executionSessionIds: [],
                    updatedAt: now,
                  }
                : row,
            ),
          );
        },
      });
    },
    [persist],
  );

  const resetAllRequirements = useCallback(() => {
    if (itemsRef.current.length === 0) return;
    Modal.confirm({
      title: "全部退回初始态？",
      content: `将重置全部 ${itemsRef.current.length} 条需求的状态、派发记录、重试计数和关联会话。`,
      okText: "全部退回初始态",
      cancelText: "取消",
      autoFocusButton: "cancel",
      onOk: async () => {
        const now = Date.now();
        await persist(
          itemsRef.current.map((row) => ({
            ...row,
            status: "open",
            lastDispatchedAt: null,
            dispatchAttemptCount: 0,
            executionSessionIds: [],
            updatedAt: now,
          })),
        );
      },
    });
  }, [persist]);

  const deleteAllRequirements = useCallback(() => {
    if (itemsRef.current.length === 0) return;
    Modal.confirm({
      title: "全部删除？",
      content: `将删除全部 ${itemsRef.current.length} 条需求，删除后不可恢复。`,
      okText: "全部删除",
      okType: "danger",
      cancelText: "取消",
      autoFocusButton: "cancel",
      onOk: async () => {
        await persist([]);
      },
    });
  }, [persist]);

  const upgradeToCollaboration = useCallback(() => {
    const pending = itemsRef.current.filter((row) => !isMigratedToCollaboration(row));
    if (pending.length === 0) return;
    Modal.confirm({
      title: "升级为多仓库协作需求？",
      content: `将把 ${pending.length} 条需求导入协作层：正文、图片、排序、状态、关联会话与执行记录保留可读，原数据先备份；仍在运行的会话继续执行、不会重复派发。之后由仓库智能体按仓库拆分任务。`,
      okText: "升级",
      cancelText: "取消",
      onOk: async () => {
        try {
          const report = await upgradeWorkspaceRequirementsToCollab();
          message.success(describeCollabImportReport(report));
        } catch (err) {
          message.error(formatCollabError(err));
        }
      },
    });
  }, [message]);

  const handleDispatch = useCallback(
    async (item: WorkspaceRequirementItem) => {
      setDispatchingId(item.id);
      try {
        const payload = await buildRequirementDispatchPayload(item);
        const accepted = dispatchRequirementToExecutionEnvironment({
          promptText: payload.promptText,
          userBubblePrompt: payload.executeBubbleOptions?.userBubblePrompt ?? payload.promptText,
          source: "workspace-requirement",
          requirementId: item.id,
          requirementRepositoryId: item.repositoryId,
        });
        if (!accepted) {
          message.warning("当前没有可用主会话，无法派发到执行环境");
          return;
        }
        const now = Date.now();
        await persist(
          itemsRef.current.map((row) =>
            row.id === item.id
              ? {
                  ...row,
                  bodyMarkdown: row.bodyMarkdown || item.bodyMarkdown,
                  imagePaths: payload.imagePaths.length > 0 ? payload.imagePaths : row.imagePaths,
                  lastDispatchedAt: now,
                  dispatchAttemptCount: (row.dispatchAttemptCount ?? 0) + 1,
                  updatedAt: now,
                }
              : row,
          ),
        );
      } catch (err) {
        console.error("[LeftSidebarRequirements] dispatch failed", err);
        message.error(err instanceof Error ? err.message : "派发失败");
      } finally {
        if (mountedRef.current) setDispatchingId(null);
      }
    },
    [message, persist],
  );

  if (!visible) {
    return null;
  }

  return (
    <div
      className={
        "app-left-sidebar-requirements-panel" +
        (sectionCollapsed ? " app-left-sidebar-requirements-panel--section-collapsed" : "")
      }
      style={
        {
          "--requirements-panel-row-height": `${REQUIREMENTS_PANEL_ROW_HEIGHT_PX}px`,
          "--requirements-panel-head-height": `${REQUIREMENTS_PANEL_HEAD_HEIGHT_PX}px`,
          "--requirements-panel-max-visible-rows": visibleRows,
        } as CSSProperties
      }
      aria-label="需求列表"
    >
      <div
        className="app-repository-header app-left-sidebar-requirements-panel__head"
        onClick={() => onSectionCollapsedChange(!sectionCollapsed)}
        style={{ cursor: "pointer" }}
      >
        <span className="app-repository-header-title">
         需求
          {!loading && openItems.length + verifyingItems.length + collabOpenCount > 0 ? (
            <span className="app-left-sidebar-requirements-panel__count">
              {openItems.length + verifyingItems.length + collabOpenCount}
            </span>
          ) : null}
        </span>
        <div
          className="app-repository-header-actions"
          onClick={(e) => {
            e.stopPropagation();
          }}
        >
          <DeferredHoverTooltip
            title={
              autoDispatch
                ? `自动派发已开启：新增/编辑的待办需求会自动派发到当前执行环境；并发上限 ${autoDispatchConcurrency}（按当前运行会话数动态派发）`
                : "开启后新增/编辑的待办需求会自动派发到当前执行环境"
            }
          >
            <span className="app-left-sidebar-requirements-panel__auto-dispatch">
              <Switch
                size="small"
                checked={autoDispatch}
                onChange={(checked) => void setAutoDispatch(checked)}
                aria-label="自动派发"
              />
              <Input
                size="small"
                value={autoDispatchConcurrency}
                inputMode="numeric"
                onChange={(value) => {
                  const raw = value.target.value.trim();
                  if (!/^\d+$/.test(raw)) return;
                  const parsed = Number(raw);
                  void setAutoDispatchConcurrency(
                    Math.max(WORKSPACE_REQUIREMENTS_AUTO_DISPATCH_CONCURRENCY_MIN, parsed),
                  );
                }}
                className="app-left-sidebar-requirements-panel__auto-dispatch-concurrency"
                aria-label="自动派发并发数"
              />
            </span>
          </DeferredHoverTooltip>
          <DeferredHoverTooltip title="打开需求管理（⌥R / Alt+R）">
            <button
              title="打开需求管理（⌥R / Alt+R）"
              type="button"
              className={`app-repository-header-btn${memoPanelOpen ? " app-repository-header-btn--active" : ""}`}
              aria-label="打开需求管理"
              aria-pressed={memoPanelOpen}
              onClick={() => toggleWorkspaceMemoPanel()}
            >
              <WorkspaceMemoIcon />
            </button>
          </DeferredHoverTooltip>
          <DeferredHoverTooltip title="新增需求（⌘A / Ctrl+A，输入框外）">
            <button
              title="新增需求（⌘A / Ctrl+A，输入框外）"
              type="button"
              className="app-repository-header-btn"
              aria-label="新增需求"
              onClick={handleCreate}
            >
              <PlusIcon />
            </button>
          </DeferredHoverTooltip>
          <DeferredHoverTooltip title="更多需求操作">
            <Dropdown
              trigger={["click"]}
              getPopupContainer={() => document.body}
              menu={{
                className: "app-workspace-requirements-more-menu",
                items: [
                  { key: "new-collab", label: "新建多仓库协作需求…" },
                  {
                    key: "upgrade-collab",
                    label: "升级为多仓库协作…",
                    disabled: legacyItems.length === 0,
                  },
                  { type: "divider" },
                  {
                    key: "reset-all",
                    icon: <UndoOutlined />,
                    label: "全部退回初始态",
                    disabled: items.length === 0,
                  },
                  { type: "divider" },
                  {
                    key: "delete-all",
                    icon: <DeleteOutlined />,
                    label: "全部删除",
                    danger: true,
                    disabled: items.length === 0,
                  },
                ],
                onClick: ({ key }) => {
                  if (key === "new-collab") openCollabRequirementCreate();
                  if (key === "upgrade-collab") upgradeToCollaboration();
                  if (key === "reset-all") resetAllRequirements();
                  if (key === "delete-all") deleteAllRequirements();
                },
              }}
            >
              <button
                title="更多需求管理操作"
                type="button"
                className="app-repository-header-btn"
                aria-label="更多需求管理操作"
                onClick={(event) => event.stopPropagation()}
              >
                <MoreOutlined />
              </button>
            </Dropdown>
          </DeferredHoverTooltip>
          <DeferredHoverTooltip title={sectionCollapsed ? "展开需求列表" : "收起需求列表"}>
            <button
              title={sectionCollapsed ? "展开需求列表" : "收起需求列表"}
              type="button"
              className="app-repository-header-btn"
              aria-expanded={!sectionCollapsed}
              aria-label={sectionCollapsed ? "展开需求列表" : "收起需求列表"}
              onClick={() => onSectionCollapsedChange(!sectionCollapsed)}
            >
              <ExpandIcon expanded={!sectionCollapsed} />
            </button>
          </DeferredHoverTooltip>
        </div>
      </div>

      {!sectionCollapsed ? (
        <>
          <div className="app-left-sidebar-requirements-panel__filter-bar">
            <span className="app-left-sidebar-requirements-panel__filter-label">状态</span>
            <div className="app-left-sidebar-requirements-panel__status-tags" aria-label="按需求状态过滤">
              {([
                ["open", "待办"],
                ["verifying", "待验证"],
                ["done", "已完成"],
              ] as const).map(([value, label]) => {
                const checked = executionFilter === "all" && statusFilters.includes(value);
                return (
                  <Tag.CheckableTag
                    key={value}
                    checked={checked}
                    onChange={(nextChecked) => {
                      setExecutionFilter("all");
                      setStatusFilters((current) =>
                        nextChecked
                          ? [...new Set([...current, value])]
                          : current.filter((status) => status !== value),
                      );
                    }}
                    className="app-left-sidebar-requirements-panel__status-tag"
                  >
                    {label}
                  </Tag.CheckableTag>
                );
              })}
              {([["running", "运行中"], ["attention", "需处理"]] as const).map(([value, label]) => (
                <Tag.CheckableTag key={value} checked={executionFilter === value}
                  onChange={(checked) => setExecutionFilter(checked ? value : "all")}
                  className="app-left-sidebar-requirements-panel__status-tag">
                  {label}
                </Tag.CheckableTag>
              ))}
            </div>
          </div>
          <div ref={scrollRootRef} className="app-left-sidebar-requirements-panel__body">
          <CollabRequirementsSidebarList
            visible={visible}
            statusFilters={statusFilters}
            executionFilter={executionFilter}
            onCountChange={setCollabOpenCount}
          />
          {loading ? (
            <div className="app-left-sidebar-requirements-panel__empty">加载中…</div>
          ) : displayItems.length === 0 && collabOpenCount > 0 ? null : displayItems.length === 0 ? (
            <div className="app-left-sidebar-requirements-panel__empty app-left-sidebar-requirements-panel__empty--with-action">
              <span className="app-left-sidebar-requirements-panel__empty-text">
                {items.length === 0 ? "暂无需求" : "当前状态暂无"}
              </span>
              <button
                type="button"
                className="app-left-sidebar-requirements-panel__empty-add-btn"
                onClick={
                  items.length === 0
                    ? handleCreate
                    : () => setStatusFilters(["open", "verifying", "done"])
                }
              >
                {items.length === 0 ? "新增" : "查看全部"}
              </button>
            </div>
          ) : (
            <ul className="app-left-sidebar-requirements-panel__list">
              {displayItems.map((item) => {
                const repo = resolveRepoMeta(repositories, item.repositoryId);
                return (
                  <li key={item.id}>
                    <RequirementsPanelRow
                      item={item}
                      repoLabel={repo.label}
                      repoMissing={repo.missing}
                      dispatching={dispatchingId === item.id}
                      executionState={executionStates.get(item.id)!}
                      onOpenPanel={() => handleOpenFull(item)}
                      onDispatch={() => void handleDispatch(item)}
                      onEdit={() => handleEdit(item)}
                      onReset={() => resetRequirement(item)}
                      onDelete={() => void handleDelete(item)}
                      onVerifyDone={() => void handleVerifyDone(item)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
          </div>
        </>
      ) : null}
    </div>
  );
}

function requirementsPanelPropsEqual(
  prev: LeftSidebarRequirementsPanelSlotProps,
  next: LeftSidebarRequirementsPanelSlotProps,
): boolean {
  return (
    prev.visible === next.visible &&
    prev.sectionCollapsed === next.sectionCollapsed &&
    prev.onSectionCollapsedChange === next.onSectionCollapsedChange &&
    prev.activeRepositoryId === next.activeRepositoryId &&
    prev.repositories === next.repositories
  );
}

export const LeftSidebarRequirementsPanelSlot = memo(
  LeftSidebarRequirementsPanelSlotInner,
  requirementsPanelPropsEqual,
);
