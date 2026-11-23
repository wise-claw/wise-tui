import {
  BugOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  ExperimentOutlined,
  GatewayOutlined,
  MergeCellsOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  StopOutlined,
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
  Steps,
  Switch,
  Tag,
  Typography,
  message,
} from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { Repository } from "../../types";
import {
  acceptIncidentWorktreeAndResolve,
  dismissIncidentRun,
  getIncidentSummary,
  ingestIncidentSignal,
  listIncidentRuns,
  loadLinkedWorktreeTaskAndDiff,
  promoteIncidentToEvalCase,
  runIncidentSenseToRegressLoop,
  subscribeChromeDevtoolsToIncidents,
  subscribeIncidentPipelineChanged,
  type IncidentPipelineRun,
  type IncidentPipelineSummary,
  type IncidentStage,
} from "../../services/incidentPipeline";
import type { WorktreeInboxDiffPreview, WorktreeInboxTask } from "../../services/worktreeInbox";
import { executeWorkflowChannelNotify } from "../../services/workflowChannelNotify";
import { navigateWiseWorkbench } from "../../services/wiseUiNavigation";
import { updateWiseWorkbenchPulse } from "../../stores/wiseWorkbenchPulseStore";
import {
  AuthorPanelEmptyShell,
  AuthorPanelHubTab,
  AuthorPanelHubTabs,
  AuthorPanelListShell,
  AuthorPanelPageShell,
} from "../AuthorPanel/AuthorPanelPageShell";
import "./IncidentPipelinePanel.css";

export interface IncidentPipelinePanelProps {
  repositories: Repository[];
  activeRepositoryId: number | null;
}

type IncidentLaneKey =
  | "sensed"
  | "active"
  | "ready_for_review"
  | "resolved"
  | "failed"
  | "dismissed"
  | "all";

const ENGINE_OPTIONS: { label: string; value: SessionExecutionEngine }[] = [
  { label: "Claude Code", value: "claude" },
  { label: "Codex RPC", value: "codex-rpc" },
  { label: "DeepSeek", value: "deepseek" },
  { label: "Cursor", value: "cursor" },
  { label: "OpenCode", value: "opencode" },
];

const KIND_OPTIONS = [
  { label: "页面异常 (page-error)", value: "page-error" },
  { label: "控制台错误 (console-error)", value: "console-error" },
  { label: "接口 HTTP 报错 (network-http)", value: "network-http" },
  { label: "网络请求失败 (network-failed)", value: "network-failed" },
  { label: "白屏告警 (blank-screen)", value: "blank-screen" },
  { label: "Web Vitals 退化 (vitals-alert)", value: "vitals-alert" },
  { label: "自定义缺陷 (custom)", value: "custom" },
];

const STAGE_META: Record<IncidentStage, { label: string; color: string }> = {
  sensed: { label: "新感知", color: "volcano" },
  reproducing: { label: "复现中", color: "processing" },
  fixing: { label: "Worktree 修复中", color: "blue" },
  regressing: { label: "回归复检中", color: "cyan" },
  ready_for_review: { label: "待验收合入", color: "gold" },
  resolved: { label: "已解决", color: "green" },
  failed: { label: "闭环失败", color: "red" },
  dismissed: { label: "已忽略", color: "default" },
};

