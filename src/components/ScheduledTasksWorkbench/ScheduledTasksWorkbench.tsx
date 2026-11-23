import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  App,
  Badge,
  Button,
  Dropdown,
  Empty,
  Input,
  List,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  BranchesOutlined,
  BugOutlined,
  ClockCircleOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  FolderOutlined,
  GatewayOutlined,
  HistoryOutlined,
  LinkOutlined,
  MoreOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SettingOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import { IconAgent } from "../icons/IconAgent";
import type { ColumnsType } from "antd/es/table";
import { openCodeReviewDrawer, WISE_UI_EVENT_SCHEDULED_TASKS_CHANGED } from "../../constants/workflowUiEvents";
import type { Repository, RepositoryScheduledClaudeTask, WorkflowTemplateItem } from "../../types";
import type { ManualRunDirectoryScheduledTaskResult } from "../../hooks/useScheduledClaudeTaskRunner";
import {
  hydrateAutomationPause,
  setGlobalAutomationPause,
  setRepositoryAutomationPause,
  useAutomationPause,
} from "../../services/automationPauseStore";
import {
  clearUnifiedScheduledTaskHistory,
  deleteUnifiedScheduledTask,
  loadUnifiedScheduledTasks,
  setUnifiedScheduledTaskEnabled,
  type UnifiedScheduledTask,
} from "../../services/unifiedScheduledTasks";
import { navigateWiseWorkbench } from "../../services/wiseUiNavigation";
import {
  consumeWorkbenchNavigationIntent,
  peekWorkbenchNavigationIntent,
  subscribeWorkbenchNavigationIntent,
} from "../../stores/workbenchNavigationIntentStore";
import { updateWiseWorkbenchPulse } from "../../stores/wiseWorkbenchPulseStore";
import { WiseCapabilityLoopBar } from "../shared/WiseCapabilityLoopBar";
import { listAgentAutomations } from "../../services/collaboration/agentAutomations";
import { onCollabChanged } from "../../services/collaboration";
import { describeCronExpression } from "../../services/collaboration/cronPresets";
import { SESSION_EXECUTION_ENGINE_LABELS } from "../../constants/sessionExecutionEngine";
import { formatScheduledTaskExecutionKindLabel, resolveScheduledTaskExecutionKind } from "../../utils/scheduledTaskExecution";
import { formatScheduledTaskDispatchTargetLabel } from "../../utils/scheduledTaskDispatchTarget";
import { normalizeScheduledTaskScriptFilePath } from "../../utils/scheduledTaskScript";
import { formatScheduledTaskDuration, formatScheduledTaskResultLabel, resolveScheduledTaskLastKind } from "../../utils/scheduledTaskReliability";
import { RepositoryScheduledTasksModal } from "../RepositoryScheduledTasksModal";
import { GlobalAgentAutomations } from "../Collaboration/automation/GlobalAgentAutomations";
import { CollabAutomationSection } from "../Collaboration/automation/CollabAutomationSection";
import {
  buildDuplicateDraft,
  computeNextRunTimestamp,
  filterDirectoryScheduledTasks,
  formatNextRunLabel,
  formatNextRunRelativeHint,
  formatRelativeTimeFromNow,
  resolveTaskPauseReason,
  SCHEDULED_TASK_STARTER_TEMPLATES,
  summarizeDirectoryScheduledTasks,
  summarizeRecentRuns,
  type DirectoryTaskKindFilter,
  type DirectoryTaskStatusFilter,
  type ScheduledTaskStarterTemplate,
} from "./scheduledTaskTemplates";
import "./ScheduledTasksWorkbench.css";

export interface ScheduledTasksWorkbenchProps {
  repositories: Repository[];
  activeRepositoryId: number | null;
  workflowTemplates?: WorkflowTemplateItem[];
  onRunDirectoryTaskNow?: (entry: UnifiedScheduledTask) => Promise<ManualRunDirectoryScheduledTaskResult>;
  onOpenSessionInChat?: (sessionId: string) => void;
}

type WorkbenchTabKey = "directory" | "agent" | "control";

interface EditorState {
  path: string;
  entry: UnifiedScheduledTask | null;
  draft: Partial<RepositoryScheduledClaudeTask> | null;
  nonce: number;
}

