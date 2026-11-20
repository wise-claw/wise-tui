import {
  CheckCircleOutlined,
  ClearOutlined,
  CloseCircleOutlined,
  CrownOutlined,
  MergeCellsOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  RocketOutlined,
} from "@ant-design/icons";
import {
  Alert,
  Button,
  Checkbox,
  Empty,
  Input,
  Popconfirm,
  Select,
  Tag,
  Typography,
  message,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import {
  adoptArenaWinner,
  cleanupArenaRunWorktrees,
  getArenaRunDetail,
  listArenaRuns,
  recommendEngines,
  runMultiEngineArena,
  type ArenaProgressEvent,
  type ArenaTaskCategory,
  type EngineRecommendation,
  type HarnessArenaEntry,
  type HarnessArenaRun,
  type HarnessArenaRunDetail,
} from "../../services/harnessArena";

export interface HarnessArenaTabProps {
  repositoryPath: string;
  onChanged?: () => void;
}

const CATEGORY_OPTIONS: { label: string; value: ArenaTaskCategory }[] = [
  { label: "通用任务 (general)", value: "general" },
  { label: "缺陷修复 (bugfix)", value: "bugfix" },
  { label: "新功能开发 (feature)", value: "feature" },
  { label: "重构优化 (refactor)", value: "refactor" },
  { label: "测试补齐 (test)", value: "test" },
  { label: "文档整理 (docs)", value: "docs" },
];

const ENGINE_OPTIONS: { label: string; value: SessionExecutionEngine }[] = [
  { label: "Claude Code", value: "claude" },
  { label: "Codex RPC", value: "codex-rpc" },
  { label: "DeepSeek", value: "deepseek" },
  { label: "Cursor", value: "cursor" },
  { label: "OpenCode", value: "opencode" },
];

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

export function HarnessArenaTab({ repositoryPath, onChanged }: HarnessArenaTabProps) {
  const [taskCategory, setTaskCategory] = useState<ArenaTaskCategory>("general");
  const [selectedEngines, setSelectedEngines] = useState<SessionExecutionEngine[]>([
    "claude",
    "codex-rpc",
  ]);
  const [prompt, setPrompt] = useState("");
  const [recommendations, setRecommendations] = useState<EngineRecommendation[]>([]);
  const [runs, setRuns] = useState<HarnessArenaRun[]>([]);
  const [activeDetail, setActiveDetail] = useState<HarnessArenaRunDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [entryPhases, setEntryPhases] = useState<Record<string, ArenaProgressEvent["phase"]>>({});
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    const repo = repositoryPath.trim();
    if (!repo) return;
    setLoading(true);
    try {
      const [recs, runList] = await Promise.all([
        recommendEngines(repo, taskCategory),
        listArenaRuns(repo, 15),
      ]);
      setRecommendations(recs);
      setRuns(runList);
      if (runList.length > 0) {
        const targetId =
          activeDetail && runList.some((r) => r.id === activeDetail.run.id)
            ? activeDetail.run.id
            : runList[0].id;
        const detail = await getArenaRunDetail(targetId);
        setActiveDetail(detail);
      } else {
        setActiveDetail(null);
      }
    } catch (err) {
      message.error(`加载 Arena 数据失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [repositoryPath, taskCategory, activeDetail]);

  useEffect(() => {
    void loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repositoryPath, taskCategory]);

  const handleStartArena = useCallback(async () => {
    if (!prompt.trim()) {
      message.warning("请先输入多引擎竞速任务描述");
      return;
    }
    if (selectedEngines.length < 2 || selectedEngines.length > 4) {
      message.warning("请选择 2 到 4 个参赛引擎");
      return;
    }
    setRunning(true);
    setEntryPhases({});
    try {
      const detail = await runMultiEngineArena({
        repositoryPath,
        prompt: prompt.trim(),
        taskCategory,
        engines: selectedEngines.map((engine) => ({ engine })),
        onProgress: (ev) => {
          setEntryPhases((prev) => ({ ...prev, [ev.engine]: ev.phase }));
        },
      });
      setActiveDetail(detail);
      message.success("多引擎 Arena 并行竞速完成，请对比结果并决定是否采纳胜出分支");
      onChanged?.();
      await loadData();
    } catch (err) {
      message.error(`启动 Arena 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunning(false);
    }
  }, [repositoryPath, prompt, taskCategory, selectedEngines, onChanged, loadData]);

  const handleAdopt = useCallback(
    async (entry: HarnessArenaEntry, strategy: "merge" | "cherry_pick") => {
      if (!activeDetail) return;
      setBusyAction(`${entry.id}_${strategy}`);
      try {
        const res = await adoptArenaWinner({
          arenaRunId: activeDetail.run.id,
          winnerEntryId: entry.id,
          strategy,
        });
        message.success(
          `已通过 ${res.strategy === "cherry_pick" ? "Cherry-pick" : "Merge"} 采纳 ${entry.engine} 改动，并清理 ${res.cleanedWorktrees} 个临时 Worktree`,
        );
        onChanged?.();
        await loadData();
      } catch (err) {
        message.error(`采纳分支失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyAction(null);
      }
    },
    [activeDetail, onChanged, loadData],
  );

  const handleCleanup = useCallback(
    async (arenaRunId: string) => {
      setBusyAction(`cleanup_${arenaRunId}`);
      try {
        const cleaned = await cleanupArenaRunWorktrees(arenaRunId);
        message.success(`已清理 ${cleaned} 个临时 Worktree 及临时分支`);
      } catch (err) {
        message.error(`清理失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyAction(null);
      }
    },
    [],
  );

  const handleSelectRun = useCallback(async (runId: string) => {
    try {
      const detail = await getArenaRunDetail(runId);
      setActiveDetail(detail);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  return (
    <div className="harness-evo-panel__list">
      {/* 1. 数据驱动引擎路由推荐条 */}
      <div className="harness-evo-panel__card">
        <div className="harness-evo-panel__card-head">
          <div className="harness-evo-panel__card-title">
            <RocketOutlined />
            <span>仓库引擎路由推荐（基于历史硬验证通过率与胜出率）</span>
          </div>
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void loadData()}
          >
            刷新
          </Button>
        </div>

        {recommendations.length === 0 ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            当前任务类别（{taskCategory}）尚无 Arena 历史样本。完成首次多引擎竞速后，此处将自动沉淀仓库级引擎路由画像。
          </Typography.Text>
        ) : (
          <div className="harness-evo-panel__metrics">
            {recommendations.slice(0, 4).map((rec, idx) => (
              <span key={`${rec.engine}-${rec.model}-${idx}`} className="harness-evo-panel__metric-chip">
                {idx === 0 ? <CrownOutlined style={{ color: "#faad14" }} /> : null}
                <strong>{rec.engine}</strong>
                <Tag color={idx === 0 ? "gold" : "default"}>
                  综合 {(rec.score * 100).toFixed(0)} 分
                </Tag>
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                  {rec.reason} · 均耗 {formatDuration(rec.avgDurationMs)}
                </Typography.Text>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 2. 发起多引擎并行 Arena */}
      <div className="harness-evo-panel__card">
        <div className="harness-evo-panel__card-head">
          <div className="harness-evo-panel__card-title">
            <PlayCircleOutlined />
            <span>发起多引擎隔离竞速</span>
          </div>
          <Select
            size="small"
            value={taskCategory}
            style={{ width: 170 }}
            options={CATEGORY_OPTIONS}
            onChange={(v) => setTaskCategory(v)}
          />
        </div>

        <div style={{ marginBottom: 8 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12, marginRight: 8 }}>
            参赛引擎（2–4 个）：
          </Typography.Text>
          <Checkbox.Group
            options={ENGINE_OPTIONS}
            value={selectedEngines}
            onChange={(vals) => setSelectedEngines(vals as SessionExecutionEngine[])}
          />
        </div>

        <Input.TextArea
          rows={3}
          placeholder="输入需要多引擎并行对比完成的编程任务（每个引擎将在独立 Git Worktree + 临时分支中隔离执行，绝不污染主工作区）"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />

        {running && Object.keys(entryPhases).length > 0 ? (
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 8 }}
            message={
              <span>
                正在并行竞速：
                {Object.entries(entryPhases)
                  .map(([eng, ph]) => `${eng}(${ph})`)
                  .join(" · ")}
              </span>
            }
          />
        ) : null}

        <div className="harness-evo-panel__card-actions" style={{ marginTop: 8 }}>
          <Button
            size="small"
            type="primary"
            icon={<PlayCircleOutlined />}
            loading={running}
            disabled={selectedEngines.length < 2 || selectedEngines.length > 4 || !prompt.trim()}
            onClick={() => void handleStartArena()}
          >
            开始并行竞速（{selectedEngines.length} 引擎）
          </Button>
        </div>
      </div>

      {/* 3. 竞速结果横向对比与一键采纳 */}
      {activeDetail ? (
        <div className="harness-evo-panel__card">
          <div className="harness-evo-panel__card-head">
            <div className="harness-evo-panel__card-title">
              <MergeCellsOutlined />
              <span>竞速结果对比</span>
              <Tag color="blue">{activeDetail.run.taskCategory}</Tag>
              <Tag color={activeDetail.run.winnerEntryId ? "green" : "processing"}>
                {activeDetail.run.winnerEntryId ? "已采纳胜出" : activeDetail.run.status}
              </Tag>
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              {runs.length > 1 ? (
                <Select
                  size="small"
                  style={{ width: 220 }}
                  value={activeDetail.run.id}
                  onChange={(v) => void handleSelectRun(v)}
                  options={runs.map((r) => ({
                    value: r.id,
                    label: `${formatTime(r.createdAt)} · ${r.prompt.slice(0, 22)}`,
                  }))}
                />
              ) : null}
              <Button
                size="small"
                icon={<ClearOutlined />}
                loading={busyAction === `cleanup_${activeDetail.run.id}`}
                onClick={() => void handleCleanup(activeDetail.run.id)}
              >
                清理临时 Worktree
              </Button>
            </div>
          </div>

          <Typography.Paragraph
            type="secondary"
            ellipsis={{ rows: 2 }}
            style={{ fontSize: 12, marginBottom: 8 }}
          >
            任务：{activeDetail.run.prompt}
          </Typography.Paragraph>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
              gap: 10,
            }}
          >
            {activeDetail.entries.map((entry) => {
              const isWinner = activeDetail.run.winnerEntryId === entry.id;
              return (
                <div
                  key={entry.id}
                  className="harness-evo-panel__card"
                  style={{
                    borderColor: isWinner ? "#52c41a" : undefined,
                    marginBottom: 0,
                  }}
                >
                  <div className="harness-evo-panel__card-head">
                    <div className="harness-evo-panel__card-title">
                      {isWinner ? <CrownOutlined style={{ color: "#faad14" }} /> : null}
                      <strong>{entry.engine}</strong>
                      <Tag
                        color={
                          entry.status === "completed"
                            ? "green"
                            : entry.status === "failed"
                              ? "red"
                              : "processing"
                        }
                      >
                        {entry.status}
                      </Tag>
                    </div>
                  </div>

                  <div className="harness-evo-panel__card-meta" style={{ flexDirection: "column", alignItems: "flex-start", gap: 4 }}>
                    <span>
                      硬验证门闸：
                      {entry.gatePassed === true ? (
                        <Tag color="green" icon={<CheckCircleOutlined />}>
                          通过
                        </Tag>
                      ) : entry.gatePassed === false ? (
                        <Tag color="red" icon={<CloseCircleOutlined />}>
                          未通过
                        </Tag>
                      ) : (
                        <Tag>未配置/跳过</Tag>
                      )}
                    </span>
                    <span>
                      Diff：{entry.diffFilesCount} 文件（+{entry.diffInsertions} / -{entry.diffDeletions}）
                    </span>
                    <span>
                      耗时：{formatDuration(entry.durationMs)} · 估算 Token：
                      {entry.inputTokens + entry.outputTokens}
                      {entry.estimatedCostUsd != null ? ` (~$${entry.estimatedCostUsd.toFixed(4)})` : ""}
                    </span>
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                      分支：{entry.branchName}
                    </Typography.Text>
                    {entry.errorMessage ? (
                      <Typography.Text type="danger" style={{ fontSize: 11 }}>
                        错误：{entry.errorMessage}
                      </Typography.Text>
                    ) : null}
                  </div>

                  {!activeDetail.run.winnerEntryId && entry.status === "completed" ? (
                    <div className="harness-evo-panel__card-actions" style={{ marginTop: 8 }}>
                      <Popconfirm
                        title={`确认将 ${entry.engine} 的改动 Merge 到主仓库？`}
                        description="合入后会自动清理本次 Arena 的全部临时 Worktree 与临时分支。"
                        onConfirm={() => void handleAdopt(entry, "merge")}
                      >
                        <Button
                          size="small"
                          type="primary"
                          icon={<MergeCellsOutlined />}
                          loading={busyAction === `${entry.id}_merge`}
                        >
                          Merge 采纳
                        </Button>
                      </Popconfirm>
                      <Popconfirm
                        title={`确认将 ${entry.engine} 的提交 Cherry-pick 到主仓库？`}
                        description="应用后会自动清理本次 Arena 的全部临时 Worktree 与临时分支。"
                        onConfirm={() => void handleAdopt(entry, "cherry_pick")}
                      >
                        <Button
                          size="small"
                          loading={busyAction === `${entry.id}_cherry_pick`}
                        >
                          Cherry-pick
                        </Button>
                      </Popconfirm>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="暂无多引擎 Arena 竞速记录"
        />
      )}
    </div>
  );
}
