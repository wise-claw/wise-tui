import {
  BranchesOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  DeleteOutlined,
  DiffOutlined,
  InboxOutlined,
  MergeCellsOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SendOutlined,
  SyncOutlined,
} from "@ant-design/icons";
import {
  Alert,
  Button,
  Empty,
  Input,
  Popconfirm,
  Select,
  Space,
  Spin,
  Tag,
  Typography,
  message,
} from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { Repository } from "../../types";
import {
  acceptWorktreeInboxTask,
  discardWorktreeInboxTask,
  executeWorktreeInboxTask,
  getWorktreeInboxSummary,
  inspectWorktreeInboxDiff,
  launchParallelWorktreeTasks,
  listWorktreeInboxTasks,
  requestChangesAndRerunWorktreeTask,
  subscribeWorktreeInboxChanged,
  type WorktreeInboxDiffPreview,
  type WorktreeInboxSummary,
  type WorktreeInboxTask,
  type WorktreeInboxTaskStatus,
} from "../../services/worktreeInbox";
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
}

const ENGINE_OPTIONS: { label: string; value: SessionExecutionEngine }[] = [
  { label: "Claude Code", value: "claude" },
  { label: "Codex RPC", value: "codex-rpc" },
  { label: "DeepSeek", value: "deepseek" },
  { label: "Cursor", value: "cursor" },
  { label: "OpenCode", value: "opencode" },
];