export const ScheduledTasksWorkbench = memo(function ScheduledTasksWorkbench({
  repositories,
  activeRepositoryId,
  workflowTemplates = [],
  onRunDirectoryTaskNow,
  onOpenSessionInChat,
}: ScheduledTasksWorkbenchProps) {
  const { message, modal } = App.useApp();
  const [activeTab, setActiveTab] = useState<WorkbenchTabKey>("directory");
  const [tasks, setTasks] = useState<UnifiedScheduledTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [failures, setFailures] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<DirectoryTaskStatusFilter>("all");
  const [kindFilter, setKindFilter] = useState<DirectoryTaskKindFilter>("all");
  const [repoFilter, setRepoFilter] = useState<string>("all");
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [busy, setBusy] = useState(false);
  const [runningKey, setRunningKey] = useState<string | null>(null);
  const [agentRuleCount, setAgentRuleCount] = useState<number>(0);
  const [agentFilterId, setAgentFilterId] = useState<string | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewPath, setReviewPath] = useState<string>();
  const [selectedRowKeys, setSelectedRowKeys] = useState<string[]>([]);
  const [historyKey, setHistoryKey] = useState<string | null>(null);
  const [historyTriggerFilter, setHistoryTriggerFilter] = useState<"all" | "scheduled" | "manual">("all");
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  const busyRef = useRef(false);
  const sequenceRef = useRef(0);
  const editorNonceRef = useRef(0);
  const automationPause = useAutomationPause();

  const directories = useMemo(
    () => [
      ...new Map(
        repositories
          .filter((repository) => repository.path.trim())
          .map((repository) => [
            repository.path.trim(),
            { path: repository.path.trim(), name: repository.name || repository.path },
          ]),
      ).values(),
    ],
    [repositories],
  );

  const defaultPath =
    (repoFilter !== "all" ? repoFilter : undefined) ||
    repositories.find((repository) => repository.id === activeRepositoryId)?.path.trim() ||
    directories[0]?.path;
  const defaultDirectoryName =
    directories.find((dir) => dir.path === defaultPath)?.name || defaultPath || "";

  const refreshDirectoryTasks = useCallback(async () => {
    const sequence = ++sequenceRef.current;
    setLoading(true);
    try {
      const result = await loadUnifiedScheduledTasks(repositories);
      if (sequence === sequenceRef.current) {
        setTasks(result.tasks);
        setFailures(result.failures);
      }
    } finally {
      if (sequence === sequenceRef.current) setLoading(false);
    }
  }, [repositories]);

  const refreshAgentCount = useCallback(async () => {
    try {
      const rules = await listAgentAutomations();
      setAgentRuleCount(rules.length);
    } catch {
      /* 后端不可用或预览模式下静默忽略 */
    }
  }, []);

  useEffect(() => {
    void hydrateAutomationPause();
  }, []);

  useEffect(() => {
    void refreshDirectoryTasks();
    const onChanged = () => {
      void refreshDirectoryTasks();
    };
    window.addEventListener(WISE_UI_EVENT_SCHEDULED_TASKS_CHANGED, onChanged);
    return () => {
      sequenceRef.current += 1;
      window.removeEventListener(WISE_UI_EVENT_SCHEDULED_TASKS_CHANGED, onChanged);
    };
  }, [refreshDirectoryTasks]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void refreshAgentCount();
    void onCollabChanged(() => void refreshAgentCount())
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [refreshAgentCount]);

  // 每 30 秒刷新相对倒计时
  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // 同步清理已删除任务的选择态
  useEffect(() => {
    if (selectedRowKeys.length === 0) return;
    const validKeys = new Set(tasks.map((entry) => entry.key));
    setSelectedRowKeys((prev) => {
      const next = prev.filter((key) => validKeys.has(key));
      return next.length === prev.length ? prev : next;
    });
  }, [selectedRowKeys.length, tasks]);

  // 当筛选目录从仓库列表移除时自动回到全部
  useEffect(() => {
    if (repoFilter !== "all" && !directories.some((dir) => dir.path === repoFilter)) {
      setRepoFilter("all");
    }
  }, [directories, repoFilter]);

  const mutate = useCallback(
    async (action: () => Promise<unknown>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        await action();
        window.dispatchEvent(new CustomEvent(WISE_UI_EVENT_SCHEDULED_TASKS_CHANGED));
      } catch (error) {
        message.error(error instanceof Error ? error.message : "操作失败，请重试");
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [message],
  );

  const openNewTaskEditor = useCallback(
    (draft: Partial<RepositoryScheduledClaudeTask> | null = null, targetPath?: string) => {
      const resolvedPath = targetPath?.trim() || defaultPath;
      if (!resolvedPath) {
        message.warning("请先在工作台添加至少一个仓库目录");
        return;
      }
      editorNonceRef.current += 1;
      setEditor({
        path: resolvedPath,
        entry: null,
        draft,
        nonce: editorNonceRef.current,
      });
    },
    [defaultPath, message],
  );

  const openEditTaskEditor = useCallback((entry: UnifiedScheduledTask) => {
    editorNonceRef.current += 1;
    setEditor({
      path: entry.repositoryPath,
      entry,
      draft: null,
      nonce: editorNonceRef.current,
    });
  }, []);

  useEffect(() => {
    updateWiseWorkbenchPulse({
      scheduledTaskCount: tasks.length,
      workflowBoundScheduleCount: tasks.filter((entry) => Boolean(entry.task.workflowId?.trim())).length,
      agentAutomationCount: agentRuleCount,
    });
  }, [agentRuleCount, tasks]);

  useEffect(() => {
    const applyPendingIntent = () => {
      const peeked = peekWorkbenchNavigationIntent("scheduled-tasks");
      if (!peeked) return;
      const intent = consumeWorkbenchNavigationIntent("scheduled-tasks", peeked.id);
      if (!intent) return;
      if (intent.tab === "directory" || intent.tab === "agent" || intent.tab === "control") {
        setActiveTab(intent.tab);
      }
      if (intent.agentId) {
        setActiveTab("agent");
        setAgentFilterId(intent.agentId);
      } else if (intent.tab === "agent") {
        setAgentFilterId(null);
      }
      if (intent.action === "create-workflow-schedule" && intent.workflowId) {
        setActiveTab("directory");
        const matched = workflowTemplates.find((tpl) => tpl.id === intent.workflowId);
        const wfName = matched?.name ?? intent.workflowId;
        openNewTaskEditor({
          title: `定时执行：${wfName}`,
          cronExpression: "0 9 * * *",
          executionKind: "claude",
          workflowId: intent.workflowId,
          contentMarkdown: `按计划触发工作流「${wfName}」并输出执行报告。`,
          enabled: true,
        });
      }
    };
    applyPendingIntent();
    return subscribeWorkbenchNavigationIntent(applyPendingIntent);
  }, [openNewTaskEditor, workflowTemplates]);

  const handleApplyStarterTemplate = useCallback(
    (tpl: ScheduledTaskStarterTemplate) => {
      openNewTaskEditor({
        title: tpl.title,
        cronExpression: tpl.cronExpression,
        executionKind: tpl.executionKind,
        contentMarkdown: tpl.contentMarkdown,
        enabled: true,
      });
    },
    [openNewTaskEditor],
  );

  const handleRunNow = useCallback(
    async (entry: UnifiedScheduledTask) => {
      if (!onRunDirectoryTaskNow || runningKey) return;
      setRunningKey(entry.key);
      try {
        const result = await onRunDirectoryTaskNow(entry);
        if (result.ok) {
          if (result.sessionId && onOpenSessionInChat) {
            const sessionId = result.sessionId;
            message.success({
              content: (
                <Space size={8}>
                  <span>{`已触发「${entry.task.title}」：${result.message}`}</span>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0, height: "auto" }}
                    onClick={() => onOpenSessionInChat(sessionId)}
                  >
                    查看会话
                  </Button>
                </Space>
              ),
              duration: 5,
            });
          } else {
            message.success(`已执行「${entry.task.title}」：${result.message}`);
          }
        } else if (result.kind === "retrying" || result.kind === "skipped") {
          message.warning(`「${entry.task.title}」：${result.message}`);
        } else {
          message.error(`「${entry.task.title}」执行失败：${result.message}`);
        }
      } catch (error) {
        message.error(error instanceof Error ? error.message : "立即执行失败");
      } finally {
        setRunningKey(null);
      }
    },
    [message, onOpenSessionInChat, onRunDirectoryTaskNow, runningKey],
  );

  const nowDate = useMemo(() => new Date(nowTick), [nowTick]);

  const summary = useMemo(
    () => summarizeDirectoryScheduledTasks(tasks, automationPause, nowDate),
    [tasks, automationPause, nowDate],
  );

  const visibleTasks = useMemo(
    () =>
      filterDirectoryScheduledTasks(
        tasks,
        { query, status: statusFilter, kind: kindFilter, repositoryPath: repoFilter },
        automationPause,
      ),
    [tasks, query, statusFilter, kindFilter, repoFilter, automationPause],
  );

  const selectedEntries = useMemo(() => {
    if (selectedRowKeys.length === 0) return [];
    const keySet = new Set(selectedRowKeys);
    return tasks.filter((entry) => keySet.has(entry.key));
  }, [selectedRowKeys, tasks]);

  const historyEntry = useMemo(
    () => (historyKey ? tasks.find((entry) => entry.key === historyKey) ?? null : null),
    [historyKey, tasks],
  );

  const hasActiveFilters =
    query.trim().length > 0 || statusFilter !== "all" || kindFilter !== "all" || repoFilter !== "all";

  const resetFilters = useCallback(() => {
    setQuery("");
    setStatusFilter("all");
    setKindFilter("all");
    setRepoFilter("all");
  }, []);

  const handleBatchToggleEnabled = useCallback(
    (enabled: boolean) => {
      if (selectedEntries.length === 0) return;
      void mutate(async () => {
        for (const entry of selectedEntries) {
          if (entry.task.enabled !== enabled) {
            await setUnifiedScheduledTaskEnabled(entry, enabled);
          }
        }
        setSelectedRowKeys([]);
        message.success(`已批量${enabled ? "启用" : "停用"} ${selectedEntries.length} 条任务`);
      });
    },
    [message, mutate, selectedEntries],
  );

  const handleBatchDelete = useCallback(() => {
    if (selectedEntries.length === 0) return;
    modal.confirm({
      title: `批量删除已选的 ${selectedEntries.length} 条定时任务？`,
      content: "删除后将不再按计划自动触发，此操作不可撤销。",
      okText: "确认删除",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: () =>
        mutate(async () => {
          for (const entry of selectedEntries) {
            await deleteUnifiedScheduledTask(entry);
          }
          setSelectedRowKeys([]);
          message.success(`已删除 ${selectedEntries.length} 条定时任务`);
        }),
    });
  }, [message, modal, mutate, selectedEntries]);

  const taskCountByRepoPath = useMemo(() => {
    const map = new Map<string, { total: number; enabled: number }>();
    for (const entry of tasks) {
      const prev = map.get(entry.repositoryPath) ?? { total: 0, enabled: 0 };
      prev.total += 1;
      if (entry.task.enabled) prev.enabled += 1;
      map.set(entry.repositoryPath, prev);
    }
    return map;
  }, [tasks]);

  const pausedDirectories = useMemo(
    () =>
      directories.filter((dir) => automationPause.repositoryPaths.includes(dir.path)),
    [directories, automationPause.repositoryPaths],
  );

  const columns = useMemo<ColumnsType<UnifiedScheduledTask>>(
    () => [
      {
        title: "启用",
        key: "enabled",
        width: 60,
        render: (_, entry) => (
          <Switch
            size="small"
            checked={entry.task.enabled}
            disabled={busy || loading}
            aria-label={`${entry.task.title} 启用状态`}
            onChange={(enabled) => void mutate(() => setUnifiedScheduledTaskEnabled(entry, enabled))}
          />
        ),
      },
      {
        title: "任务",
        key: "title",
        render: (_, entry) => {
          const kind = resolveScheduledTaskExecutionKind(entry.task);
          const repoPaused = automationPause.repositoryPaths.includes(entry.repositoryPath);
          const filePath = kind === "script" ? normalizeScheduledTaskScriptFilePath(entry.task.scriptFilePath) : null;
          const dispatchLabel =
            kind === "script"
              ? filePath
                ? `文件 · ${filePath.split("/").pop() || filePath}`
                : "内联脚本"
              : formatScheduledTaskDispatchTargetLabel({
                  workflowId: entry.task.workflowId,
                  workflowName: workflowTemplates.find((wf) => wf.id === entry.task.workflowId)?.name,
                });
          const engineLabel =
            kind === "claude" && !entry.task.workflowId && entry.task.executionEngine
              ? SESSION_EXECUTION_ENGINE_LABELS[entry.task.executionEngine]?.short ?? entry.task.executionEngine
              : null;

          const previewText = (
            kind === "script"
              ? filePath || entry.task.contentMarkdown
              : entry.task.contentMarkdown
          )
            .replace(/\s+/g, " ")
            .trim();

          return (
            <div className="st-workbench__task-cell">
              <div className="st-workbench__task-title-row">
                <button
                  type="button"
                  className="st-workbench__task-name"
                  onClick={() => openEditTaskEditor(entry)}
                >
                  {entry.task.title || "未命名任务"}
                </button>
                {repoPaused ? (
                  <Tag color="warning" bordered={false}>
                    仓级暂停
                  </Tag>
                ) : null}
              </div>
              {previewText ? (
                <div className="st-workbench__task-preview" title={previewText}>
                  {previewText}
                </div>
              ) : null}
              <div className="st-workbench__task-meta">
                <Tooltip title={entry.repositoryPath}>
                  <span className="st-workbench__repo-chip">
                    <FolderOutlined /> {entry.repositoryName || entry.repositoryPath}
                  </span>
                </Tooltip>
                <Tag bordered={false} color={kind === "script" ? "cyan" : entry.task.workflowId ? "purple" : "blue"}>
                  {formatScheduledTaskExecutionKindLabel(entry.task)} · {dispatchLabel}
                </Tag>
                {engineLabel ? <Tag bordered={false}>{engineLabel}</Tag> : null}
              </div>
            </div>
          );
        },
      },
      {
        title: "执行周期",
        key: "cron",
        width: 164,
        render: (_, entry) => (
          <div className="st-workbench__cron-cell">
            <span className="st-workbench__cron-human">
              {describeCronExpression(entry.task.cronExpression)}
            </span>
            <code className="st-workbench__cron-code">{entry.task.cronExpression}</code>
          </div>
        ),
      },
      {
        title: "下次执行",
        key: "next",
        width: 144,
        sorter: (a, b) => {
          const aPause = resolveTaskPauseReason(a, automationPause);
          const bPause = resolveTaskPauseReason(b, automationPause);
          const aTs = aPause ? Number.POSITIVE_INFINITY : computeNextRunTimestamp(a.task.cronExpression, nowDate) ?? Number.POSITIVE_INFINITY;
          const bTs = bPause ? Number.POSITIVE_INFINITY : computeNextRunTimestamp(b.task.cronExpression, nowDate) ?? Number.POSITIVE_INFINITY;
          return aTs - bTs;
        },
        render: (_, entry) => {
          const pauseReason = resolveTaskPauseReason(entry, automationPause);
          const text = formatNextRunLabel(entry.task.cronExpression, pauseReason, nowDate);
          const relative = formatNextRunRelativeHint(entry.task.cronExpression, pauseReason, nowDate);
          return (
            <div className="st-workbench__next-cell">
              <span className={pauseReason ? "st-workbench__muted" : "st-workbench__mono"}>
                {text}
              </span>
              {relative ? <small className="st-workbench__next-relative">{relative}</small> : null}
            </div>
          );
        },
      },
      {
        title: "最近执行",
        key: "last",
        width: 174,
        sorter: (a, b) => (a.task.lastExecutedAt ?? 0) - (b.task.lastExecutedAt ?? 0),
        render: (_, entry) => {
          if (!entry.task.lastExecutedAt) {
            return <span className="st-workbench__muted">尚未执行</span>;
          }
          const kind = resolveScheduledTaskLastKind(entry.task);
          const color =
            kind === "failed"
              ? "error"
              : kind === "retrying"
                ? "warning"
                : kind === "ok"
                  ? "success"
                  : "default";
          const stamp = new Date(entry.task.lastExecutedAt).toLocaleString("zh-CN", {
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          });
          const lastSessionId = entry.task.lastSessionId;
          return (
            <div className="st-workbench__last-run">
              <div className="st-workbench__last-run-top">
                <Tooltip title={entry.task.lastExecuteMessage || "点击查看运行记录"}>
                  <button
                    type="button"
                    className="st-workbench__last-run-btn"
                    onClick={() => setHistoryKey(entry.key)}
                  >
                    <Tag color={color} bordered={false}>
                      {formatScheduledTaskResultLabel(entry.task)}
                    </Tag>
                  </button>
                </Tooltip>
                {lastSessionId && onOpenSessionInChat ? (
                  <Tooltip title="打开最近一次执行生成的会话">
                    <Button
                      type="link"
                      size="small"
                      icon={<LinkOutlined />}
                      className="st-workbench__session-link"
                      onClick={() => onOpenSessionInChat(lastSessionId)}
                    >
                      会话
                    </Button>
                  </Tooltip>
                ) : null}
              </div>
              <small>{stamp}</small>
              {(kind === "failed" || kind === "retrying" || kind === "skipped") && entry.task.lastExecuteMessage ? (
                <span className="st-workbench__last-run-err" title={entry.task.lastExecuteMessage}>
                  {entry.task.lastExecuteMessage}
                </span>
              ) : null}
            </div>
          );
        },
      },
      {
        title: "操作",
        key: "actions",
        width: 156,
        render: (_, entry) => {
          const isPausedRepo = automationPause.repositoryPaths.includes(entry.repositoryPath);
          const lastSessionId = entry.task.lastSessionId;
          return (
            <Space size={2}>
              {onRunDirectoryTaskNow ? (
                <Tooltip title="立即试运行（不影响下次计划时间）">
                  <Button
                    type="text"
                    size="small"
                    icon={<PlayCircleOutlined />}
                    aria-label={`立即执行 ${entry.task.title}`}
                    loading={runningKey === entry.key}
                    disabled={busy || (runningKey !== null && runningKey !== entry.key)}
                    onClick={() => void handleRunNow(entry)}
                  />
                </Tooltip>
              ) : null}
              <Tooltip title="查看运行记录">
                <Button
                  type="text"
                  size="small"
                  icon={<HistoryOutlined />}
                  aria-label={`查看 ${entry.task.title} 运行记录`}
                  onClick={() => setHistoryKey(entry.key)}
                />
              </Tooltip>
              <Tooltip title="编辑任务">
                <Button
                  type="text"
                  size="small"
                  icon={<EditOutlined />}
                  aria-label={`编辑 ${entry.task.title}`}
                  onClick={() => openEditTaskEditor(entry)}
                />
              </Tooltip>
              <Dropdown
                trigger={["click"]}
                menu={{
                  items: [
                    ...(lastSessionId && onOpenSessionInChat
                      ? [{ key: "open-session", label: "查看最近会话", icon: <LinkOutlined /> }]
                      : []),
                    { key: "history", label: "查看运行记录", icon: <HistoryOutlined /> },
                    { key: "duplicate", label: "复制任务", icon: <CopyOutlined />, disabled: busy },
                    {
                      key: "toggle-repo-pause",
                      label: isPausedRepo ? "恢复该目录调度" : "暂停该目录调度",
                      icon: <PauseCircleOutlined />,
                      disabled: busy,
                    },
                    { type: "divider" },
                    { key: "delete", label: "删除任务", danger: true, disabled: busy },
                  ],
                  onClick: ({ key }) => {
                    if (key === "open-session" && lastSessionId && onOpenSessionInChat) {
                      onOpenSessionInChat(lastSessionId);
                    }
                    if (key === "history") {
                      setHistoryKey(entry.key);
                    }
                    if (key === "duplicate") {
                      openNewTaskEditor(buildDuplicateDraft(entry.task), entry.repositoryPath);
                    }
                    if (key === "toggle-repo-pause") {
                      void mutate(() => setRepositoryAutomationPause(entry.repositoryPath, !isPausedRepo));
                    }
                    if (key === "delete") {
                      modal.confirm({
                        title: `删除任务「${entry.task.title}」？`,
                        content: "删除后将不再按计划自动触发。",
                        okText: "删除",
                        cancelText: "取消",
                        okButtonProps: { danger: true },
                        onOk: () => mutate(() => deleteUnifiedScheduledTask(entry)),
                      });
                    }
                  },
                }}
              >
                <Button
                  type="text"
                  size="small"
                  aria-label={`${entry.task.title} 更多操作`}
                  disabled={busy}
                  icon={<MoreOutlined />}
                />
              </Dropdown>
            </Space>
          );
        },
      },
    ],
    [
      automationPause,
      busy,
      handleRunNow,
      loading,
      modal,
      mutate,
      nowDate,
      onOpenSessionInChat,
      onRunDirectoryTaskNow,
      openEditTaskEditor,
      openNewTaskEditor,
      runningKey,
      workflowTemplates,
    ],
  );

  const selectedRepoPaused =
    repoFilter !== "all" && automationPause.repositoryPaths.includes(repoFilter);

  return (
    <div className="st-workbench" aria-label="定时任务工作台">
      <header className="st-workbench__header">
        <div className="st-workbench__header-left">
          <div className="st-workbench__title-row">
            <span className="st-workbench__title-icon">
              <ClockCircleOutlined />
            </span>
            <Typography.Title level={4} className="st-workbench__title">
              定时任务
            </Typography.Title>
            <div className="st-workbench__stats">
              <span className="st-workbench__stat-pill">
                目录任务 <strong>{summary.active}</strong> / {summary.total}
              </span>
              <span className="st-workbench__stat-pill">
                智能体 Routine <strong>{agentRuleCount}</strong>
              </span>
              {summary.failed > 0 ? (
                <button
                  type="button"
                  className="st-workbench__stat-pill st-workbench__stat-pill--warn"
                  onClick={() => {
                    setActiveTab("directory");
                    setStatusFilter("failed");
                  }}
                >
                  异常 {summary.failed}
                </button>
              ) : null}
              {summary.earliestNextRun && !automationPause.global ? (
                <span className="st-workbench__stat-pill st-workbench__stat-pill--next">
                  下次：{summary.earliestNextRun.title} ·{" "}
                  {new Date(summary.earliestNextRun.nextRunAt).toLocaleString("zh-CN", {
                    month: "2-digit",
                    day: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                    hour12: false,
                  })}
                  （{formatRelativeTimeFromNow(summary.earliestNextRun.nextRunAt, nowTick)}）
                </span>
              ) : null}
            </div>
          </div>
          <p className="st-workbench__subtitle">
            集中管理目录定时任务（AI 会话 / 工作流 / Shell 脚本）、智能体自动化（Cron / 轮询 / 事件 / Webhook）与全局调度控制。
          </p>
        </div>

        <div className="st-workbench__header-actions">
          <Button
            size="small"
            icon={<BranchesOutlined />}
            onClick={() => navigateWiseWorkbench("workflows")}
          >
            工作流
          </Button>
          <Button
            size="small"
            icon={<GatewayOutlined />}
            onClick={() => navigateWiseWorkbench("channels")}
          >
            远程入口
          </Button>
          <label className="st-workbench__pause-toggle">
            <Switch
              size="small"
              aria-label="全局暂停"
              checked={automationPause.global}
              disabled={busy}
              onChange={(checked) => void mutate(() => setGlobalAutomationPause(checked))}
            />
            <span>全局暂停</span>
          </label>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => {
              void refreshDirectoryTasks();
              void refreshAgentCount();
            }}
          >
            刷新
          </Button>
          <Dropdown
            trigger={["click"]}
            menu={{
              items: [
                ...SCHEDULED_TASK_STARTER_TEMPLATES.map((tpl) => ({
                  key: `tpl:${tpl.id}`,
                  label: `${tpl.title}（${describeCronExpression(tpl.cronExpression)}）`,
                  icon: <ThunderboltOutlined />,
                })),
                { type: "divider" },
                { key: "code-review", label: "代码审查", icon: <BugOutlined /> },
              ],
              onClick: ({ key }) => {
                if (key === "code-review") {
                  setReviewPath(defaultPath);
                  setReviewOpen(true);
                  return;
                }
                const tplId = key.replace(/^tpl:/, "");
                const tpl = SCHEDULED_TASK_STARTER_TEMPLATES.find((item) => item.id === tplId);
                if (tpl) handleApplyStarterTemplate(tpl);
              },
            }}
          >
            <Button size="small" icon={<ThunderboltOutlined />} disabled={!defaultPath}>
              模板新建
            </Button>
          </Dropdown>
          <Button
            size="small"
            type="primary"
            icon={<PlusOutlined />}
            disabled={!defaultPath}
            onClick={() => openNewTaskEditor(null)}
          >
            新建定时任务
          </Button>
        </div>
      </header>

      <WiseCapabilityLoopBar activeStage="automation" compact />

      {automationPause.global ? (
        <Alert
          type="warning"
          showIcon
          className="st-workbench__global-banner"
          message="全局调度已暂停"
          description="暂停期间所有目录定时任务不会触发且不消耗 Cron 槽位，多仓库协作也不会领取新任务；恢复后将自动补跑最近一档。"
          action={
            <Button
              size="small"
              type="primary"
              ghost
              disabled={busy}
              onClick={() => void mutate(() => setGlobalAutomationPause(false))}
            >
              立即恢复
            </Button>
          }
        />
      ) : null}

      <div className="st-workbench__nav">
        <Segmented<WorkbenchTabKey>
          value={activeTab}
          onChange={setActiveTab}
          options={[
            {
              value: "directory",
              label: (
                <span className="st-workbench__tab-label">
                  <ClockCircleOutlined />
                  <span>目录定时任务</span>
                  <Badge count={tasks.length} showZero size="small" color="var(--ant-color-fill-secondary)" style={{ color: "var(--ant-color-text-secondary)", boxShadow: "none" }} />
                </span>
              ),
            },
            {
              value: "agent",
              label: (
                <span className="st-workbench__tab-label">
                  <IconAgent />
                  <span>智能体自动化</span>
                  <Badge count={agentRuleCount} showZero size="small" color="var(--ant-color-fill-secondary)" style={{ color: "var(--ant-color-text-secondary)", boxShadow: "none" }} />
                </span>
              ),
            },
            {
              value: "control",
              label: (
                <span className="st-workbench__tab-label">
                  <SettingOutlined />
                  <span>调度与运行控制</span>
                  {pausedDirectories.length > 0 ? (
                    <Badge count={pausedDirectories.length} size="small" color="orange" />
                  ) : null}
                </span>
              ),
            },
          ]}
        />
      </div>

      <main className="st-workbench__body">
        {activeTab === "directory" ? (
          <section className="st-workbench__section" aria-label="目录定时任务列表">
            <div className="st-workbench__toolbar">
              <Space wrap size={8}>
                <Segmented<DirectoryTaskStatusFilter>
                  size="small"
                  value={statusFilter}
                  onChange={setStatusFilter}
                  options={[
                    { label: `全部 (${summary.total})`, value: "all" },
                    { label: `运行中 (${summary.active})`, value: "enabled" },
                    { label: `已暂停 (${summary.paused})`, value: "paused" },
                    { label: `异常 (${summary.failed})`, value: "failed" },
                  ]}
                />
                <Select<DirectoryTaskKindFilter>
                  size="small"
                  style={{ width: 128 }}
                  value={kindFilter}
                  onChange={setKindFilter}
                  aria-label="按执行方式筛选"
                  options={[
                    { value: "all", label: "全部方式" },
                    { value: "claude", label: "AI 提示词" },
                    { value: "workflow", label: "团队工作流" },
                    { value: "script", label: "Shell 脚本" },
                  ]}
                />
                <Select<string>
                  size="small"
                  showSearch
                  optionFilterProp="label"
                  style={{ width: 200 }}
                  value={repoFilter}
                  onChange={setRepoFilter}
                  aria-label="按执行目录筛选"
                  options={[
                    { value: "all", label: `全部目录 (${directories.length})` },
                    ...directories.map((dir) => {
                      const paused = automationPause.repositoryPaths.includes(dir.path);
                      return {
                        value: dir.path,
                        label: paused ? `${dir.name}（已暂停）` : dir.name,
                      };
                    }),
                  ]}
                />
                {repoFilter !== "all" ? (
                  <label className="st-workbench__pause-toggle">
                    <Switch
                      size="small"
                      checked={selectedRepoPaused}
                      disabled={busy}
                      onChange={(checked) =>
                        void mutate(() => setRepositoryAutomationPause(repoFilter, checked))
                      }
                    />
                    <span>仓级暂停</span>
                  </label>
                ) : null}
              </Space>

              <Input
                size="small"
                allowClear
                className="st-workbench__search"
                aria-label="搜索定时任务"
                placeholder="搜索任务名称、Cron、提示词或目录"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>

            {failures.length > 0 ? (
              <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 12 }}
                message="部分目录任务读取失败"
                description={`${failures.join("、")}：请刷新后重试，现有任务不会被修改。`}
              />
            ) : null}

            {tasks.length === 0 && !loading ? (
              <div className="st-workbench__empty">
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={failures.length ? "任务未能完整加载" : "还没有目录定时任务"}
                />
                <p className="st-workbench__empty-hint">
                  {directories.length
                    ? `可从下方常用模板一键创建${directories.length > 1 && defaultDirectoryName ? `（默认目录：${defaultDirectoryName}，可在抽屉内切换）` : ""}，或点击右上角「新建定时任务」自定义周期与执行方式。`
                    : "请先在工作台添加至少一个仓库目录，再创建目录定时任务。"}
                </p>
                {directories.length > 0 ? (
                  <div className="st-workbench__template-grid">
                    {SCHEDULED_TASK_STARTER_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        className="st-workbench__template-card"
                        onClick={() => handleApplyStarterTemplate(tpl)}
                      >
                        <div className="st-workbench__template-head">
                          <strong>{tpl.title}</strong>
                          <Tag bordered={false} color={tpl.executionKind === "script" ? "cyan" : "blue"}>
                            {tpl.executionKind === "script" ? "脚本" : "AI"}
                          </Tag>
                        </div>
                        <span className="st-workbench__template-desc">{tpl.summary}</span>
                        <code className="st-workbench__cron-code">{describeCronExpression(tpl.cronExpression)}</code>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <>
                {selectedRowKeys.length > 0 ? (
                  <div className="st-workbench__batch-bar" role="region" aria-label="批量操作">
                    <span className="st-workbench__batch-count">
                      已选 <strong>{selectedRowKeys.length}</strong> 项
                    </span>
                    <Space size={6} wrap>
                      <Button size="small" disabled={busy} onClick={() => handleBatchToggleEnabled(true)}>
                        批量启用
                      </Button>
                      <Button size="small" disabled={busy} onClick={() => handleBatchToggleEnabled(false)}>
                        批量停用
                      </Button>
                      <Button size="small" danger icon={<DeleteOutlined />} disabled={busy} onClick={handleBatchDelete}>
                        批量删除
                      </Button>
                      <Button size="small" type="text" onClick={() => setSelectedRowKeys([])}>
                        取消选择
                      </Button>
                    </Space>
                  </div>
                ) : null}
                <Table<UnifiedScheduledTask>
                  className="st-workbench__table"
                  size="small"
                  rowKey="key"
                  pagination={false}
                  loading={loading}
                  dataSource={visibleTasks}
                  scroll={{ x: 920 }}
                  rowSelection={{
                    selectedRowKeys,
                    onChange: (keys) => setSelectedRowKeys(keys.map(String)),
                  }}
                  locale={{
                    emptyText: (
                      <div className="st-workbench__filter-empty">
                        <span>没有符合筛选条件的定时任务</span>
                        {hasActiveFilters ? (
                          <Button size="small" type="link" onClick={resetFilters}>
                            重置筛选条件
                          </Button>
                        ) : null}
                      </div>
                    ),
                  }}
                  columns={columns}
                />
              </>
            )}

            <p className="st-workbench__footer-hint">
              支持按 5 段 Cron 在后台自动触发（AI 新建会话 / 团队工作流 / Shell 内联或仓库脚本）。应用保持运行时生效；点击行内「▶」可随时立即试运行，不影响下次定时触发。
            </p>
          </section>
        ) : null}

        {activeTab === "agent" ? (
          <section className="st-workbench__section" aria-label="智能体自动化">
            {agentFilterId ? (
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 12 }}
                message={`当前仅展示智能体（${agentFilterId}）的自动化规则`}
                action={
                  <Space size={6}>
                    <Button
                      size="small"
                      onClick={() => navigateWiseWorkbench("agents", { tab: "agents", agentId: agentFilterId })}
                    >
                      编辑该智能体
                    </Button>
                    <Button size="small" type="primary" ghost onClick={() => setAgentFilterId(null)}>
                      查看全部智能体规则
                    </Button>
                  </Space>
                }
              />
            ) : null}
            <GlobalAgentAutomations agentId={agentFilterId ?? undefined} />
          </section>
        ) : null}

        {activeTab === "control" ? (
          <section className="st-workbench__section st-workbench__control-stack" aria-label="调度与运行控制">
            <div className="st-workbench__card">
              <div className="st-workbench__card-head">
                <div>
                  <strong>目录调度开关（仓级暂停）</strong>
                  <p className="st-workbench__card-desc">
                    单独暂停某个仓库目录的定时任务调度；暂停期间不消耗 Cron 槽，恢复后补跑最近一档。
                  </p>
                </div>
                {pausedDirectories.length > 0 ? (
                  <Button
                    size="small"
                    disabled={busy}
                    onClick={() =>
                      void mutate(async () => {
                        for (const dir of pausedDirectories) {
                          await setRepositoryAutomationPause(dir.path, false);
                        }
                      })
                    }
                  >
                    全部恢复 ({pausedDirectories.length})
                  </Button>
                ) : null}
              </div>

              {directories.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂未添加仓库目录" />
              ) : (
                <div className="st-workbench__repo-pause-list">
                  {directories.map((dir) => {
                    const counts = taskCountByRepoPath.get(dir.path) ?? { total: 0, enabled: 0 };
                    const paused = automationPause.repositoryPaths.includes(dir.path);
                    return (
                      <div key={dir.path} className="st-workbench__repo-pause-row">
                        <div className="st-workbench__repo-pause-info">
                          <span className="st-workbench__repo-pause-name">{dir.name}</span>
                          <span className="st-workbench__repo-pause-path" title={dir.path}>
                            {dir.path}
                          </span>
                        </div>
                        <Space size={12}>
                          <Tag bordered={false}>
                            {counts.enabled} / {counts.total} 已启用
                          </Tag>
                          <label className="st-workbench__pause-toggle">
                            <Switch
                              size="small"
                              checked={paused}
                              disabled={busy}
                              aria-label={`${dir.name} 仓级暂停`}
                              onChange={(checked) =>
                                void mutate(() => setRepositoryAutomationPause(dir.path, checked))
                              }
                            />
                            <span>{paused ? "已暂停" : "正常调度"}</span>
                          </label>
                        </Space>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="st-workbench__card">
              <CollabAutomationSection repositories={repositories} />
            </div>
          </section>
        ) : null}
      </main>

      {editor ? (
        <RepositoryScheduledTasksModal
          key={`${editor.path}:${editor.entry?.key ?? "new"}:${editor.nonce}`}
          open
          editorOnly
          initialTask={editor.entry?.task ?? null}
          draftTask={editor.draft}
          repositoryPath={editor.path}
          repositoryDisplayName={editor.entry?.repositoryName ?? ""}
          executionDirectories={directories}
          workflowTemplates={workflowTemplates}
          onRunTaskNow={
            onRunDirectoryTaskNow
              ? async (savedPath, savedTask) => {
                  const repoName =
                    directories.find((dir) => dir.path === savedPath)?.name || savedPath;
                  await handleRunNow({
                    key: JSON.stringify([savedPath, savedTask.id]),
                    repositoryPath: savedPath,
                    repositoryName: repoName,
                    task: savedTask,
                  });
                }
              : undefined
          }
          onClose={() => {
            setEditor(null);
            void refreshDirectoryTasks();
          }}
        />
      ) : null}

      <Modal
        title={historyEntry ? `${historyEntry.task.title || "未命名任务"} · 运行记录` : "运行记录"}
        open={historyEntry != null}
        footer={null}
        width={660}
        onCancel={() => {
          setHistoryKey(null);
          setHistoryTriggerFilter("all");
        }}
      >
        {historyEntry ? (() => {
          const allRuns =
            historyEntry.task.recentRuns && historyEntry.task.recentRuns.length > 0
              ? historyEntry.task.recentRuns
              : historyEntry.task.lastExecutedAt
                ? [
                    {
                      id: "legacy-last",
                      executedAt: historyEntry.task.lastExecutedAt,
                      trigger: "scheduled" as const,
                      kind: resolveScheduledTaskLastKind(historyEntry.task) ?? "ok",
                      message: historyEntry.task.lastExecuteMessage,
                      sessionId: historyEntry.task.lastSessionId,
                    },
                  ]
                : [];
          const runStats = summarizeRecentRuns(allRuns);
          const filteredRuns =
            historyTriggerFilter === "all"
              ? allRuns
              : allRuns.filter((run) => run.trigger === historyTriggerFilter);
          return (
            <div className="st-workbench__history-modal">
              <div className="st-workbench__history-meta">
                <Space size={6} wrap>
                  <Tag bordered={false}>
                    <FolderOutlined /> {historyEntry.repositoryName || historyEntry.repositoryPath}
                  </Tag>
                  <Tag bordered={false}>{describeCronExpression(historyEntry.task.cronExpression)}</Tag>
                  <code className="st-workbench__cron-code">{historyEntry.task.cronExpression}</code>
                </Space>
                <Space size={6}>
                  {historyEntry.task.recentRuns && historyEntry.task.recentRuns.length > 0 ? (
                    <Popconfirm
                      title="清空该任务的运行历史记录？"
                      okText="清空"
                      cancelText="取消"
                      onConfirm={() =>
                        void mutate(async () => {
                          await clearUnifiedScheduledTaskHistory(historyEntry);
                          message.success("已清空运行记录");
                        })
                      }
                    >
                      <Button size="small" icon={<DeleteOutlined />} disabled={busy}>
                        清空记录
                      </Button>
                    </Popconfirm>
                  ) : null}
                  {onRunDirectoryTaskNow ? (
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      icon={<PlayCircleOutlined />}
                      loading={runningKey === historyEntry.key}
                      disabled={busy || (runningKey !== null && runningKey !== historyEntry.key)}
                      onClick={() => void handleRunNow(historyEntry)}
                    >
                      立即试运行
                    </Button>
                  ) : null}
                </Space>
              </div>
              {allRuns.length > 0 ? (
                <div className="st-workbench__history-bar">
                  <span className="st-workbench__muted">
                    共 {runStats.total} 次 · 正常 {runStats.ok} · 异常 {runStats.abnormal}
                  </span>
                  <Segmented<"all" | "scheduled" | "manual">
                    size="small"
                    value={historyTriggerFilter}
                    onChange={setHistoryTriggerFilter}
                    options={[
                      { value: "all", label: `全部 (${runStats.total})` },
                      { value: "scheduled", label: `定时 (${runStats.total - runStats.manual})` },
                      { value: "manual", label: `手动 (${runStats.manual})` },
                    ]}
                  />
                </div>
              ) : null}
              <List
                size="small"
                dataSource={filteredRuns}
                locale={{ emptyText: allRuns.length > 0 ? "当前筛选下暂无运行记录" : "暂无运行记录，点击右上角「立即试运行」可验证任务配置" }}
                renderItem={(run) => {
                  const tagColor =
                    run.kind === "failed"
                      ? "error"
                      : run.kind === "retrying"
                        ? "warning"
                        : run.kind === "ok"
                          ? "success"
                          : "default";
                  const statusLabel = formatScheduledTaskResultLabel({
                    executionKind: historyEntry.task.executionKind,
                    lastExecuteKind: run.kind,
                    lastExecutedAt: run.executedAt,
                  });
                  const durationText = formatScheduledTaskDuration(run.durationMs);
                  const itemActions = [
                    ...(run.message
                      ? [
                          <Button
                            key="copy-log"
                            size="small"
                            type="link"
                            icon={<CopyOutlined />}
                            onClick={() =>
                              void navigator.clipboard
                                .writeText(run.message!)
                                .then(() => message.success("已复制执行日志"))
                                .catch(() => message.error("复制失败"))
                            }
                          >
                            复制
                          </Button>,
                        ]
                      : []),
                    ...(run.sessionId && onOpenSessionInChat
                      ? [
                          <Button
                            key="open-session"
                            size="small"
                            type="link"
                            icon={<LinkOutlined />}
                            onClick={() => {
                              setHistoryKey(null);
                              onOpenSessionInChat(run.sessionId!);
                            }}
                          >
                            查看会话
                          </Button>,
                        ]
                      : []),
                  ];
                  return (
                    <List.Item
                      className="st-workbench__history-item"
                      actions={itemActions.length > 0 ? itemActions : undefined}
                    >
                      <div className="st-workbench__history-row">
                        <div className="st-workbench__history-row-head">
                          <Tag color={tagColor} bordered={false}>
                            {statusLabel}
                          </Tag>
                          <Tag bordered={false} color={run.trigger === "manual" ? "geekblue" : "default"}>
                            {run.trigger === "manual" ? "手动试运行" : "定时触发"}
                          </Tag>
                          <span className="st-workbench__mono">
                            {new Date(run.executedAt).toLocaleString("zh-CN", { hour12: false })}
                          </span>
                          {durationText ? (
                            <span className="st-workbench__muted">耗时 {durationText}</span>
                          ) : null}
                        </div>
                        {run.message ? (
                          <pre className="st-workbench__history-msg">{run.message}</pre>
                        ) : null}
                      </div>
                    </List.Item>
                  );
                }}
              />
            </div>
          );
        })() : null}
      </Modal>

      <Modal
        title="代码审查"
        open={reviewOpen}
        onCancel={() => setReviewOpen(false)}
        okText="开始审查"
        cancelText="取消"
        okButtonProps={{ disabled: !reviewPath }}
        onOk={() => {
          const repository = repositories.find((item) => item.path.trim() === reviewPath);
          if (!repository || !reviewPath) return;
          openCodeReviewDrawer({
            repositoryPath: reviewPath,
            repositoryName: repository.name,
            executionEngine: repository.executionEngine,
            autoStart: true,
            initialScope: "uncommitted",
          });
          setReviewOpen(false);
        }}
      >
        <label>
          执行目录
          <Select
            aria-label="代码审查执行目录"
            value={reviewPath}
            onChange={setReviewPath}
            options={directories.map((directory) => ({ value: directory.path, label: directory.name }))}
            style={{ width: "100%", marginTop: 8 }}
          />
        </label>
      </Modal>
    </div>
  );
});
