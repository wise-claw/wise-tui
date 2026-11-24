import {
  BranchesOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  CloudUploadOutlined,
  DeleteOutlined,
  DesktopOutlined,
  DiffOutlined,
  EyeOutlined,
  GatewayOutlined,
  GithubOutlined,
  InboxOutlined,
  LinkOutlined,
  MergeCellsOutlined,
  PartitionOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  PullRequestOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SendOutlined,
  SettingOutlined,
  SwapOutlined,
  SyncOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import {
  Alert,
  Button,
  Empty,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
  Tooltip,
  Typography,
  message,
} from "antd";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { Repository } from "../../types";
import { executeWorkflowChannelNotify } from "../../services/workflowChannelNotify";
import { navigateWiseWorkbench } from "../../services/wiseUiNavigation";
import { updateWiseWorkbenchPulse } from "../../stores/wiseWorkbenchPulseStore";
import {
  acceptWorktreeInboxTask,
  discardWorktreeInboxTask,
  enqueueBatchWorktreeInboxMerge,
  enqueueWorktreeInboxMerge,
  executeWorktreeInboxTask,
  getWorktreeInboxSummary,
  inspectWorktreeInboxDiff,
  launchParallelWorktreeTasks,
  listWorktreeInboxTasks,
  parseWorktreeAutoHistory,
  parseWorktreeConflictFiles,
  requestChangesAndRerunWorktreeTask,
  subscribeWorktreeInboxChanged,
  type WorktreeAutoEvent,
  type WorktreeInboxDiffPreview,
  type WorktreeInboxSummary,
  type WorktreeInboxTask,
  type WorktreeInboxTaskStatus,
  type WorktreeMergeQueueStatus,
} from "../../services/worktreeInbox";
import {
  createPrForWorktreeTask,
  parsePrCiChecks,
  pruneWorktreePrWatchers,
  setWorktreePrAutoFixEnabled,
  startWorktreePrWatcher,
  stopAllWorktreePrWatchers,
  stopWorktreePrWatcher,
  syncAndAutoFixWorktreePr,
} from "../../services/worktreePr";
import {
  listWorktreePreviews,
  parseWorktreeUiVerifyEvidence,
  runWorktreeUiRegression,
  startWorktreePreview,
  stopWorktreePreview,
  type WorktreePreviewInfo,
} from "../../services/worktreePreview";
import {
  checkWorktreeBudget,
  getWorktreeAutonomyPolicy,
  reconcileInterruptedWorktreeTasks,
  saveWorktreeAutonomyPolicy,
  type WorktreeAutoActionMode,
  type WorktreeAutonomyPolicy,
  type WorktreeBudgetSnapshot,
} from "../../services/worktreeAutonomy";
import {
  getWorktreeTriggerRule,
  listWorktreeTriggerEvents,
  parseGithubIssueSourceRef,
  pollGithubIssuesForWorktree,
  saveWorktreeTriggerRule,
  type WorktreeTriggerEvent,
  type WorktreeTriggerRule,
} from "../../services/worktreeTriggers";
import {
  AuthorPanelEmptyShell,
  AuthorPanelHubTab,
  AuthorPanelHubTabs,
  AuthorPanelListShell,
  AuthorPanelPageShell,
} from "../AuthorPanel/AuthorPanelPageShell";
import "./WorktreeInboxPanel.css";

export interface WorktreeInboxPanelProps {
  repositories: Repository[];
  activeRepositoryId: number | null;
}

type InboxLaneKey =
  | "ready_for_review"
  | "running"
  | "changes_requested"
  | "merged"
  | "failed"
  | "discarded"
  | "all";

interface ParallelTaskDraft {
  key: string;
  repositoryPath: string;
  engine: SessionExecutionEngine;
  title: string;
  prompt: string;
  dependsOnIndex: number | null;
}

const ENGINE_OPTIONS: { label: string; value: SessionExecutionEngine }[] = [
  { label: "Claude Code", value: "claude" },
  { label: "Codex RPC", value: "codex-rpc" },
  { label: "DeepSeek", value: "deepseek" },
  { label: "CodeBuddy", value: "codebuddy" },
  { label: "Cursor", value: "cursor" },
  { label: "OpenCode", value: "opencode" },
];

const HEAL_ATTEMPT_OPTIONS = [
  { label: "自愈关闭（0 轮）", value: 0 },
  { label: "最多自愈 1 轮", value: 1 },
  { label: "最多自愈 2 轮（推荐）", value: 2 },
  { label: "最多自愈 3 轮", value: 3 },
];

const AUTO_ACTION_MODE_OPTIONS: { label: string; value: WorktreeAutoActionMode }[] = [
  { label: "仅人工验收（最保守）", value: "review_only" },
  { label: "低风险全绿自动入队合入", value: "auto_merge_low_risk" },
  { label: "低风险全绿自动提 PR", value: "auto_pr_low_risk" },
];

const STATUS_META: Record<WorktreeInboxTaskStatus, { label: string; color: string }> = {
  queued: { label: "排队中", color: "default" },
  running: { label: "执行中", color: "processing" },
  verifying: { label: "硬验证中", color: "cyan" },
  healing: { label: "自动自愈中", color: "purple" },
  merge_queued: { label: "合入队列中", color: "geekblue" },
  ready_for_review: { label: "待验收", color: "gold" },
  changes_requested: { label: "待修改", color: "orange" },
  merged: { label: "已合入", color: "green" },
  failed: { label: "失败", color: "red" },
  discarded: { label: "已丢弃", color: "default" },
};

const MERGE_QUEUE_META: Record<
  WorktreeMergeQueueStatus,
  { label: string; color: string } | null
> = {
  none: null,
  queued: { label: "队列等待中", color: "default" },
  rebasing: { label: "Rebase 到最新 HEAD", color: "processing" },
  resolving_conflicts: { label: "AI 自动解冲突中", color: "purple" },
  re_verifying: { label: "解冲突后 M1 复验中", color: "cyan" },
  merged: { label: "队列合入成功", color: "green" },
  conflict_failed: { label: "合入受阻", color: "red" },
};

const EVENT_PHASE_LABEL: Record<WorktreeAutoEvent["phase"], { label: string; color: string }> = {
  initial: { label: "首轮校验", color: "default" },
  self_heal: { label: "M1 自动自愈", color: "purple" },
  engine_fallback: { label: "M4 换引擎回退", color: "magenta" },
  rebase_conflict: { label: "Rebase 解冲突", color: "geekblue" },
  post_rebase_verify: { label: "合入前 M1 复验", color: "cyan" },
  pr_auto_fix: { label: "PR 反馈自动修复", color: "volcano" },
  autonomy_gate: { label: "分级自治放行", color: "lime" },
  merged: { label: "队列合入完成", color: "green" },
};

const CI_STATUS_META: Record<WorktreeInboxTask["prCiStatus"], { label: string; color: string }> = {
  unknown: { label: "CI 待检测", color: "default" },
  pending: { label: "CI 运行中", color: "processing" },
  passing: { label: "CI 通过", color: "green" },
  failing: { label: "CI 失败", color: "red" },
};

const REVIEW_STATUS_META: Record<
  WorktreeInboxTask["prReviewStatus"],
  { label: string; color: string }
> = {
  none: { label: "待评审", color: "default" },
  pending: { label: "评审中", color: "gold" },
  approved: { label: "已批准", color: "green" },
  changes_requested: { label: "要求修改", color: "red" },
  commented: { label: "有评审意见", color: "orange" },
};

const UI_VERIFY_META: Record<
  WorktreeInboxTask["uiVerifyStatus"],
  { label: string; color: string } | null
> = {
  none: null,
  running: { label: "UI 回归中", color: "processing" },
  passed: { label: "UI 回归通过", color: "green" },
  failed: { label: "UI 回归失败", color: "red" },
  skipped: { label: "UI 已跳过", color: "default" },
};

function repoBasename(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function formatDuration(ms: number): string {
  if (ms <= 0) return "-";
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  return `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`;
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function createDraftRow(defaultRepoPath: string): ParallelTaskDraft {
  return {
    key: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    repositoryPath: defaultRepoPath,
    engine: "claude",
    title: "",
    prompt: "",
    dependsOnIndex: null,
  };
}

function renderDiffLines(patch: string) {
  if (!patch.trim()) {
    return <Typography.Text type="secondary">当前 Worktree 暂无代码变更。</Typography.Text>;
  }
  return (
    <pre className="worktree-inbox-panel__pre">
      {patch.split("\n").map((line, idx) => {
        const cls = line.startsWith("+") && !line.startsWith("+++")
          ? "worktree-inbox-panel__diff-add"
          : line.startsWith("-") && !line.startsWith("---")
            ? "worktree-inbox-panel__diff-del"
            : line.startsWith("@@")
              ? "worktree-inbox-panel__diff-hunk"
              : undefined;
        return (
          <div key={idx} className={cls}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

export function WorktreeInboxPanel({
  repositories,
  activeRepositoryId,
}: WorktreeInboxPanelProps) {
  const activeRepoPath = useMemo(() => {
    const found = repositories.find((r) => r.id === activeRepositoryId);
    return found?.path?.trim() ?? repositories[0]?.path?.trim() ?? "";
  }, [repositories, activeRepositoryId]);

  // "__ALL__" 表示跨仓库全局验收收件箱
  const [repoScope, setRepoScope] = useState<string>("__ALL__");
  const [lane, setLane] = useState<InboxLaneKey>("ready_for_review");
  const [tasks, setTasks] = useState<WorktreeInboxTask[]>([]);
  const [summary, setSummary] = useState<WorktreeInboxSummary>({
    total: 0,
    running: 0,
    healing: 0,
    mergeQueued: 0,
    readyForReview: 0,
    changesRequested: 0,
    merged: 0,
    failed: 0,
    discarded: 0,
  });
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [diffPreview, setDiffPreview] = useState<WorktreeInboxDiffPreview | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [batchQueueing, setBatchQueueing] = useState(false);
  const [runningPreviews, setRunningPreviews] = useState<Record<string, WorktreePreviewInfo>>({});

  const [launcherOpen, setLauncherOpen] = useState(false);
  const [maxHealAttempts, setMaxHealAttempts] = useState<number>(2);
  const [enableEngineFallback, setEnableEngineFallback] = useState<boolean>(true);
  const [drafts, setDrafts] = useState<ParallelTaskDraft[]>(() => [
    createDraftRow(activeRepoPath),
    createDraftRow(activeRepoPath),
  ]);
  const [launching, setLaunching] = useState(false);
  const [feedbackText, setFeedbackText] = useState("");
  const [policyOpen, setPolicyOpen] = useState(false);
  const [autonomyPolicy, setAutonomyPolicy] = useState<WorktreeAutonomyPolicy | null>(null);
  const [policyDraft, setPolicyDraft] = useState<WorktreeAutonomyPolicy | null>(null);
  const [budgetSnapshot, setBudgetSnapshot] = useState<WorktreeBudgetSnapshot | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [triggerOpen, setTriggerOpen] = useState(false);
  const [triggerRule, setTriggerRule] = useState<WorktreeTriggerRule | null>(null);
  const [triggerDraft, setTriggerDraft] = useState<WorktreeTriggerRule | null>(null);
  const [triggerEvents, setTriggerEvents] = useState<WorktreeTriggerEvent[]>([]);
  const [savingTrigger, setSavingTrigger] = useState(false);
  const [pollingIssues, setPollingIssues] = useState(false);
  const pollingIssuesRef = useRef(false);
  const reconciledOnMountRef = useRef(false);

  useEffect(() => {
    if (!activeRepoPath) return;
    setDrafts((prev) =>
      prev.map((d) => (d.repositoryPath ? d : { ...d, repositoryPath: activeRepoPath })),
    );
  }, [activeRepoPath]);

  const effectiveRepoFilter = repoScope === "__ALL__" ? null : repoScope;
  const triggerRepoPath = effectiveRepoFilter || activeRepoPath;

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [sum, list, previews, policy, budget, trigRule, trigEvents] = await Promise.all([
        getWorktreeInboxSummary(effectiveRepoFilter),
        listWorktreeInboxTasks({
          repositoryPath: effectiveRepoFilter,
          statusFilter: lane === "all" || lane === "running" ? null : lane,
          limit: 120,
        }),
        listWorktreePreviews().catch(() => [] as WorktreePreviewInfo[]),
        getWorktreeAutonomyPolicy(effectiveRepoFilter).catch(() => null),
        checkWorktreeBudget(effectiveRepoFilter).catch(() => null),
        triggerRepoPath ? getWorktreeTriggerRule(triggerRepoPath).catch(() => null) : Promise.resolve(null),
        listWorktreeTriggerEvents({ repositoryPath: effectiveRepoFilter, limit: 20 }).catch(
          () => [] as WorktreeTriggerEvent[],
        ),
      ]);
      if (policy) {
        setAutonomyPolicy(policy);
        setPolicyDraft((prev) => (prev && prev.repositoryPath === policy.repositoryPath ? prev : policy));
      }
      if (budget) setBudgetSnapshot(budget);
      updateWiseWorkbenchPulse({
        worktreeReadyForReviewCount: sum.readyForReview ?? 0,
        worktreeActiveCount: (sum.running ?? 0) + (sum.healing ?? 0) + (sum.mergeQueued ?? 0),
      });
      if (trigRule) {
        setTriggerRule(trigRule);
        setTriggerDraft((prev) =>
          prev && prev.repositoryPath === trigRule.repositoryPath ? prev : trigRule,
        );
      }
      setTriggerEvents(trigEvents);
      const previewMap: Record<string, WorktreePreviewInfo> = {};
      for (const p of previews) previewMap[p.taskId] = p;
      setRunningPreviews(previewMap);
      const filtered =
        lane === "running"
          ? list.filter((t) =>
              ["queued", "running", "verifying", "healing", "merge_queued"].includes(t.status),
            )
          : list;
      setSummary(sum);
      setTasks(filtered);
      setSelectedTaskId((curr) => {
        if (curr && filtered.some((t) => t.id === curr)) return curr;
        return filtered[0]?.id ?? null;
      });
    } catch (err) {
      message.error(`加载异步验收收件箱失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [effectiveRepoFilter, triggerRepoPath, lane]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 应用启动/首次打开收件箱时自动对账恢复因重启中断的孤儿任务
  useEffect(() => {
    if (reconciledOnMountRef.current || !autonomyPolicy?.autoRecoverOnLaunch) return;
    reconciledOnMountRef.current = true;
    void reconcileInterruptedWorktreeTasks(null)
      .then((report) => {
        if (report.recoveredCount > 0) {
          message.info(report.summary);
          void refresh();
        }
      })
      .catch(() => {});
  }, [autonomyPolicy?.autoRecoverOnLaunch, refresh]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void subscribeWorktreeInboxChanged(() => {
      if (!cancelled) void refresh();
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [refresh]);

  const selectedTask = useMemo(
    () => tasks.find((t) => t.id === selectedTaskId) ?? null,
    [tasks, selectedTaskId],
  );

  const selectedAutoHistory = useMemo(
    () => parseWorktreeAutoHistory(selectedTask?.fallbackHistoryJson),
    [selectedTask?.fallbackHistoryJson],
  );

  const selectedConflictFiles = useMemo(
    () => parseWorktreeConflictFiles(selectedTask?.conflictFilesJson),
    [selectedTask?.conflictFilesJson],
  );

  const selectedPrChecks = useMemo(
    () => parsePrCiChecks(selectedTask?.prCiSummaryJson),
    [selectedTask?.prCiSummaryJson],
  );

  const selectedUiEvidence = useMemo(
    () => parseWorktreeUiVerifyEvidence(selectedTask?.uiVerifyEvidenceJson),
    [selectedTask?.uiVerifyEvidenceJson],
  );

  const selectedActivePreview = selectedTask ? runningPreviews[selectedTask.id] ?? null : null;

  // 自动为开启 CI/Review 监听的活跃 PR 启动后台轮询，及时裁剪已离开当前视图的定时器，面板卸载时全量释放
  useEffect(() => {
    const activeWatchedIds = new Set<string>();
    for (const t of tasks) {
      if (
        t.prNumber !== null &&
        (t.prState === "open" || t.prState === "draft") &&
        t.prAutoFixEnabled
      ) {
        activeWatchedIds.add(t.id);
        startWorktreePrWatcher(t, () => {
          void refresh();
        });
      } else if (t.prNumber !== null && (!t.prAutoFixEnabled || t.prState === "merged" || t.prState === "closed")) {
        stopWorktreePrWatcher(t.id);
      }
    }
    pruneWorktreePrWatchers(activeWatchedIds);
  }, [tasks, refresh]);

  useEffect(() => {
    return () => {
      stopAllWorktreePrWatchers();
    };
  }, []);

  const batchEligibleTasks = useMemo(
    () =>
      tasks.filter(
        (t) => t.status === "ready_for_review" && t.gatePassed !== false,
      ),
    [tasks],
  );

  const loadDiff = useCallback(async (task: WorktreeInboxTask | null) => {
    if (!task || task.status === "merged" || task.status === "discarded") {
      setDiffPreview(null);
      return;
    }
    setDiffLoading(true);
    try {
      const preview = await inspectWorktreeInboxDiff(task.worktreePath);
      setDiffPreview(preview);
    } catch {
      setDiffPreview(null);
    } finally {
      setDiffLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDiff(selectedTask);
  }, [selectedTask, loadDiff]);

  const handleLaunchBatch = useCallback(async () => {
    const indexMap = new Map<number, number>();
    const valid: {
      repositoryPath: string;
      engine: SessionExecutionEngine;
      title: string;
      prompt: string;
      maxHealAttempts: number;
      dependsOnIndex: number | null;
    }[] = [];
    drafts.forEach((d, rawIdx) => {
      const repo = d.repositoryPath.trim();
      const prompt = d.prompt.trim();
      if (!repo || !prompt) return;
      const mappedDep =
        d.dependsOnIndex !== null && indexMap.has(d.dependsOnIndex)
          ? (indexMap.get(d.dependsOnIndex) ?? null)
          : null;
      indexMap.set(rawIdx, valid.length);
      valid.push({
        repositoryPath: repo,
        engine: d.engine,
        title: d.title.trim(),
        prompt,
        maxHealAttempts,
        dependsOnIndex: mappedDep,
      });
    });

    if (valid.length === 0) {
      message.warning("请至少填写一条包含目标仓库和任务描述的并行任务");
      return;
    }
    setLaunching(true);
    try {
      const created = await launchParallelWorktreeTasks(valid, { enableEngineFallback });
      const dagCount = created.filter((t) => Boolean(t.dependsOnTaskId)).length;
      message.success(
        `已派发 ${valid.length} 路隔离 Worktree 任务${dagCount > 0 ? `（含 ${dagCount} 路 DAG 依赖排队）` : ""}（自动自愈上限 ${maxHealAttempts} 轮${enableEngineFallback ? "，已开启 M4 换引擎回退" : ""}）`,
      );
      setLauncherOpen(false);
      setDrafts([createDraftRow(activeRepoPath), createDraftRow(activeRepoPath)]);
      setLane("running");
      await refresh();
    } catch (err) {
      message.error(`并行派发失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLaunching(false);
    }
  }, [drafts, activeRepoPath, maxHealAttempts, enableEngineFallback, refresh]);

  const handleEnqueueMerge = useCallback(
    async (task: WorktreeInboxTask, strategy: "merge" | "cherry_pick") => {
      setBusyAction(`${task.id}_mq_${strategy}`);
      try {
        const res = await enqueueWorktreeInboxMerge({ task, strategy });
        message.success(
          `已通过 Merge Queue（${res.strategy === "cherry_pick" ? "Cherry-pick" : "Merge"}）无冲突合入「${task.title}」并清理临时 Worktree`,
        );
        await refresh();
      } catch (err) {
        message.error(`Merge Queue 合入受阻：${err instanceof Error ? err.message : String(err)}`);
        await refresh();
      } finally {
        setBusyAction(null);
      }
    },
    [refresh],
  );

  const handleBatchEnqueueMerge = useCallback(async () => {
    if (batchEligibleTasks.length === 0) {
      message.info("当前视图下暂无可入队的通过项");
      return;
    }
    setBatchQueueing(true);
    try {
      const res = await enqueueBatchWorktreeInboxMerge(batchEligibleTasks, "merge");
      if (res.failed.length === 0) {
        message.success(`全部 ${res.succeeded} 个任务已按序完成 Rebase 与无冲突合入`);
      } else {
        message.warning(
          `批量合入完成：成功 ${res.succeeded} 个，受阻 ${res.failed.length} 个（已保留原分支等待处理）`,
        );
      }
      await refresh();
    } finally {
      setBatchQueueing(false);
    }
  }, [batchEligibleTasks, refresh]);

  const handleAcceptDirect = useCallback(
    async (task: WorktreeInboxTask, strategy: "merge" | "cherry_pick") => {
      setBusyAction(`${task.id}_${strategy}`);
      try {
        const res = await acceptWorktreeInboxTask({ taskId: task.id, strategy });
        message.success(
          `已直接通过 ${res.strategy === "cherry_pick" ? "Cherry-pick" : "Merge"} 合入「${task.title}」并清理临时 Worktree`,
        );
        await refresh();
      } catch (err) {
        message.error(`合入失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyAction(null);
      }
    },
    [refresh],
  );

  const handleNotifyChannels = useCallback(async (task: WorktreeInboxTask) => {
    setBusyAction(`${task.id}_notify`);
    try {
      const statusLabel = STATUS_META[task.status]?.label ?? task.status;
      const body = [
        `- 仓库：${repoBasename(task.repositoryPath)}`,
        `- 分支：${task.branchName}`,
        `- 状态：${statusLabel}（引擎：${task.activeEngine || task.engine}）`,
        `- 变更统计：${task.diffFilesCount} 个文件（+${task.diffInsertions} / -${task.diffDeletions}）`,
        task.prUrl ? `- PR：${task.prUrl}` : "",
        task.summary ? `- 摘要：${task.summary}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      const res = await executeWorkflowChannelNotify(
        {
          channel: "all",
          title: `Wise 并行验收 · ${task.title}`,
          message: body,
          continueOnError: true,
        },
        {},
      );
      if (res.ok) {
        message.success(res.summary || "已推送验收摘要至远程通道");
      } else {
        message.warning({
          content: (
            <Space size={6}>
              <span>{res.summary || "尚未配置推送通道"}</span>
              <Button
                size="small"
                type="link"
                style={{ padding: 0, height: "auto" }}
                onClick={() => navigateWiseWorkbench("channels")}
              >
                去配置远程入口
              </Button>
            </Space>
          ),
          duration: 5,
        });
      }
    } finally {
      setBusyAction(null);
    }
  }, []);

  const handleRequestChanges = useCallback(
    async (task: WorktreeInboxTask) => {
      const fb = feedbackText.trim();
      if (!fb) {
        message.warning("请先填写修改意见");
        return;
      }
      setBusyAction(`${task.id}_changes`);
      try {
        await requestChangesAndRerunWorktreeTask({ taskId: task.id, feedback: fb });
        setFeedbackText("");
        message.success("已记录评审批注，并在原隔离 Worktree 中启动续跑修改");
        await refresh();
      } catch (err) {
        message.error(`打回修改失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyAction(null);
      }
    },
    [feedbackText, refresh],
  );

  const handleRetry = useCallback(
    async (task: WorktreeInboxTask) => {
      setBusyAction(`${task.id}_retry`);
      try {
        void executeWorktreeInboxTask(task, { enableEngineFallback });
        message.info("已在原 Worktree 重新启动执行（含自动自愈闭环）");
        await refresh();
      } finally {
        setBusyAction(null);
      }
    },
    [enableEngineFallback, refresh],
  );

  const handleCreatePr = useCallback(
    async (task: WorktreeInboxTask, draft: boolean) => {
      setBusyAction(`${task.id}_pr_${draft ? "draft" : "open"}`);
      try {
        const res = await createPrForWorktreeTask({
          task,
          draft,
          autoFixEnabled: true,
        });
        message.success(
          `已推送分支 ${res.pushedBranch} 并创建 PR #${res.prNumber}（已开启 CI / Review 自动修复监听）`,
        );
        await refresh();
      } catch (err) {
        message.error(`创建 PR 失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyAction(null);
      }
    },
    [refresh],
  );

  const handleSyncPr = useCallback(
    async (task: WorktreeInboxTask, forceFix: boolean) => {
      setBusyAction(`${task.id}_pr_sync_${forceFix ? "fix" : "check"}`);
      try {
        const res = await syncAndAutoFixWorktreePr({ task, forceFix });
        if (res.pushedFix) {
          message.success(res.message);
        } else {
          message.info(res.message);
        }
        await refresh();
      } catch (err) {
        message.error(`同步 PR 状态失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyAction(null);
      }
    },
    [refresh],
  );

  const handleTogglePrAutoFix = useCallback(
    async (task: WorktreeInboxTask, enabled: boolean) => {
      try {
        const updated = await setWorktreePrAutoFixEnabled(task, enabled);
        if (enabled) {
          startWorktreePrWatcher(updated, () => {
            void refresh();
          });
          message.success(`已为 PR #${task.prNumber} 开启 CI / Review 自动修复监听`);
        } else {
          stopWorktreePrWatcher(task.id);
          message.info(`已暂停 PR #${task.prNumber} 自动修复监听`);
        }
        await refresh();
      } catch (err) {
        message.error(`更新 PR 监听开关失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [refresh],
  );

  const handleRunUiRegression = useCallback(
    async (task: WorktreeInboxTask) => {
      setBusyAction(`${task.id}_ui_verify`);
      try {
        const res = await runWorktreeUiRegression({ task });
        if (res.passed) {
          message.success(res.summary);
        } else {
          message.warning(res.summary);
        }
        await refresh();
      } catch (err) {
        message.error(`UI 预览回归失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyAction(null);
      }
    },
    [refresh],
  );

  const handleTogglePreviewServer = useCallback(
    async (task: WorktreeInboxTask) => {
      const isRunning = Boolean(runningPreviews[task.id]);
      setBusyAction(`${task.id}_preview_toggle`);
      try {
        if (isRunning) {
          await stopWorktreePreview(task.id);
          message.info(`已停止「${task.title}」的隔离预览服务`);
        } else {
          const info = await startWorktreePreview({ taskId: task.id });
          if (info.ready) {
            message.success(`隔离预览服务已就绪：${info.url}`);
          } else {
            message.warning(`预览服务已启动但暂未响应：${info.url}`);
          }
        }
        await refresh();
      } catch (err) {
        message.error(`预览服务操作失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyAction(null);
      }
    },
    [runningPreviews, refresh],
  );

  const handleDiscard = useCallback(
    async (task: WorktreeInboxTask) => {
      setBusyAction(`${task.id}_discard`);
      try {
        stopWorktreePrWatcher(task.id);
        await discardWorktreeInboxTask(task.id);
        message.success("已丢弃该任务并清理临时 Worktree 与分支");
        await refresh();
      } catch (err) {
        message.error(`丢弃失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyAction(null);
      }
    },
    [refresh],
  );

  const handleSavePolicy = useCallback(async () => {
    if (!policyDraft) return;
    setSavingPolicy(true);
    try {
      const saved = await saveWorktreeAutonomyPolicy({
        repositoryPath: effectiveRepoFilter,
        maxConcurrentWorktrees: policyDraft.maxConcurrentWorktrees,
        dailyTaskBudget: policyDraft.dailyTaskBudget,
        maxTaskDurationMs: policyDraft.maxTaskDurationMs,
        autoActionMode: policyDraft.autoActionMode,
        lowRiskMaxFiles: policyDraft.lowRiskMaxFiles,
        lowRiskMaxChangedLines: policyDraft.lowRiskMaxChangedLines,
        protectedPathPatterns: policyDraft.protectedPathPatterns,
        requireGatePass: policyDraft.requireGatePass,
        autoRecoverOnLaunch: policyDraft.autoRecoverOnLaunch,
      });
      setAutonomyPolicy(saved);
      setPolicyDraft(saved);
      message.success(
        `已保存${effectiveRepoFilter ? `「${repoBasename(effectiveRepoFilter)}」` : "全局"}分级自治与熔断策略`,
      );
      await refresh();
    } catch (err) {
      message.error(`保存自治策略失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingPolicy(false);
    }
  }, [policyDraft, effectiveRepoFilter, refresh]);

  const handleManualReconcile = useCallback(async () => {
    setReconciling(true);
    try {
      const report = await reconcileInterruptedWorktreeTasks(effectiveRepoFilter);
      if (report.recoveredCount > 0) {
        message.success(report.summary);
      } else {
        message.info(report.summary);
      }
      await refresh();
    } catch (err) {
      message.error(`对账恢复失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setReconciling(false);
    }
  }, [effectiveRepoFilter, refresh]);

  const handleSaveTriggerRule = useCallback(async () => {
    if (!triggerDraft || !triggerRepoPath) return;
    setSavingTrigger(true);
    try {
      const saved = await saveWorktreeTriggerRule({
        repositoryPath: triggerRepoPath,
        enabled: triggerDraft.enabled,
        sourceType: triggerDraft.sourceType,
        labelFilter: triggerDraft.labelFilter,
        defaultEngine: triggerDraft.defaultEngine,
        maxHealAttempts: triggerDraft.maxHealAttempts,
        pollIntervalSec: triggerDraft.pollIntervalSec,
        commentBackOnPr: triggerDraft.commentBackOnPr,
      });
      setTriggerRule(saved);
      setTriggerDraft(saved);
      message.success(`已保存「${repoBasename(triggerRepoPath)}」GitHub Issues 自动触发规则`);
      await refresh();
    } catch (err) {
      message.error(`保存触发器规则失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingTrigger(false);
    }
  }, [triggerDraft, triggerRepoPath, refresh]);

  const handlePollGithubIssues = useCallback(
    async (silent = false) => {
      if (!triggerRepoPath) {
        if (!silent) message.warning("请先选择目标仓库");
        return;
      }
      if (pollingIssuesRef.current) return;
      pollingIssuesRef.current = true;
      setPollingIssues(true);
      try {
        const res = await pollGithubIssuesForWorktree(triggerRepoPath);
        for (const task of res.dispatchedTasks) {
          void executeWorktreeInboxTask(task, { enableEngineFallback });
        }
        if (!silent || res.dispatchedTasks.length > 0) {
          message.success(res.summary);
        }
        await refresh();
      } catch (err) {
        if (!silent) {
          message.error(`拉取 GitHub Issues 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        pollingIssuesRef.current = false;
        setPollingIssues(false);
      }
    },
    [triggerRepoPath, enableEngineFallback, refresh],
  );

  // 开启外部触发器自动轮询时，按配置周期自动拉取新 Issue 并派发隔离 Worktree（后台隐藏时暂停）
  useEffect(() => {
    if (!triggerRule?.enabled || !triggerRepoPath) return;
    const ms = Math.max(30, triggerRule.pollIntervalSec) * 1000;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (pollingIssuesRef.current) return;
      void handlePollGithubIssues(true);
    }, ms);
    return () => clearInterval(timer);
  }, [triggerRule?.enabled, triggerRule?.pollIntervalSec, triggerRepoPath, handlePollGithubIssues]);

  const renderedDiffLines = useMemo(
    () => renderDiffLines(diffPreview?.diffPatch ?? ""),
    [diffPreview?.diffPatch],
  );

  const repoSelectOptions = useMemo(
    () => [
      { value: "__ALL__", label: "全部仓库（全局收件箱）" },
      ...repositories.map((r) => ({
        value: r.path,
        label: r.name || repoBasename(r.path),
      })),
    ],
    [repositories],
  );

  const taskRepoOptions = useMemo(
    () =>
      repositories.map((r) => ({
        value: r.path,
        label: r.name || repoBasename(r.path),
      })),
    [repositories],
  );

  return (
    <AuthorPanelPageShell
      icon={<InboxOutlined />}
      title="并行编排与验收收件箱"
      subtitle="并发派发隔离 Git Worktree 任务，M1 失败自动自愈与 M4 换引擎回退，合入时自动排队 Rebase、AI 解冲突并复验"
      toolbarLayout="stacked"
      actions={
        <Space size={8} wrap>
          <Select
            size="small"
            style={{ width: 200 }}
            value={repoScope}
            options={repoSelectOptions}
            onChange={(v) => {
              setRepoScope(v);
              setPolicyDraft(null);
            }}
          />
          {budgetSnapshot ? (
            <Tooltip
              title={
                budgetSnapshot.blockedReason ||
                `并发上限 ${budgetSnapshot.maxConcurrentWorktrees} 路，24h 日预算 ${budgetSnapshot.dailyTaskBudget} 次`
              }
            >
              <Tag
                color={budgetSnapshot.canDispatch ? "blue" : "red"}
                icon={<SafetyCertificateOutlined />}
                style={{ marginInlineEnd: 0 }}
              >
                并发 {budgetSnapshot.activeRunningCount}/{budgetSnapshot.maxConcurrentWorktrees} · 今日{" "}
                {budgetSnapshot.todayTaskCount}/{budgetSnapshot.dailyTaskBudget}
              </Tag>
            </Tooltip>
          ) : null}
          {lane === "ready_for_review" && batchEligibleTasks.length > 0 ? (
            <Popconfirm
              title={`确认将当前 ${batchEligibleTasks.length} 个通过项全部加入串行 Merge Queue？`}
              description="同仓库任务将严格串行执行 Rebase → 冲突自动消解 → M1 复验 → 合入并清理。"
              onConfirm={() => void handleBatchEnqueueMerge()}
            >
              <Button
                size="small"
                icon={<MergeCellsOutlined />}
                loading={batchQueueing}
              >
                全部入队合入 ({batchEligibleTasks.length})
              </Button>
            </Popconfirm>
          ) : null}
          <Button
            size="small"
            icon={<GithubOutlined />}
            type={triggerOpen ? "default" : "text"}
            onClick={() => {
              if (!triggerOpen && triggerRule) setTriggerDraft(triggerRule);
              setTriggerOpen((v) => !v);
            }}
          >
            外部触发器{triggerRule?.enabled ? " (运行中)" : ""}
          </Button>
          <Button
            size="small"
            icon={<SettingOutlined />}
            type={policyOpen ? "default" : "text"}
            onClick={() => {
              if (!policyOpen && autonomyPolicy) setPolicyDraft(autonomyPolicy);
              setPolicyOpen((v) => !v);
            }}
          >
            自治策略
          </Button>
          <Button
            size="small"
            type="primary"
            icon={<PlayCircleOutlined />}
            onClick={() => setLauncherOpen((v) => !v)}
          >
            {launcherOpen ? "收起派发台" : "并行派发任务"}
          </Button>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void refresh()}
          >
            刷新
          </Button>
        </Space>
      }
      toolbar={
        <AuthorPanelHubTabs aria-label="验收收件箱状态筛选">
          <AuthorPanelHubTab
            active={lane === "ready_for_review"}
            label="待验收"
            count={summary.readyForReview}
            onClick={() => setLane("ready_for_review")}
          />
          <AuthorPanelHubTab
            active={lane === "running"}
            label="运行 / 自愈 / 合入中"
            count={summary.running}
            onClick={() => setLane("running")}
          />
          <AuthorPanelHubTab
            active={lane === "changes_requested"}
            label="待修改"
            count={summary.changesRequested}
            onClick={() => setLane("changes_requested")}
          />
          <AuthorPanelHubTab
            active={lane === "merged"}
            label="已合入"
            count={summary.merged}
            onClick={() => setLane("merged")}
          />
          <AuthorPanelHubTab
            active={lane === "failed"}
            label="失败"
            count={summary.failed}
            onClick={() => setLane("failed")}
          />
          <AuthorPanelHubTab
            active={lane === "discarded"}
            label="已丢弃"
            count={summary.discarded}
            onClick={() => setLane("discarded")}
          />
          <AuthorPanelHubTab
            active={lane === "all"}
            label="全部"
            count={summary.total}
            onClick={() => setLane("all")}
          />
        </AuthorPanelHubTabs>
      }
    >
      <AuthorPanelListShell>
        {policyOpen && policyDraft ? (
          <div className="worktree-inbox-panel__launcher">
            <div className="worktree-inbox-panel__detail-head">
              <Typography.Text strong>
                <SafetyCertificateOutlined /> 分级自治策略与熔断（作用范围：
                {effectiveRepoFilter ? repoBasename(effectiveRepoFilter) : "全局默认"}）
              </Typography.Text>
              <Space size={8} wrap>
                <Button
                  size="small"
                  icon={<SyncOutlined />}
                  loading={reconciling}
                  onClick={() => void handleManualReconcile()}
                >
                  对账恢复中断任务
                </Button>
                <Button
                  size="small"
                  type="primary"
                  loading={savingPolicy}
                  onClick={() => void handleSavePolicy()}
                >
                  保存策略
                </Button>
              </Space>
            </div>
            <Space size={[12, 8]} wrap style={{ alignItems: "center" }}>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  自治模式
                </Typography.Text>
                <Select
                  size="small"
                  style={{ width: 195 }}
                  value={policyDraft.autoActionMode}
                  options={AUTO_ACTION_MODE_OPTIONS}
                  onChange={(v) =>
                    setPolicyDraft((prev) => (prev ? { ...prev, autoActionMode: v } : prev))
                  }
                />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  并发上限
                </Typography.Text>
                <InputNumber
                  size="small"
                  min={1}
                  max={16}
                  style={{ width: 64 }}
                  value={policyDraft.maxConcurrentWorktrees}
                  onChange={(v) =>
                    setPolicyDraft((prev) =>
                      prev && typeof v === "number" ? { ...prev, maxConcurrentWorktrees: v } : prev,
                    )
                  }
                />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  24h 日预算
                </Typography.Text>
                <InputNumber
                  size="small"
                  min={1}
                  max={500}
                  style={{ width: 72 }}
                  value={policyDraft.dailyTaskBudget}
                  onChange={(v) =>
                    setPolicyDraft((prev) =>
                      prev && typeof v === "number" ? { ...prev, dailyTaskBudget: v } : prev,
                    )
                  }
                />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  超时(分)
                </Typography.Text>
                <InputNumber
                  size="small"
                  min={1}
                  max={60}
                  style={{ width: 64 }}
                  value={Math.max(1, Math.round(policyDraft.maxTaskDurationMs / 60_000))}
                  onChange={(v) =>
                    setPolicyDraft((prev) =>
                      prev && typeof v === "number"
                        ? { ...prev, maxTaskDurationMs: v * 60_000 }
                        : prev,
                    )
                  }
                />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  低风险≤文件数
                </Typography.Text>
                <InputNumber
                  size="small"
                  min={1}
                  max={100}
                  style={{ width: 64 }}
                  value={policyDraft.lowRiskMaxFiles}
                  onChange={(v) =>
                    setPolicyDraft((prev) =>
                      prev && typeof v === "number" ? { ...prev, lowRiskMaxFiles: v } : prev,
                    )
                  }
                />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  低风险≤改动行
                </Typography.Text>
                <InputNumber
                  size="small"
                  min={10}
                  max={5000}
                  style={{ width: 76 }}
                  value={policyDraft.lowRiskMaxChangedLines}
                  onChange={(v) =>
                    setPolicyDraft((prev) =>
                      prev && typeof v === "number" ? { ...prev, lowRiskMaxChangedLines: v } : prev,
                    )
                  }
                />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  强制 M1 通过
                </Typography.Text>
                <Switch
                  size="small"
                  checked={policyDraft.requireGatePass}
                  onChange={(v) =>
                    setPolicyDraft((prev) => (prev ? { ...prev, requireGatePass: v } : prev))
                  }
                />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  启动自动恢复
                </Typography.Text>
                <Switch
                  size="small"
                  checked={policyDraft.autoRecoverOnLaunch}
                  onChange={(v) =>
                    setPolicyDraft((prev) => (prev ? { ...prev, autoRecoverOnLaunch: v } : prev))
                  }
                />
              </Space>
            </Space>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Typography.Text type="secondary" style={{ fontSize: 12, whiteSpace: "nowrap" }}>
                受保护敏感路径（命中强制人工审批）
              </Typography.Text>
              <Input
                size="small"
                value={policyDraft.protectedPathPatterns}
                placeholder="例如：migrations/,auth,security,.env,package.json,Cargo.toml"
                onChange={(e) =>
                  setPolicyDraft((prev) =>
                    prev ? { ...prev, protectedPathPatterns: e.target.value } : prev,
                  )
                }
              />
            </div>
          </div>
        ) : null}
        {triggerOpen && triggerDraft && triggerRepoPath ? (
          <div className="worktree-inbox-panel__launcher">
            <div className="worktree-inbox-panel__detail-head">
              <Typography.Text strong>
                <GithubOutlined /> GitHub Issues 自动接入触发器（{repoBasename(triggerRepoPath)}）
              </Typography.Text>
              <Space size={8} wrap>
                <Button
                  size="small"
                  icon={<ReloadOutlined />}
                  loading={pollingIssues}
                  onClick={() => void handlePollGithubIssues(false)}
                >
                  立即拉取并派发
                </Button>
                <Button
                  size="small"
                  type="primary"
                  loading={savingTrigger}
                  onClick={() => void handleSaveTriggerRule()}
                >
                  保存规则
                </Button>
              </Space>
            </div>
            <Space size={[12, 8]} wrap style={{ alignItems: "center" }}>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  自动轮询
                </Typography.Text>
                <Switch
                  size="small"
                  checked={triggerDraft.enabled}
                  onChange={(v) =>
                    setTriggerDraft((prev) => (prev ? { ...prev, enabled: v } : prev))
                  }
                />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  标签过滤
                </Typography.Text>
                <Input
                  size="small"
                  style={{ width: 150 }}
                  placeholder="例如：ai-auto"
                  value={triggerDraft.labelFilter}
                  onChange={(e) =>
                    setTriggerDraft((prev) =>
                      prev ? { ...prev, labelFilter: e.target.value } : prev,
                    )
                  }
                />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  默认引擎
                </Typography.Text>
                <Select
                  size="small"
                  style={{ width: 130 }}
                  value={triggerDraft.defaultEngine as SessionExecutionEngine}
                  options={ENGINE_OPTIONS}
                  onChange={(v) =>
                    setTriggerDraft((prev) => (prev ? { ...prev, defaultEngine: v } : prev))
                  }
                />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  轮询间隔(秒)
                </Typography.Text>
                <InputNumber
                  size="small"
                  min={30}
                  max={3600}
                  style={{ width: 76 }}
                  value={triggerDraft.pollIntervalSec}
                  onChange={(v) =>
                    setTriggerDraft((prev) =>
                      prev && typeof v === "number" ? { ...prev, pollIntervalSec: v } : prev,
                    )
                  }
                />
              </Space>
              <Space size={4}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  创建 PR 回写 Issue
                </Typography.Text>
                <Switch
                  size="small"
                  checked={triggerDraft.commentBackOnPr}
                  onChange={(v) =>
                    setTriggerDraft((prev) => (prev ? { ...prev, commentBackOnPr: v } : prev))
                  }
                />
              </Space>
            </Space>
            {triggerRule?.lastError ? (
              <Alert type="warning" showIcon message={`最近轮询异常：${triggerRule.lastError}`} />
            ) : null}
            {triggerEvents.length > 0 ? (
              <Space size={[4, 4]} wrap>
                <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                  最近已去重接入：
                </Typography.Text>
                {triggerEvents.slice(0, 6).map((ev) => (
                  <Tag key={ev.id} color="blue">
                    {ev.externalUrl ? (
                      <a href={ev.externalUrl} target="_blank" rel="noreferrer">
                        {ev.title}
                      </a>
                    ) : (
                      ev.title
                    )}
                  </Tag>
                ))}
              </Space>
            ) : null}
          </div>
        ) : null}
        {launcherOpen ? (
          <div className="worktree-inbox-panel__launcher">
            <div className="worktree-inbox-panel__detail-head">
              <Typography.Text strong>
                <BranchesOutlined /> 多路隔离 Worktree 并行派发（支持 M1 失败自动自愈与 M4 换引擎回退）
              </Typography.Text>
              <Space size={8} wrap>
                <Select
                  size="small"
                  style={{ width: 155 }}
                  value={maxHealAttempts}
                  options={HEAL_ATTEMPT_OPTIONS}
                  onChange={(v) => setMaxHealAttempts(v)}
                />
                <Tooltip title="当主引擎异常或连续两轮未通过 M1 硬验证时，按 M4 仓库画像自动切换备选引擎接力">
                  <Space size={4}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      M4 换引擎回退
                    </Typography.Text>
                    <Switch
                      size="small"
                      checked={enableEngineFallback}
                      onChange={setEnableEngineFallback}
                    />
                  </Space>
                </Tooltip>
                <Button
                  size="small"
                  icon={<PlusOutlined />}
                  onClick={() =>
                    setDrafts((prev) => [...prev, createDraftRow(activeRepoPath)])
                  }
                >
                  再加一路任务
                </Button>
                <Button
                  size="small"
                  type="primary"
                  icon={<SendOutlined />}
                  loading={launching}
                  onClick={() => void handleLaunchBatch()}
                >
                  一键并行派发（{drafts.filter((d) => d.prompt.trim()).length} 路）
                </Button>
              </Space>
            </div>

            {drafts.map((draft, idx) => (
              <div key={draft.key} className="worktree-inbox-panel__draft-row">
                <div className="worktree-inbox-panel__draft-head">
                  <Tag color="blue">任务 #{idx + 1}</Tag>
                  <Select
                    size="small"
                    style={{ width: 190 }}
                    placeholder="选择目标仓库"
                    value={draft.repositoryPath || undefined}
                    options={taskRepoOptions}
                    onChange={(v) =>
                      setDrafts((prev) =>
                        prev.map((d) => (d.key === draft.key ? { ...d, repositoryPath: v } : d)),
                      )
                    }
                  />
                  <Select
                    size="small"
                    style={{ width: 140 }}
                    value={draft.engine}
                    options={ENGINE_OPTIONS}
                    onChange={(v) =>
                      setDrafts((prev) =>
                        prev.map((d) => (d.key === draft.key ? { ...d, engine: v } : d)),
                      )
                    }
                  />
                  {idx > 0 ? (
                    <Select
                      size="small"
                      style={{ width: 175 }}
                      value={draft.dependsOnIndex === null ? "__NONE__" : String(draft.dependsOnIndex)}
                      options={[
                        { value: "__NONE__", label: "无前置依赖（并行）" },
                        ...drafts.slice(0, idx).map((prevDraft, prevIdx) => ({
                          value: String(prevIdx),
                          label: `依赖 任务 #${prevIdx + 1}${prevDraft.title.trim() ? ` (${prevDraft.title.trim().slice(0, 10)})` : ""}`,
                        })),
                      ]}
                      onChange={(v) =>
                        setDrafts((prev) =>
                          prev.map((d) =>
                            d.key === draft.key
                              ? { ...d, dependsOnIndex: v === "__NONE__" ? null : Number(v) }
                              : d,
                          ),
                        )
                      }
                    />
                  ) : null}
                  <Input
                    size="small"
                    style={{ flex: 1, minWidth: 180 }}
                    placeholder="简短标题（可选，默认取提示词前 48 字）"
                    value={draft.title}
                    onChange={(e) =>
                      setDrafts((prev) =>
                        prev.map((d) => (d.key === draft.key ? { ...d, title: e.target.value } : d)),
                      )
                    }
                  />
                  {drafts.length > 1 ? (
                    <Button
                      size="small"
                      type="text"
                      danger
                      icon={<DeleteOutlined />}
                      onClick={() =>
                        setDrafts((prev) => prev.filter((d) => d.key !== draft.key))
                      }
                    />
                  ) : null}
                </div>
                <Input.TextArea
                  rows={2}
                  placeholder="输入该独立 Worktree 分支要完成的具体需求或修复说明..."
                  value={draft.prompt}
                  onChange={(e) =>
                    setDrafts((prev) =>
                      prev.map((d) => (d.key === draft.key ? { ...d, prompt: e.target.value } : d)),
                    )
                  }
                />
              </div>
            ))}
          </div>
        ) : null}

        {loading && tasks.length === 0 ? (
          <div style={{ padding: 32, textAlign: "center" }}>
            <Spin size="small" />
          </div>
        ) : tasks.length === 0 ? (
          <AuthorPanelEmptyShell>
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                lane === "ready_for_review"
                  ? "当前没有待验收的 Worktree 产出。点击右上角「并行派发任务」即可发起后台多路执行。"
                  : "该分类下暂无 Worktree 任务"
              }
            />
          </AuthorPanelEmptyShell>
        ) : (
          <div className="worktree-inbox-panel__split">
            {/* 左侧：异步验收队列 */}
            <div className="worktree-inbox-panel__list">
              {tasks.map((task) => {
                const st = STATUS_META[task.status] ?? STATUS_META.failed;
                const mqMeta = MERGE_QUEUE_META[task.mergeQueueStatus] ?? null;
                const active = task.id === selectedTask?.id;
                const switchedEngine =
                  task.activeEngine && task.activeEngine !== task.engine
                    ? `${task.engine} → ${task.activeEngine}`
                    : task.engine;
                return (
                  <button
                    key={task.id}
                    type="button"
                    className={`worktree-inbox-panel__item${active ? " worktree-inbox-panel__item--active" : ""}`}
                    onClick={() => setSelectedTaskId(task.id)}
                  >
                    <div className="worktree-inbox-panel__item-head">
                      <Space size={4} wrap>
                        <Tag color={st.color}>{st.label}</Tag>
                        <Tag
                          icon={
                            task.activeEngine && task.activeEngine !== task.engine ? (
                              <SwapOutlined />
                            ) : undefined
                          }
                        >
                          {switchedEngine}
                        </Tag>
                        {task.healAttempts > 0 ? (
                          <Tag color="purple" icon={<ThunderboltOutlined />}>
                            自愈 ×{task.healAttempts}
                          </Tag>
                        ) : null}
                        {mqMeta && task.mergeQueueStatus !== "merged" ? (
                          <Tag color={mqMeta.color}>{mqMeta.label}</Tag>
                        ) : null}
                        {task.prNumber !== null ? (
                          <Tag
                            color={CI_STATUS_META[task.prCiStatus]?.color ?? "blue"}
                            icon={<PullRequestOutlined />}
                          >
                            PR #{task.prNumber}
                          </Tag>
                        ) : null}
                        {UI_VERIFY_META[task.uiVerifyStatus] ? (
                          <Tag color={UI_VERIFY_META[task.uiVerifyStatus]?.color}>
                            {UI_VERIFY_META[task.uiVerifyStatus]?.label}
                          </Tag>
                        ) : null}
                        {task.sourceKind === "github_issue" ? (
                          <Tag color="geekblue" icon={<GithubOutlined />}>
                            Issue #{parseGithubIssueSourceRef(task.sourceRef)?.issueNumber ?? ""}
                          </Tag>
                        ) : null}
                        {task.dependsOnTaskId ? (
                          <Tag color="purple" icon={<PartitionOutlined />}>
                            {task.status === "queued" ? "DAG 等待前置" : "DAG 接力"}
                          </Tag>
                        ) : null}
                        {task.revisionCount > 1 ? <Tag color="orange">R{task.revisionCount}</Tag> : null}
                      </Space>
                      {task.gatePassed === true ? (
                        <Tag color="green" icon={<CheckCircleOutlined />}>
                          门闸通过
                        </Tag>
                      ) : task.gatePassed === false ? (
                        <Tag color="red" icon={<CloseCircleOutlined />}>
                          门闸失败
                        </Tag>
                      ) : null}
                    </div>
                    <div className="worktree-inbox-panel__item-title">{task.title}</div>
                    <div className="worktree-inbox-panel__item-meta">
                      <span>{repoBasename(task.repositoryPath)}</span>
                      <span>
                        {task.diffFilesCount} 文件 (+{task.diffInsertions}/-{task.diffDeletions})
                      </span>
                      <span>{formatDuration(task.durationMs)}</span>
                      <span>{formatTime(task.updatedAt)}</span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* 右侧：验收工作台（Diff + 门闸证据 + 自愈/合入队列轨迹 + 决策操作） */}
            {selectedTask ? (
              <div className="worktree-inbox-panel__detail">
                <div className="worktree-inbox-panel__detail-head">
                  <div>
                    <Typography.Title level={5} style={{ margin: 0 }}>
                      {selectedTask.title}
                    </Typography.Title>
                    <div className="worktree-inbox-panel__item-meta" style={{ marginTop: 4 }}>
                      <span>仓库：{repoBasename(selectedTask.repositoryPath)}</span>
                      <span>分支：{selectedTask.branchName}</span>
                      <span>
                        引擎：
                        {selectedTask.activeEngine && selectedTask.activeEngine !== selectedTask.engine
                          ? `${selectedTask.engine} → ${selectedTask.activeEngine}`
                          : selectedTask.engine}
                      </span>
                      <span>
                        自愈：{selectedTask.healAttempts}/{selectedTask.maxHealAttempts}
                      </span>
                      {selectedTask.rebaseAttempts > 0 ? (
                        <span>解冲突：{selectedTask.rebaseAttempts} 轮</span>
                      ) : null}
                      <span>耗时：{formatDuration(selectedTask.durationMs)}</span>
                    </div>
                  </div>

                  <div className="worktree-inbox-panel__actions">
                    {selectedTask.status === "ready_for_review" ||
                    selectedTask.status === "changes_requested" ? (
                      <>
                        <Popconfirm
                          title="加入串行 Merge Queue 合入主仓库？"
                          description="自动 Rebase 到主分支最新 HEAD；若遇冲突将由 AI 解冲突并复跑 M1 硬验证，通过后无冲突合入并清理 Worktree。"
                          onConfirm={() => void handleEnqueueMerge(selectedTask, "merge")}
                        >
                          <Button
                            size="small"
                            type="primary"
                            icon={<MergeCellsOutlined />}
                            loading={busyAction === `${selectedTask.id}_mq_merge`}
                          >
                            队列合入（自动 Rebase）
                          </Button>
                        </Popconfirm>
                        <Popconfirm
                          title="通过 Merge Queue 以 Cherry-pick 方式合入？"
                          description="先自动 Rebase 并复验，再 Cherry-pick 到主分支并清理临时 Worktree。"
                          onConfirm={() => void handleEnqueueMerge(selectedTask, "cherry_pick")}
                        >
                          <Button
                            size="small"
                            loading={busyAction === `${selectedTask.id}_mq_cherry_pick`}
                          >
                            队列 Cherry-pick
                          </Button>
                        </Popconfirm>
                        <Button
                          size="small"
                          icon={<EyeOutlined />}
                          loading={busyAction === `${selectedTask.id}_ui_verify`}
                          onClick={() => void handleRunUiRegression(selectedTask)}
                        >
                          UI 预览回归
                        </Button>
                        <Button
                          size="small"
                          icon={<DesktopOutlined />}
                          danger={Boolean(selectedActivePreview)}
                          loading={busyAction === `${selectedTask.id}_preview_toggle`}
                          onClick={() => void handleTogglePreviewServer(selectedTask)}
                        >
                          {selectedActivePreview ? "停止预览" : "启动实时预览"}
                        </Button>
                        {selectedTask.prNumber === null ? (
                          <Popconfirm
                            title="推送当前 Worktree 分支并创建 GitHub PR？"
                            description="会自动填入任务目标、Diff 统计与 M1 门闸证据，并开启 CI / Review 自动修复监听。"
                            onConfirm={() => void handleCreatePr(selectedTask, false)}
                          >
                            <Button
                              size="small"
                              icon={<CloudUploadOutlined />}
                              loading={busyAction === `${selectedTask.id}_pr_open`}
                            >
                              推送并创建 PR
                            </Button>
                          </Popconfirm>
                        ) : null}
                        <Tooltip title="跳过自动 Rebase 与复验，直接执行本地 git merge">
                          <Popconfirm
                            title="确认跳过 Rebase 直接 Merge 到主仓库？"
                            onConfirm={() => void handleAcceptDirect(selectedTask, "merge")}
                          >
                            <Button
                              size="small"
                              type="text"
                              loading={busyAction === `${selectedTask.id}_merge`}
                            >
                              直连 Merge
                            </Button>
                          </Popconfirm>
                        </Tooltip>
                      </>
                    ) : null}

                    {selectedTask.status === "failed" ||
                    selectedTask.status === "changes_requested" ? (
                      <Button
                        size="small"
                        icon={<SyncOutlined />}
                        loading={busyAction === `${selectedTask.id}_retry`}
                        onClick={() => void handleRetry(selectedTask)}
                      >
                        重新执行
                      </Button>
                    ) : null}

                    {selectedTask.status !== "merged" &&
                    selectedTask.status !== "discarded" &&
                    selectedTask.status !== "merge_queued" ? (
                      <Popconfirm
                        title="确认丢弃该任务并删除临时 Worktree？"
                        description="此操作不可恢复，不会影响主仓库。"
                        onConfirm={() => void handleDiscard(selectedTask)}
                      >
                        <Button
                          size="small"
                          danger
                          icon={<DeleteOutlined />}
                          loading={busyAction === `${selectedTask.id}_discard`}
                        >
                          丢弃并清理
                        </Button>
                      </Popconfirm>
                    ) : null}

                    <Button
                      size="small"
                      icon={<GatewayOutlined />}
                      loading={busyAction === `${selectedTask.id}_notify`}
                      onClick={() => void handleNotifyChannels(selectedTask)}
                    >
                      推送验收通知
                    </Button>
                  </div>
                </div>

                {selectedActivePreview || selectedTask.uiVerifyStatus !== "none" ? (
                  <div className="worktree-inbox-panel__pr-card">
                    <div className="worktree-inbox-panel__detail-head">
                      <Space size={6} wrap>
                        <Tag color="cyan" icon={<DesktopOutlined />}>
                          隔离 Worktree 预览与 UI 回归
                        </Tag>
                        {UI_VERIFY_META[selectedTask.uiVerifyStatus] ? (
                          <Tag color={UI_VERIFY_META[selectedTask.uiVerifyStatus]?.color}>
                            {UI_VERIFY_META[selectedTask.uiVerifyStatus]?.label}
                          </Tag>
                        ) : null}
                        {selectedActivePreview ? (
                          <a
                            href={selectedActivePreview.url}
                            target="_blank"
                            rel="noreferrer"
                            style={{ fontSize: 12 }}
                          >
                            <LinkOutlined /> 实时预览 {selectedActivePreview.url}
                          </a>
                        ) : selectedTask.previewUrl ? (
                          <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                            最近预览地址：{selectedTask.previewUrl}
                          </Typography.Text>
                        ) : null}
                      </Space>
                    </div>
                    {selectedTask.uiVerifySummary ? (
                      <Typography.Text style={{ fontSize: 12 }}>
                        {selectedTask.uiVerifySummary}
                      </Typography.Text>
                    ) : null}
                    {selectedUiEvidence?.checks?.length ? (
                      <Space size={[4, 4]} wrap>
                        {selectedUiEvidence.checks.map((c, idx) => (
                          <Tag key={`${c.name}_${idx}`} color={c.passed ? "green" : "red"}>
                            {c.name}：{c.detail}
                          </Tag>
                        ))}
                      </Space>
                    ) : null}
                  </div>
                ) : null}

                {selectedTask.prNumber !== null ? (
                  <div className="worktree-inbox-panel__pr-card">
                    <div className="worktree-inbox-panel__detail-head">
                      <Space size={6} wrap>
                        <Tag color="blue" icon={<PullRequestOutlined />}>
                          PR #{selectedTask.prNumber}（{selectedTask.prState}）
                        </Tag>
                        <Tag color={CI_STATUS_META[selectedTask.prCiStatus]?.color ?? "default"}>
                          {CI_STATUS_META[selectedTask.prCiStatus]?.label ?? selectedTask.prCiStatus}
                        </Tag>
                        <Tag color={REVIEW_STATUS_META[selectedTask.prReviewStatus]?.color ?? "default"}>
                          {REVIEW_STATUS_META[selectedTask.prReviewStatus]?.label ??
                            selectedTask.prReviewStatus}
                        </Tag>
                        {selectedTask.prAutoFixAttempts > 0 ? (
                          <Tag color="volcano">自动修 PR ×{selectedTask.prAutoFixAttempts}</Tag>
                        ) : null}
                        {selectedTask.prUrl ? (
                          <a
                            href={selectedTask.prUrl}
                            target="_blank"
                            rel="noreferrer"
                            style={{ fontSize: 12 }}
                          >
                            <LinkOutlined /> 打开远端 PR
                          </a>
                        ) : null}
                      </Space>
                      <Space size={8} wrap>
                        {selectedTask.prState === "open" || selectedTask.prState === "draft" ? (
                          <Tooltip title="每 45 秒轮询 CI 与 Review 评论，发现新失败或修改意见时自动拉回 Worktree 修复并 Push">
                            <Space size={4}>
                              <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                                CI/Review 自动修复
                              </Typography.Text>
                              <Switch
                                size="small"
                                checked={selectedTask.prAutoFixEnabled}
                                onChange={(v) => void handleTogglePrAutoFix(selectedTask, v)}
                              />
                            </Space>
                          </Tooltip>
                        ) : null}
                        <Button
                          size="small"
                          icon={<ReloadOutlined />}
                          loading={busyAction === `${selectedTask.id}_pr_sync_check`}
                          onClick={() => void handleSyncPr(selectedTask, false)}
                        >
                          同步 PR
                        </Button>
                        {selectedTask.prState === "open" || selectedTask.prState === "draft" ? (
                          <Button
                            size="small"
                            type="primary"
                            ghost
                            icon={<ThunderboltOutlined />}
                            loading={busyAction === `${selectedTask.id}_pr_sync_fix`}
                            onClick={() => void handleSyncPr(selectedTask, true)}
                          >
                            拉回修复并 Push
                          </Button>
                        ) : null}
                      </Space>
                    </div>
                    {selectedPrChecks.length > 0 ? (
                      <Space size={[4, 4]} wrap>
                        {selectedPrChecks.map((chk, idx) => {
                          const concl = (chk.conclusion ?? chk.state).toUpperCase();
                          const color = concl === "SUCCESS"
                            ? "green"
                            : ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED"].includes(concl)
                              ? "red"
                              : "processing";
                          return (
                            <Tag key={`${chk.name}_${idx}`} color={color}>
                              {chk.name}: {chk.conclusion || chk.state}
                            </Tag>
                          );
                        })}
                      </Space>
                    ) : null}
                  </div>
                ) : null}

                {selectedTask.mergeQueueStatus === "conflict_failed" &&
                selectedTask.mergeQueueError ? (
                  <Alert
                    type="warning"
                    showIcon
                    message={`Merge Queue 合入受阻：${selectedTask.mergeQueueError}`}
                    description={
                      selectedConflictFiles.length > 0 ? (
                        <Space size={[4, 4]} wrap>
                          <span>涉及冲突文件：</span>
                          {selectedConflictFiles.map((f) => (
                            <Tag key={f} color="red">
                              {f}
                            </Tag>
                          ))}
                        </Space>
                      ) : undefined
                    }
                  />
                ) : null}

                {selectedTask.errorMessage ? (
                  <Alert type="error" showIcon message={`执行异常：${selectedTask.errorMessage}`} />
                ) : null}

                {selectedAutoHistory.length > 0 ? (
                  <div>
                    <div className="worktree-inbox-panel__section-title">
                      <ThunderboltOutlined /> 自愈、换引擎与 Merge Queue 闭环轨迹（
                      {selectedAutoHistory.length} 步）
                    </div>
                    <div className="worktree-inbox-panel__timeline">
                      {selectedAutoHistory.map((ev, idx) => {
                        const meta = EVENT_PHASE_LABEL[ev.phase] ?? {
                          label: ev.phase,
                          color: "default",
                        };
                        return (
                          <div key={`${ev.timestamp}_${idx}`} className="worktree-inbox-panel__timeline-row">
                            <Space size={6} wrap>
                              <Tag color={meta.color}>{meta.label}</Tag>
                              <Tag>
                                {ev.previousEngine
                                  ? `${ev.previousEngine} → ${ev.engine}`
                                  : ev.engine}
                              </Tag>
                              {ev.passed === true ? (
                                <Tag color="green">通过</Tag>
                              ) : ev.passed === false ? (
                                <Tag color="red">未通过</Tag>
                              ) : null}
                              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                {formatTime(ev.timestamp)}
                              </Typography.Text>
                            </Space>
                            <div className="worktree-inbox-panel__timeline-reason">
                              {ev.reason}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                <div>
                  <div className="worktree-inbox-panel__section-title">原始任务指令</div>
                  <Typography.Paragraph style={{ marginBottom: 0, fontSize: 12.5 }}>
                    {selectedTask.prompt}
                  </Typography.Paragraph>
                </div>

                {selectedTask.reviewNotes ? (
                  <div>
                    <div className="worktree-inbox-panel__section-title">历史评审批注</div>
                    <pre className="worktree-inbox-panel__pre">{selectedTask.reviewNotes}</pre>
                  </div>
                ) : null}

                {selectedTask.summary ? (
                  <div>
                    <div className="worktree-inbox-panel__section-title">Agent 执行摘要</div>
                    <pre className="worktree-inbox-panel__pre">{selectedTask.summary}</pre>
                  </div>
                ) : null}

                {selectedTask.status !== "merged" && selectedTask.status !== "discarded" ? (
                  <div>
                    <div
                      className="worktree-inbox-panel__detail-head"
                      style={{ marginBottom: 6 }}
                    >
                      <span className="worktree-inbox-panel__section-title" style={{ margin: 0 }}>
                        <DiffOutlined /> 实时 Worktree Diff 预览
                        {diffPreview
                          ? `（${diffPreview.diffFilesCount} 文件，+${diffPreview.diffInsertions} / -${diffPreview.diffDeletions}）`
                          : ""}
                      </span>
                      <Button
                        size="small"
                        type="link"
                        loading={diffLoading}
                        onClick={() => void loadDiff(selectedTask)}
                      >
                        刷新 Diff
                      </Button>
                    </div>
                    {diffPreview && diffPreview.changedFiles.length > 0 ? (
                      <Space size={[4, 4]} wrap style={{ marginBottom: 6 }}>
                        {diffPreview.changedFiles.map((f) => (
                          <Tag key={f}>{f}</Tag>
                        ))}
                      </Space>
                    ) : null}
                    {diffLoading ? (
                      <Spin size="small" />
                    ) : (
                      renderedDiffLines
                    )}
                  </div>
                ) : null}

                {selectedTask.status === "ready_for_review" ||
                selectedTask.status === "failed" ? (
                  <div className="worktree-inbox-panel__feedback-box">
                    <div className="worktree-inbox-panel__section-title">
                      带批注打回修改（保留当前 Worktree 改动并直接续跑）
                    </div>
                    <Input.TextArea
                      rows={2}
                      placeholder="例如：边界条件缺少空数组处理，请补充单测并重新跑通门闸..."
                      value={feedbackText}
                      onChange={(e) => setFeedbackText(e.target.value)}
                    />
                    <div>
                      <Button
                        size="small"
                        icon={<SendOutlined />}
                        disabled={!feedbackText.trim()}
                        loading={busyAction === `${selectedTask.id}_changes`}
                        onClick={() => void handleRequestChanges(selectedTask)}
                      >
                        发送批注并续跑修改
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </AuthorPanelListShell>
    </AuthorPanelPageShell>
  );
}