const STATUS_META: Record<WorktreeInboxTaskStatus, { label: string; color: string }> = {
  queued: { label: "排队中", color: "default" },
  running: { label: "执行中", color: "processing" },
  verifying: { label: "硬验证中", color: "cyan" },
  ready_for_review: { label: "待验收", color: "gold" },
  changes_requested: { label: "待修改", color: "orange" },
  merged: { label: "已合入", color: "green" },
  failed: { label: "失败", color: "red" },
  discarded: { label: "已丢弃", color: "default" },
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

  const [launcherOpen, setLauncherOpen] = useState(false);
  const [drafts, setDrafts] = useState<ParallelTaskDraft[]>(() => [
    createDraftRow(activeRepoPath),
    createDraftRow(activeRepoPath),
  ]);
  const [launching, setLaunching] = useState(false);
  const [feedbackText, setFeedbackText] = useState("");

  useEffect(() => {
    if (!activeRepoPath) return;
    setDrafts((prev) =>
      prev.map((d) => (d.repositoryPath ? d : { ...d, repositoryPath: activeRepoPath })),
    );
  }, [activeRepoPath]);

  const effectiveRepoFilter = repoScope === "__ALL__" ? null : repoScope;

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [sum, list] = await Promise.all([
        getWorktreeInboxSummary(effectiveRepoFilter),
        listWorktreeInboxTasks({
          repositoryPath: effectiveRepoFilter,
          statusFilter: lane === "all" || lane === "running" ? null : lane,
          limit: 120,
        }),
      ]);
      const filtered =
        lane === "running"
          ? list.filter((t) => ["queued", "running", "verifying"].includes(t.status))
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
  }, [effectiveRepoFilter, lane]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void subscribeWorktreeInboxChanged(() => {
      void refresh();
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [refresh]);

  const selectedTask = useMemo(
    () => tasks.find((t) => t.id === selectedTaskId) ?? null,
    [tasks, selectedTaskId],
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
    const valid = drafts
      .map((d) => ({
        repositoryPath: d.repositoryPath.trim(),
        engine: d.engine,
        title: d.title.trim(),
        prompt: d.prompt.trim(),
      }))
      .filter((d) => d.repositoryPath && d.prompt);

    if (valid.length === 0) {
      message.warning("请至少填写一条包含目标仓库和任务描述的并行任务");
      return;
    }
    setLaunching(true);
    try {
      await launchParallelWorktreeTasks(valid);
      message.success(`已并行派发 ${valid.length} 路隔离 Worktree 任务，完成后将自动落入「待验收」收件箱`);
      setLauncherOpen(false);
      setDrafts([createDraftRow(activeRepoPath), createDraftRow(activeRepoPath)]);
      setLane("running");
      await refresh();
    } catch (err) {
      message.error(`并行派发失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLaunching(false);
    }
  }, [drafts, activeRepoPath, refresh]);

  const handleAccept = useCallback(
    async (task: WorktreeInboxTask, strategy: "merge" | "cherry_pick") => {
      setBusyAction(`${task.id}_${strategy}`);
      try {
        const res = await acceptWorktreeInboxTask({ taskId: task.id, strategy });
        message.success(
          `已通过 ${res.strategy === "cherry_pick" ? "Cherry-pick" : "Merge"} 合入「${task.title}」并清理临时 Worktree`,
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
        void executeWorktreeInboxTask(task);
        message.info("已在原 Worktree 重新启动执行");
        await refresh();
      } finally {
        setBusyAction(null);
      }
    },
    [refresh],
  );

  const handleDiscard = useCallback(
    async (task: WorktreeInboxTask) => {
      setBusyAction(`${task.id}_discard`);
      try {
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
      subtitle="并发派发多路隔离 Git Worktree 任务，自动过 M1 硬验证门闸后在此异步审阅、打回续跑或一键合入主分支"
      toolbarLayout="stacked"
      actions={
        <Space size={8} wrap>
          <Select
            size="small"
            style={{ width: 200 }}
            value={repoScope}
            options={repoSelectOptions}
            onChange={(v) => setRepoScope(v)}
          />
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
            label="运行中"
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
        {launcherOpen ? (
          <div className="worktree-inbox-panel__launcher">
            <div className="worktree-inbox-panel__detail-head">
              <Typography.Text strong>
                <BranchesOutlined /> 多路隔离 Worktree 并行派发（每条任务独立分支，互不干扰主工作区）
              </Typography.Text>
              <Space size={8}>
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
                const active = task.id === selectedTask?.id;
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
                        <Tag>{task.engine}</Tag>
                        {task.revisionCount > 1 ? <Tag color="purple">R{task.revisionCount}</Tag> : null}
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

            {/* 右侧：验收工作台（Diff + 门闸证据 + 决策操作） */}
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
                      <span>引擎：{selectedTask.engine}</span>
                      <span>耗时：{formatDuration(selectedTask.durationMs)}</span>
                    </div>
                  </div>

                  <div className="worktree-inbox-panel__actions">
                    {selectedTask.status === "ready_for_review" ||
                    selectedTask.status === "changes_requested" ? (
                      <>
                        <Popconfirm
                          title="确认将此 Worktree 分支 Merge 到主仓库？"
                          description="合入后会自动清理临时 Worktree 与临时分支。"
                          onConfirm={() => void handleAccept(selectedTask, "merge")}
                        >
                          <Button
                            size="small"
                            type="primary"
                            icon={<MergeCellsOutlined />}
                            loading={busyAction === `${selectedTask.id}_merge`}
                          >
                            Merge 合入
                          </Button>
                        </Popconfirm>
                        <Popconfirm
                          title="确认 Cherry-pick 此提交到主仓库？"
                          description="应用后会自动清理临时 Worktree 与临时分支。"
                          onConfirm={() => void handleAccept(selectedTask, "cherry_pick")}
                        >
                          <Button
                            size="small"
                            loading={busyAction === `${selectedTask.id}_cherry_pick`}
                          >
                            Cherry-pick
                          </Button>
                        </Popconfirm>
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

                    {selectedTask.status !== "merged" && selectedTask.status !== "discarded" ? (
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
                  </div>
                </div>

                {selectedTask.errorMessage ? (
                  <Alert type="error" showIcon message={`执行异常：${selectedTask.errorMessage}`} />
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
                      renderDiffLines(diffPreview?.diffPatch ?? "")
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
