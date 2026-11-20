import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  DeleteOutlined,
  ImportOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  StopOutlined,
} from "@ant-design/icons";
import {
  Alert,
  Button,
  Empty,
  Input,
  Popconfirm,
  Progress,
  Select,
  Space,
  Switch,
  Tag,
  Typography,
  message,
} from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { ClaudeSession } from "../../types";
import {
  buildEvalCaseDraftFromSession,
  cancelEvalRun,
  deleteEvalCase,
  getEvalRunDetail,
  listEvalCases,
  listEvalRuns,
  runFrozenEvalSuite,
  upsertEvalCase,
  type EvalProgressEvent,
  type HarnessEvalCase,
  type HarnessEvalRun,
  type HarnessEvalRunDetail,
} from "../../services/harnessEvalGate";

export interface HarnessEvalGateTabProps {
  repositoryPath: string;
  activeSession?: ClaudeSession | null;
  onChanged?: () => void;
}

const VERDICT_META: Record<string, { label: string; color: string }> = {
  pass: { label: "通过（无退化）", color: "green" },
  regressed: { label: "检测到回归退化", color: "red" },
  inconclusive: { label: "结果未定", color: "default" },
  pending: { label: "运行中", color: "processing" },
};

export function HarnessEvalGateTab({
  repositoryPath,
  activeSession,
  onChanged,
}: HarnessEvalGateTabProps) {
  const [cases, setCases] = useState<HarnessEvalCase[]>([]);
  const [runs, setRuns] = useState<HarnessEvalRun[]>([]);
  const [selectedDetail, setSelectedDetail] = useState<HarnessEvalRunDetail | null>(null);
  const [adding, setAdding] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  const [engine, setEngine] = useState<SessionExecutionEngine>(
    (activeSession?.executionEngine as SessionExecutionEngine) || "claude",
  );
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<EvalProgressEvent | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const loadAll = useCallback(async () => {
    const repo = repositoryPath.trim();
    if (!repo) {
      setCases([]);
      setRuns([]);
      return;
    }
    try {
      const [caseList, runList] = await Promise.all([
        listEvalCases(repo),
        listEvalRuns(repo, 20),
      ]);
      setCases(caseList);
      setRuns(runList);
    } catch (err) {
      message.error(`加载回归门禁数据失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [repositoryPath]);

  useEffect(() => {
    void loadAll();
    setSelectedDetail(null);
  }, [loadAll]);

  const handleSaveNewCase = useCallback(async () => {
    if (!newTitle.trim() || !newPrompt.trim()) {
      message.warning("请填写用例标题和任务提示词");
      return;
    }
    try {
      await upsertEvalCase({
        repositoryPath,
        title: newTitle.trim(),
        prompt: newPrompt.trim(),
        enabled: true,
      });
      setNewTitle("");
      setNewPrompt("");
      setAdding(false);
      message.success("已添加留出集回归用例");
      await loadAll();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [repositoryPath, newTitle, newPrompt, loadAll]);

  const handleImportFromSession = useCallback(async () => {
    if (!activeSession) return;
    try {
      const draft = buildEvalCaseDraftFromSession(activeSession);
      await upsertEvalCase(draft);
      message.success(`已从当前会话导入回归用例「${draft.title}」`);
      await loadAll();
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [activeSession, loadAll]);

  const handleToggleCase = useCallback(
    async (c: HarnessEvalCase, enabled: boolean) => {
      try {
        await upsertEvalCase({
          id: c.id,
          repositoryPath: c.repositoryPath,
          title: c.title,
          prompt: c.prompt,
          baseCommit: c.baseCommit,
          verificationCheckIds: c.verificationCheckIds,
          tags: c.tags,
          enabled,
        });
        await loadAll();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      }
    },
    [loadAll],
  );

  const handleDeleteCase = useCallback(
    async (id: string) => {
      try {
        await deleteEvalCase(id);
        message.success("已删除回归用例");
        await loadAll();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      }
    },
    [loadAll],
  );

  const handleRunSuite = useCallback(async () => {
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setProgress(null);
    try {
      const detail = await runFrozenEvalSuite({
        repositoryPath,
        targetKind: "manual_suite",
        engine,
        signal: controller.signal,
        onProgress: setProgress,
      });
      setSelectedDetail(detail);
      if (detail.run.verdict === "pass") {
        message.success("留出集回归验证通过，未检测到退化");
      } else if (detail.run.verdict === "regressed") {
        message.error(`检测到 ${detail.run.regressedCaseCount} 个用例回归退化`);
      } else {
        message.info("留出集回归验证结束（结果未定）");
      }
      await loadAll();
      onChanged?.();
    } catch (err) {
      message.error(`回归验证失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  }, [repositoryPath, engine, loadAll, onChanged]);

  const handleCancelRun = useCallback(() => {
    abortRef.current?.abort();
    if (progress?.evalRunId) {
      void cancelEvalRun(progress.evalRunId).catch(() => {});
    }
  }, [progress]);

  const handleInspectRun = useCallback(async (evalRunId: string) => {
    try {
      const detail = await getEvalRunDetail(evalRunId);
      setSelectedDetail(detail);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  return (
    <div className="harness-evo-panel__list">
      <Alert
        type="info"
        showIcon
        message="留出集回归门禁：在独立临时 Worktree 中跑 Baseline vs Candidate 对比并通过 M1 硬验证门闸，任意用例 Pass → Fail 即判定为回归退化，结束后自动回收全部临时 Worktree。"
      />

      <div className="harness-evo-panel__card">
        <div className="harness-evo-panel__card-head">
          <Typography.Text strong style={{ fontSize: 13 }}>
            仓库留出集用例（{cases.filter((c) => c.enabled).length} / {cases.length} 启用）
          </Typography.Text>
          <Space size={8} wrap>
            <Select
              size="small"
              value={engine}
              style={{ width: 120 }}
              onChange={(v) => setEngine(v)}
              options={[
                { label: "Claude", value: "claude" },
                { label: "Codex RPC", value: "codex-rpc" },
                { label: "DeepSeek", value: "deepseek" },
                { label: "Cursor", value: "cursor" },
                { label: "OpenCode", value: "opencode" },
              ]}
            />
            {activeSession ? (
              <Button
                size="small"
                icon={<ImportOutlined />}
                onClick={() => void handleImportFromSession()}
              >
                从当前会话导入
              </Button>
            ) : null}
            <Button size="small" icon={<PlusOutlined />} onClick={() => setAdding((v) => !v)}>
              新增用例
            </Button>
            {running ? (
              <Button size="small" danger icon={<StopOutlined />} onClick={handleCancelRun}>
                取消评测
              </Button>
            ) : (
              <Button
                size="small"
                type="primary"
                icon={<PlayCircleOutlined />}
                disabled={!cases.some((c) => c.enabled)}
                onClick={() => void handleRunSuite()}
              >
                运行留出集回归
              </Button>
            )}
          </Space>
        </div>

        {running && progress ? (
          <div style={{ marginTop: 8 }}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              正在执行：{progress.currentCaseTitle}（{progress.currentArm === "baseline" ? "基线组" : "候选组"}）
            </Typography.Text>
            <Progress
              size="small"
              percent={Math.round((progress.completedArms / Math.max(1, progress.totalArms)) * 100)}
            />
          </div>
        ) : null}

        {adding ? (
          <div className="harness-evo-panel__card" style={{ marginTop: 8 }}>
            <Space direction="vertical" style={{ width: "100%" }} size={8}>
              <Input
                size="small"
                placeholder="用例标题（例如：修复登录态刷新竞态）"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
              />
              <Input.TextArea
                autoSize={{ minRows: 2, maxRows: 5 }}
                placeholder="固定回归任务提示词（将在临时 Worktree 中下发给引擎）"
                value={newPrompt}
                onChange={(e) => setNewPrompt(e.target.value)}
              />
              <Space>
                <Button size="small" type="primary" onClick={() => void handleSaveNewCase()}>
                  保存用例
                </Button>
                <Button size="small" onClick={() => setAdding(false)}>
                  取消
                </Button>
              </Space>
            </Space>
          </div>
        ) : null}

        {cases.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="暂无留出集用例。可点击「从当前会话导入」或「新增用例」沉淀 3–5 个代表性任务。"
          />
        ) : (
          <div className="harness-evo-panel__list" style={{ marginTop: 8 }}>
            {cases.map((c) => (
              <div key={c.id} className="harness-evo-panel__card">
                <div className="harness-evo-panel__card-head">
                  <Space size={8}>
                    <Switch
                      size="small"
                      checked={c.enabled}
                      onChange={(v) => void handleToggleCase(c, v)}
                    />
                    <strong>{c.title}</strong>
                    {c.tags.map((t) => (
                      <Tag key={t}>{t}</Tag>
                    ))}
                  </Space>
                  <Popconfirm title="确认删除该回归用例？" onConfirm={() => void handleDeleteCase(c.id)}>
                    <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                  </Popconfirm>
                </div>
                <div className="harness-evo-panel__card-body">{c.prompt}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="harness-evo-panel__card">
        <Typography.Text strong style={{ fontSize: 13 }}>
          最近回归评测记录（{runs.length}）
        </Typography.Text>
        {runs.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无回归评测运行记录" />
        ) : (
          <div className="harness-evo-panel__list" style={{ marginTop: 8 }}>
            {runs.map((r) => {
              const meta = VERDICT_META[r.verdict] ?? VERDICT_META.inconclusive;
              return (
                <div key={r.id} className="harness-evo-panel__card">
                  <div className="harness-evo-panel__card-head">
                    <Space size={6} wrap>
                      <Tag color={meta.color}>{meta.label}</Tag>
                      <Tag>{r.engine}</Tag>
                      <span>
                        基线 {Math.round(r.baselinePassRate * 100)}% → 候选{" "}
                        {Math.round(r.candidatePassRate * 100)}%
                      </span>
                      {r.regressedCaseCount > 0 ? (
                        <Tag color="error">退化 {r.regressedCaseCount}</Tag>
                      ) : null}
                      {r.improvedCaseCount > 0 ? (
                        <Tag color="success">改善 {r.improvedCaseCount}</Tag>
                      ) : null}
                      <Tag>
                        Δ{r.avgTokenDelta >= 0 ? `+${r.avgTokenDelta}` : r.avgTokenDelta} tok
                      </Tag>
                    </Space>
                    <Button size="small" onClick={() => void handleInspectRun(r.id)}>
                      查看明细
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {selectedDetail ? (
          <div className="harness-evo-panel__card" style={{ marginTop: 8 }}>
            <Typography.Text strong style={{ fontSize: 12 }}>
              评测明细：{selectedDetail.run.id}
            </Typography.Text>
            {selectedDetail.results.map((res) => (
              <div key={res.id} className="harness-evo-panel__card-meta">
                <Tag
                  icon={res.passed ? <CheckCircleOutlined /> : <CloseCircleOutlined />}
                  color={res.passed ? "green" : "red"}
                >
                  {res.arm === "baseline" ? "基线" : "候选"}
                </Tag>
                <span>用例 {res.caseId}</span>
                <span>{res.durationMs}ms</span>
                <span>~{res.inputTokens + res.outputTokens} tok</span>
                {res.errorMessage ? (
                  <Typography.Text type="danger">{res.errorMessage}</Typography.Text>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