function repoBasename(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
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

function resolveStepperState(stage: IncidentStage): {
  current: number;
  status: "process" | "finish" | "error" | "wait";
} {
  switch (stage) {
    case "sensed":
      return { current: 0, status: "process" };
    case "reproducing":
      return { current: 1, status: "process" };
    case "fixing":
      return { current: 2, status: "process" };
    case "regressing":
      return { current: 3, status: "process" };
    case "ready_for_review":
    case "resolved":
      return { current: 3, status: "finish" };
    case "failed":
      return { current: 2, status: "error" };
    default:
      return { current: 0, status: "wait" };
  }
}

export function IncidentPipelinePanel({
  repositories,
  activeRepositoryId,
}: IncidentPipelinePanelProps) {
  const defaultRepoPath = useMemo(() => {
    const found = repositories.find((r) => r.id === activeRepositoryId);
    return found?.path?.trim() ?? repositories[0]?.path?.trim() ?? "";
  }, [repositories, activeRepositoryId]);

  const [repoScope, setRepoScope] = useState<string>("__ALL__");
  const [lane, setLane] = useState<IncidentLaneKey>("sensed");
  const [liveSenseEnabled, setLiveSenseEnabled] = useState(true);
  const [engine, setEngine] = useState<SessionExecutionEngine>("claude");

  const [runs, setRuns] = useState<IncidentPipelineRun[]>([]);
  const [summary, setSummary] = useState<IncidentPipelineSummary>({
    total: 0,
    sensed: 0,
    active: 0,
    readyForReview: 0,
    resolved: 0,
    failed: 0,
    dismissed: 0,
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [linkedWt, setLinkedWt] = useState<{
    task: WorktreeInboxTask | null;
    diff: WorktreeInboxDiffPreview | null;
  }>({ task: null, diff: null });
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [manualOpen, setManualOpen] = useState(false);
  const [manualRepo, setManualRepo] = useState(defaultRepoPath);
  const [manualKind, setManualKind] = useState("page-error");
  const [manualUrl, setManualUrl] = useState("");
  const [manualMessage, setManualMessage] = useState("");

  useEffect(() => {
    if (!manualRepo && defaultRepoPath) setManualRepo(defaultRepoPath);
  }, [defaultRepoPath, manualRepo]);

  const effectiveRepoFilter = repoScope === "__ALL__" ? null : repoScope;

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [sum, list] = await Promise.all([
        getIncidentSummary(effectiveRepoFilter),
        listIncidentRuns({
          repositoryPath: effectiveRepoFilter,
          stageFilter: lane === "all" || lane === "active" ? null : lane,
          limit: 120,
        }),
      ]);
      const filtered =
        lane === "active"
          ? list.filter((r) => ["reproducing", "fixing", "regressing"].includes(r.stage))
          : list;
      setSummary(sum);
      updateWiseWorkbenchPulse({
        incidentActiveCount: (sum.sensed ?? 0) + (sum.active ?? 0) + (sum.readyForReview ?? 0),
      });
      setRuns(filtered);
      setSelectedId((curr) => {
        if (curr && filtered.some((r) => r.id === curr)) return curr;
        return filtered[0]?.id ?? null;
      });
    } catch (err) {
      message.error(`加载感知闭环列表失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [effectiveRepoFilter, lane]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void subscribeIncidentPipelineChanged(() => {
      void refresh();
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [refresh]);

  useEffect(() => {
    if (!liveSenseEnabled) return;
    let unlisten: (() => void) | null = null;
    void subscribeChromeDevtoolsToIncidents(
      () => effectiveRepoFilter || defaultRepoPath || null,
      () => void refresh(),
    ).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [liveSenseEnabled, effectiveRepoFilter, defaultRepoPath, refresh]);

  const selectedRun = useMemo(
    () => runs.find((r) => r.id === selectedId) ?? null,
    [runs, selectedId],
  );

  useEffect(() => {
    if (!selectedRun?.worktreeTaskId) {
      setLinkedWt({ task: null, diff: null });
      return;
    }
    void loadLinkedWorktreeTaskAndDiff(selectedRun.repositoryPath, selectedRun.worktreeTaskId)
      .then(setLinkedWt)
      .catch(() => setLinkedWt({ task: null, diff: null }));
  }, [selectedRun?.id, selectedRun?.worktreeTaskId, selectedRun?.updatedAt]);

  const handleManualIngest = useCallback(async () => {
    if (!manualRepo.trim() || !manualMessage.trim()) {
      message.warning("请选择目标仓库并填写异常堆栈或现象描述");
      return;
    }
    setBusyId("manual_ingest");
    try {
      const created = await ingestIncidentSignal({
        repositoryPath: manualRepo.trim(),
        source: "manual",
        kind: manualKind,
        message: manualMessage.trim(),
        pageUrl: manualUrl.trim() || null,
      });
      setManualMessage("");
      setManualUrl("");
      setManualOpen(false);
      setLane("sensed");
      setSelectedId(created.id);
      message.success("已录入异常信号，可一键启动「复现 → 修复 → 回归」全链路闭环");
      await refresh();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }, [manualRepo, manualKind, manualUrl, manualMessage, refresh]);

  const handleRunLoop = useCallback(
    async (run: IncidentPipelineRun) => {
      setBusyId(run.id);
      setLane("active");
      try {
        const result = await runIncidentSenseToRegressLoop({
          incident: run,
          engine,
        });
        if (result.stage === "ready_for_review") {
          message.success("全链路修复与回归完成，已进入「待验收合入」队列");
          setLane("ready_for_review");
        } else {
          message.warning(`闭环执行结束（状态：${result.stage}），请查看详情`);
        }
        await refresh();
      } catch (err) {
        message.error(`全链路执行失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyId(null);
      }
    },
    [engine, refresh],
  );

  const handleAccept = useCallback(
    async (run: IncidentPipelineRun, strategy: "merge" | "cherry_pick") => {
      setBusyId(`${run.id}_${strategy}`);
      try {
        await acceptIncidentWorktreeAndResolve({ incident: run, strategy });
        message.success("已将修复合入主仓库、清理临时 Worktree 并关闭该异常");
        await refresh();
      } catch (err) {
        message.error(`合入失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const handlePromoteEval = useCallback(
    async (run: IncidentPipelineRun) => {
      setBusyId(`${run.id}_eval`);
      try {
        await promoteIncidentToEvalCase(run);
        message.success("已将该线上异常沉淀为 M3 留出集回归用例");
        await refresh();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const handleNotifyChannels = useCallback(async (run: IncidentPipelineRun) => {
    setBusyId(`${run.id}_notify`);
    try {
      const stageLabel = STAGE_META[run.stage]?.label ?? run.stage;
      const body = [
        `- 仓库：${repoBasename(run.repositoryPath)}`,
        `- 阶段：${stageLabel}（严重级别：${run.severity}）`,
        `- 类型：${run.kind}`,
        run.pageUrl ? `- 页面：${run.pageUrl}` : "",
        run.reproSummary ? `- 复现摘要：${run.reproSummary}` : "",
        run.regressionDetail ? `- 回归结果：${run.regressionDetail}` : "",
        `- 详情：${run.message}`,
      ]
        .filter(Boolean)
        .join("\n");
      const res = await executeWorkflowChannelNotify(
        {
          channel: "all",
          title: `Wise 感知修复闭环 · ${run.title || run.kind}`,
          message: body,
          continueOnError: true,
        },
        {},
      );
      if (res.ok) {
        message.success(res.summary || "已推送异常进展至远程通道");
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
      setBusyId(null);
    }
  }, []);

  const handleDismiss = useCallback(
    async (run: IncidentPipelineRun) => {
      setBusyId(`${run.id}_dismiss`);
      try {
        await dismissIncidentRun(run.id);
        message.success("已忽略该异常信号");
        await refresh();
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const repoScopeOptions = useMemo(
    () => [
      { value: "__ALL__", label: "全部仓库" },
      ...repositories.map((r) => ({
        value: r.path,
        label: r.name || repoBasename(r.path),
      })),
    ],
    [repositories],
  );

  const stepper = selectedRun ? resolveStepperState(selectedRun.stage) : null;

  return (
    <AuthorPanelPageShell
      icon={<BugOutlined />}
      title="感知修复闭环"
      subtitle="串联 Chrome DevTools 异常感知 → 复现探活 → 隔离 Worktree 修复 → M1 硬验证与复检回归 → 异步验收合入"
      toolbarLayout="stacked"
      actions={
        <Space size={8} wrap>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
            <RadarChartOutlined />
            <span>实时监听浏览器异常</span>
            <Switch
              size="small"
              checked={liveSenseEnabled}
              onChange={setLiveSenseEnabled}
            />
          </span>
          <Select
            size="small"
            style={{ width: 170 }}
            value={repoScope}
            options={repoScopeOptions}
            onChange={setRepoScope}
          />
          <Button
            size="small"
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => setManualOpen((v) => !v)}
          >
            {manualOpen ? "收起录入" : "手动录入异常"}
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
        <AuthorPanelHubTabs aria-label="感知闭环状态筛选">
          <AuthorPanelHubTab
            active={lane === "sensed"}
            label="新感知"
            count={summary.sensed}
            onClick={() => setLane("sensed")}
          />
          <AuthorPanelHubTab
            active={lane === "active"}
            label="闭环执行中"
            count={summary.active}
            onClick={() => setLane("active")}
          />
          <AuthorPanelHubTab
            active={lane === "ready_for_review"}
            label="待验收合入"
            count={summary.readyForReview}
            onClick={() => setLane("ready_for_review")}
          />
          <AuthorPanelHubTab
            active={lane === "resolved"}
            label="已解决"
            count={summary.resolved}
            onClick={() => setLane("resolved")}
          />
          <AuthorPanelHubTab
            active={lane === "failed"}
            label="失败"
            count={summary.failed}
            onClick={() => setLane("failed")}
          />
          <AuthorPanelHubTab
            active={lane === "dismissed"}
            label="已忽略"
            count={summary.dismissed}
            onClick={() => setLane("dismissed")}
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
        {manualOpen ? (
          <div className="incident-pipeline-panel__form">
            <div className="incident-pipeline-panel__form-row">
              <Select
                size="small"
                style={{ width: 190 }}
                placeholder="选择目标仓库"
                value={manualRepo || undefined}
                options={repositories.map((r) => ({
                  value: r.path,
                  label: r.name || repoBasename(r.path),
                }))}
                onChange={setManualRepo}
              />
              <Select
                size="small"
                style={{ width: 190 }}
                value={manualKind}
                options={KIND_OPTIONS}
                onChange={setManualKind}
              />
              <Input
                size="small"
                style={{ flex: 1, minWidth: 200 }}
                placeholder="触发页面或接口 URL（可选，用于复现前与修复后 HTTP 探活）"
                value={manualUrl}
                onChange={(e) => setManualUrl(e.target.value)}
              />
            </div>
            <Input.TextArea
              rows={3}
              placeholder="粘贴报错堆栈、控制台错误、接口 500 响应或缺陷复现描述..."
              value={manualMessage}
              onChange={(e) => setManualMessage(e.target.value)}
            />
            <div>
              <Button
                size="small"
                type="primary"
                loading={busyId === "manual_ingest"}
                onClick={() => void handleManualIngest()}
              >
                录入异常队列
              </Button>
            </div>
          </div>
        ) : null}

        {loading && runs.length === 0 ? (
          <div style={{ padding: 32, textAlign: "center" }}>
            <Spin size="small" />
          </div>
        ) : runs.length === 0 ? (
          <AuthorPanelEmptyShell>
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                lane === "sensed"
                  ? "暂无新感知异常。开启 Chrome DevTools 页面监控后将自动捕获报错并去重入队，也可点击右上角「手动录入异常」。"
                  : "当前分类下暂无闭环记录"
              }
            />
          </AuthorPanelEmptyShell>
        ) : (
          <div className="incident-pipeline-panel__split">
            <div className="incident-pipeline-panel__list">
              {runs.map((run) => {
                const st = STAGE_META[run.stage] ?? STAGE_META.failed;
                const active = run.id === selectedRun?.id;
                return (
                  <button
                    key={run.id}
                    type="button"
                    className={`incident-pipeline-panel__item${active ? " incident-pipeline-panel__item--active" : ""}`}
                    onClick={() => setSelectedId(run.id)}
                  >
                    <div className="incident-pipeline-panel__item-head">
                      <Space size={4} wrap>
                        <Tag color={st.color}>{st.label}</Tag>
                        <Tag>{run.kind}</Tag>
                        {run.occurrenceCount > 1 ? (
                          <Tag color="volcano">×{run.occurrenceCount}</Tag>
                        ) : null}
                      </Space>
                      {run.regressionPassed === true ? (
                        <Tag color="green" icon={<CheckCircleOutlined />}>
                          回归通过
                        </Tag>
                      ) : run.regressionPassed === false ? (
                        <Tag color="red" icon={<CloseCircleOutlined />}>
                          回归未通过
                        </Tag>
                      ) : null}
                    </div>
                    <div className="incident-pipeline-panel__item-title">{run.title}</div>
                    <div className="incident-pipeline-panel__meta">
                      <span>{repoBasename(run.repositoryPath)}</span>
                      {run.origSourceLocation ? <span>{run.origSourceLocation}</span> : null}
                      <span>{formatTime(run.updatedAt)}</span>
                    </div>
                  </button>
                );
              })}
            </div>

            {selectedRun && stepper ? (
              <div className="incident-pipeline-panel__detail">
                <div className="incident-pipeline-panel__item-head">
                  <div>
                    <Typography.Title level={5} style={{ margin: 0 }}>
                      {selectedRun.title}
                    </Typography.Title>
                    <div className="incident-pipeline-panel__meta" style={{ marginTop: 4 }}>
                      <span>仓库：{repoBasename(selectedRun.repositoryPath)}</span>
                      <span>来源：{selectedRun.source}</span>
                      <span>累计出现：{selectedRun.occurrenceCount} 次</span>
                    </div>
                  </div>
                  <Space size={6} wrap>
                    {selectedRun.stage === "sensed" || selectedRun.stage === "failed" ? (
                      <>
                        <Select
                          size="small"
                          style={{ width: 130 }}
                          value={engine}
                          options={ENGINE_OPTIONS}
                          onChange={setEngine}
                        />
                        <Button
                          size="small"
                          type="primary"
                          icon={<PlayCircleOutlined />}
                          loading={busyId === selectedRun.id}
                          onClick={() => void handleRunLoop(selectedRun)}
                        >
                          一键启动闭环
                        </Button>
                      </>
                    ) : null}

                    {selectedRun.stage === "ready_for_review" && selectedRun.worktreeTaskId ? (
                      <>
                        <Popconfirm
                          title="确认将修复分支 Merge 到主仓库并关闭此异常？"
                          description="合入后会自动清理临时 Worktree 与分支。"
                          onConfirm={() => void handleAccept(selectedRun, "merge")}
                        >
                          <Button
                            size="small"
                            type="primary"
                            icon={<MergeCellsOutlined />}
                            loading={busyId === `${selectedRun.id}_merge`}
                          >
                            Merge 合入并解决
                          </Button>
                        </Popconfirm>
                        <Popconfirm
                          title="确认 Cherry-pick 此修复提交到主仓库？"
                          onConfirm={() => void handleAccept(selectedRun, "cherry_pick")}
                        >
                          <Button
                            size="small"
                            loading={busyId === `${selectedRun.id}_cherry_pick`}
                          >
                            Cherry-pick
                          </Button>
                        </Popconfirm>
                      </>
                    ) : null}

                    {!selectedRun.evalCaseId &&
                    (selectedRun.stage === "ready_for_review" ||
                      selectedRun.stage === "resolved") ? (
                      <Button
                        size="small"
                        icon={<ExperimentOutlined />}
                        loading={busyId === `${selectedRun.id}_eval`}
                        onClick={() => void handlePromoteEval(selectedRun)}
                      >
                        沉淀为 M3 回归用例
                      </Button>
                    ) : selectedRun.evalCaseId ? (
                      <Tag color="purple">已沉淀 M3 用例</Tag>
                    ) : null}

                    {selectedRun.stage === "sensed" || selectedRun.stage === "failed" ? (
                      <Button
                        size="small"
                        icon={<StopOutlined />}
                        loading={busyId === `${selectedRun.id}_dismiss`}
                        onClick={() => void handleDismiss(selectedRun)}
                      >
                        忽略
                      </Button>
                    ) : null}

                    <Button
                      size="small"
                      icon={<GatewayOutlined />}
                      loading={busyId === `${selectedRun.id}_notify`}
                      onClick={() => void handleNotifyChannels(selectedRun)}
                    >
                      推送通道
                    </Button>
                  </Space>
                </div>

                <Steps
                  size="small"
                  current={stepper.current}
                  status={stepper.status}
                  items={[
                    { title: "1. 感知", description: selectedRun.kind },
                    { title: "2. 复现", description: selectedRun.pageUrl ? "URL 探活" : "堆栈定位" },
                    { title: "3. 修复", description: selectedRun.engine || "隔离 Worktree" },
                    {
                      title: "4. 回归",
                      description:
                        selectedRun.regressionPassed === true
                          ? "门闸通过"
                          : selectedRun.regressionPassed === false
                            ? "未通过"
                            : "待校验",
                    },
                  ]}
                />

                {selectedRun.errorMessage ? (
                  <Alert type="error" showIcon message={`闭环异常：${selectedRun.errorMessage}`} />
                ) : null}

                <div>
                  <div className="incident-pipeline-panel__section-title">感知信号与现场证据</div>
                  <pre className="incident-pipeline-panel__pre">
                    {[
                      selectedRun.message,
                      selectedRun.pageUrl ? `URL: ${selectedRun.pageUrl}` : null,
                      selectedRun.origSourceLocation
                        ? `SourceMap 源码: ${selectedRun.origSourceLocation}`
                        : null,
                      selectedRun.trailText ? `操作轨迹: ${selectedRun.trailText}` : null,
                      selectedRun.evidencePath ? `截屏证据: ${selectedRun.evidencePath}` : null,
                    ]
                      .filter(Boolean)
                      .join("\n")}
                  </pre>
                </div>

                {selectedRun.reproSummary ? (
                  <Alert type="info" showIcon message={`复现探活：${selectedRun.reproSummary}`} />
                ) : null}

                {selectedRun.regressionDetail ? (
                  <Alert
                    type={selectedRun.regressionPassed ? "success" : "warning"}
                    showIcon
                    message={`回归结论：${selectedRun.regressionDetail}`}
                  />
                ) : null}

                {linkedWt.diff ? (
                  <div>
                    <div className="incident-pipeline-panel__section-title">
                      隔离 Worktree 修复 Diff（{linkedWt.diff.diffFilesCount} 文件，+
                      {linkedWt.diff.diffInsertions} / -{linkedWt.diff.diffDeletions}）
                    </div>
                    <pre className="incident-pipeline-panel__pre">
                      {linkedWt.diff.diffPatch || "（暂无代码变更）"}
                    </pre>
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
