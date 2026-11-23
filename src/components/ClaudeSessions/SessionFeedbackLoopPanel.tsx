import { Button, Progress, Space, Tag, Typography, message } from "antd";
import { memo, useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  ApiOutlined,
  DownloadOutlined,
  DownOutlined,
  HistoryOutlined,
  LoadingOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SaveOutlined,
  SyncOutlined,
  UpOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import { IconAgent } from "../icons/IconAgent";
import type { UseSessionFeedbackLoopResult } from "../../hooks/useSessionFeedbackLoop";
import { SessionFeedbackConfigPatchPanel } from "./SessionFeedbackConfigPatchPanel";
import { writeTextFileAbsolute } from "../../services/sessionLink";
import {
  getSessionFeedbackLoopDispatchesSnapshotForAnchor,
  subscribeSessionFeedbackLoopDispatches,
} from "../../stores/sessionFeedbackLoopDispatchStore";
import { SESSION_FEEDBACK_LOOP_DISPATCH_KIND_LABELS } from "../../constants/sessionFeedbackLoopDispatch";
import type { SessionInsightsResult } from "../../utils/sessionInsights";
import { formatTokenCount } from "../../utils/sessionInsights";
import {
  buildFeedbackLoopTrend,
  formatComparisonMarkdown,
  inferOptimizationFocusHint,
  pickTopFeedbackWarnings,
  type FeedbackLoopPhase,
  type SessionFeedbackCycle,
} from "../../utils/sessionFeedbackLoop";
import {
  parseFeedbackLoopStructuredActions,
  type FeedbackLoopStructuredAction,
} from "../../utils/sessionFeedbackLoopActions";

const { Text } = Typography;

const PHASE_LABEL: Record<FeedbackLoopPhase, string> = {
  idle: "待命",
  running: "启动中",
  awaiting_turns: "等待新轮次",
  comparing: "比对中",
  completed: "已完成",
  stopped: "已停止",
};

const COMPLETION_LABEL = {
  max_cycles: "已达上限",
  converged: "已收敛",
  manual: "手动停止",
} as const;

import type { FeedbackLoopDispatchKind } from "../../utils/sessionFeedbackLoopDispatch";

interface Props {
  loop: UseSessionFeedbackLoopResult;
  insights?: SessionInsightsResult | null;
  anchorSessionId?: string;
  featureEnabled: boolean;
  injectHabitsToSystemPrompt?: boolean;
  optimizeConfigArtifacts?: boolean;
  onDispatchSessionFeedbackLoop?: (
    prompt: string,
    kind: FeedbackLoopDispatchKind,
    cycleIndex?: number,
  ) => void | Promise<void>;
}

function scoreToPercent(score: number): number {
  return Math.round(Math.max(0, Math.min(100, 50 + score / 2)));
}

function RequestRationalityMini({ insights }: { insights: SessionInsightsResult }) {
  const req = insights.requestRationality;
  const mcp = req.toolCategories.find((c) => c.category === "mcp")?.count ?? 0;
  const skill = req.toolCategories.find((c) => c.category === "skill")?.count ?? 0;
  const subagent = req.toolCategories.find((c) => c.category === "subagent")?.count ?? 0;

  return (
    <div className="app-session-feedback-loop__rationality">
      <Text type="secondary" className="app-session-feedback-loop__rationality-title">
        接口与工具链
      </Text>
      <div className="app-session-feedback-loop__rationality-grid">
        <span>MCP {mcp}</span>
        <span>Skill {skill}</span>
        <span>子代理 {subagent}</span>
        <span>HTTP {req.httpRequestsPerTurn.toFixed(1)}/轮</span>
        {req.maxTurnTokenTotal != null && req.maxTurnTokenTotal > 0 ? (
          <span>Token 峰值 {formatTokenCount(req.maxTurnTokenTotal)}</span>
        ) : null}
        <span>单轮工具峰值 {req.maxTurnToolCount}</span>
      </div>
    </div>
  );
}

function PendingWarnings({ insights }: { insights: SessionInsightsResult }) {
  const warnings = useMemo(() => pickTopFeedbackWarnings(insights, 3), [insights]);
  if (warnings.length === 0) return null;

  return (
    <div className="app-session-feedback-loop__warnings">
      <div className="app-session-feedback-loop__warnings-head">
        <WarningOutlined />
        <Text type="secondary">待优化问题（{warnings.length}）</Text>
      </div>
      <ul className="app-session-feedback-loop__warnings-list">
        {warnings.map((w) => (
          <li key={w.id}>
            <Tag variant="filled" color={w.severity === "critical" ? "error" : "warning"}>
              {w.severity === "critical" ? "严重" : "警告"}
            </Tag>
            <span>{w.title}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DispatchStatusList({ anchorSessionId }: { anchorSessionId: string }) {
  const records = useSyncExternalStore(
    subscribeSessionFeedbackLoopDispatches,
    () => getSessionFeedbackLoopDispatchesSnapshotForAnchor(anchorSessionId),
    () => getSessionFeedbackLoopDispatchesSnapshotForAnchor(anchorSessionId),
  );
  const recent = records.slice(0, 4);
  if (recent.length === 0) return null;

  return (
    <div className="app-session-feedback-loop__dispatch">
      <Text type="secondary" className="app-session-feedback-loop__dispatch-title">
        Worker 派发
      </Text>
      <div className="app-session-feedback-loop__dispatch-list">
        {recent.map((rec) => (
          <div key={rec.dispatchId} className="app-session-feedback-loop__dispatch-row">
            {rec.status === "running" ? <LoadingOutlined spin /> : null}
            <Tag
                variant="filled" color={
                rec.status === "completed" ? "success" : rec.status === "failed" ? "error" : "processing"
              }
            >
              {SESSION_FEEDBACK_LOOP_DISPATCH_KIND_LABELS[rec.kind]}
              {rec.cycleIndex != null ? ` #${rec.cycleIndex}` : ""}
            </Tag>
            <span className="app-session-feedback-loop__dispatch-preview">{rec.previewText}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function TrendChart({ cycles }: { cycles: readonly SessionFeedbackCycle[] }) {
  const points = useMemo(() => buildFeedbackLoopTrend(cycles), [cycles]);
  if (points.length === 0) return null;

  return (
    <div className="app-session-feedback-loop__trend">
      <Text type="secondary" className="app-session-feedback-loop__trend-title">
        得分趋势
      </Text>
      <div className="app-session-feedback-loop__trend-grid">
        {points.map((p) => (
          <div key={p.cycleIndex} className="app-session-feedback-loop__trend-col">
            <span className="app-session-feedback-loop__trend-label">#{p.cycleIndex}</span>
            <Progress
              type="circle"
              percent={scoreToPercent(p.overallScore)}
              size={44}
              strokeColor={p.improved ? "#10b981" : "#94a3b8"}
              format={() => p.overallScore.toFixed(0)}
            />
            <span className="app-session-feedback-loop__trend-sub">
              {p.speedScore.toFixed(0)}/{p.efficiencyScore.toFixed(0)}/{p.qualityScore.toFixed(0)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function StructuredActionsBlock({
  responseText,
  pendingPatchIds,
}: {
  responseText: string;
  pendingPatchIds: readonly string[];
}) {
  const actions = useMemo(
    () => parseFeedbackLoopStructuredActions(responseText, { pendingPatchIds }),
    [responseText, pendingPatchIds],
  );
  if (actions.length === 0) return null;

  const kindLabel: Record<FeedbackLoopStructuredAction["kind"], string> = {
    compact: "压缩",
    disable_mcp: "MCP",
    composer_phrase: "常用语",
    apply_patch: "补丁",
    generic: "动作",
  };

  return (
    <div className="app-session-feedback-loop__structured-actions">
      <Text type="secondary">可执行动作</Text>
      <ul className="app-session-feedback-loop__structured-actions-list">
        {actions.map((action) => (
          <li key={action.id}>
            <Tag variant="filled">{kindLabel[action.kind]}</Tag>
            <span>{action.label}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function CycleCard({
  cycle,
  pendingPatchIds,
}: {
  cycle: SessionFeedbackCycle;
  pendingPatchIds: readonly string[];
}) {
  const [expanded, setExpanded] = useState(false);
  const comparison = cycle.comparison;

  if (!comparison) {
    return (
      <div className="app-session-feedback-loop__cycle app-session-feedback-loop__cycle--pending">
        <Text strong>循环 {cycle.cycleIndex}</Text>
        <Text type="secondary"> · 等待优化后新轮次…</Text>
      </div>
    );
  }

  const scoreColor =
    comparison.overallScore > 5 ? "#10b981" : comparison.overallScore < -5 ? "#ef4444" : "#64748b";

  return (
    <div className="app-session-feedback-loop__cycle">
      <div className="app-session-feedback-loop__cycle-head">
        <Text strong>循环 {cycle.cycleIndex}</Text>
        <Tag variant="filled" color={comparison.improved ? "success" : "default"}>
          {comparison.summary}
        </Tag>
        <Text style={{ color: scoreColor }}>{comparison.overallScore.toFixed(1)}</Text>
        {cycle.after?.scopedTurnCount != null ? (
          <Tag variant="filled" className="app-session-feedback-loop__scope-tag">
            增量 {cycle.after.scopedTurnFrom}–{cycle.after.scopedTurnTo} 轮
          </Tag>
        ) : null}
        <button
          title={expanded ? "收起反馈闭环" : "展开反馈闭环"}
          type="button"
          className="app-session-feedback-loop__expand"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <UpOutlined /> : <DownOutlined />}
        </button>
      </div>
      <div className="app-session-feedback-loop__scores">
        <div className="app-session-feedback-loop__score-row">
          <span>速度</span>
          <Progress
            percent={scoreToPercent(comparison.speedScore)}
            size="small"
            showInfo={false}
            strokeColor="#3b82f6"
          />
          <span>{comparison.speedScore.toFixed(0)}</span>
        </div>
        <div className="app-session-feedback-loop__score-row">
          <span>效率</span>
          <Progress
            percent={scoreToPercent(comparison.efficiencyScore)}
            size="small"
            showInfo={false}
            strokeColor="#06b6d4"
          />
          <span>{comparison.efficiencyScore.toFixed(0)}</span>
        </div>
        <div className="app-session-feedback-loop__score-row">
          <span>质量</span>
          <Progress
            percent={scoreToPercent(comparison.qualityScore)}
            size="small"
            showInfo={false}
            strokeColor="#a855f7"
          />
          <span>{comparison.qualityScore.toFixed(0)}</span>
        </div>
      </div>
      {expanded ? (
        <>
          <pre className="app-session-feedback-loop__delta-md">{formatComparisonMarkdown(comparison)}</pre>
          {cycle.workerResponsePreview ? (
            <div className="app-session-feedback-loop__worker-response">
              <Text type="secondary">Worker 优化建议</Text>
              <pre className="app-session-feedback-loop__worker-response-md">{cycle.workerResponsePreview}</pre>
              <StructuredActionsBlock
                responseText={cycle.workerResponsePreview}
                pendingPatchIds={pendingPatchIds}
              />
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export const SessionFeedbackLoopPanel = memo(function SessionFeedbackLoopPanel({
  loop,
  insights,
  anchorSessionId,
  featureEnabled,
  injectHabitsToSystemPrompt = false,
  optimizeConfigArtifacts = false,
  onDispatchSessionFeedbackLoop,
}: Props) {
  const { state, isActive, habits, historyRecords, historyComparison, configPatches, start, stop, reset, forceCompare, saveHabitsToComposer, requestFinalSummary, requestHabitsPrompt, exportMarkdownReport } = loop;

  const pendingPatchIds = useMemo(
    () => configPatches.filter((p) => p.status === "pending").map((p) => p.id),
    [configPatches],
  );

  const phaseLabel = PHASE_LABEL[state.phase];
  const completedCycles = useMemo(
    () => state.cycles.filter((c) => c.comparison != null),
    [state.cycles],
  );
  const lastComparison = completedCycles[completedCycles.length - 1]?.comparison;
  const focusHint = useMemo(
    () => (insights ? inferOptimizationFocusHint({ lastComparison, insights }) : null),
    [insights, lastComparison],
  );

  const handleStart = useCallback(() => {
    if (!featureEnabled) {
      message.info("请先在「默认配置 → 开发实验」中开启「反馈神经网」");
      return;
    }
    start();
    message.info("反馈神经网已启动：优化请求将派至独立 worker 会话");
  }, [featureEnabled, start]);

  const handleSummary = useCallback(async () => {
    const prompt = requestFinalSummary();
    if (!prompt || !onDispatchSessionFeedbackLoop) {
      message.info("暂无完整循环数据");
      return;
    }
    try {
      await onDispatchSessionFeedbackLoop(prompt, "summary");
      message.success("已派发循环总结至神经网 worker");
    } catch (e) {
      message.error(`派发失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [onDispatchSessionFeedbackLoop, requestFinalSummary]);

  const handleExport = useCallback(async () => {
    const text = exportMarkdownReport();
    if (!text) {
      message.info("暂无可导出内容");
      return;
    }
    try {
      const path = await save({
        defaultPath: `session-feedback-loop-${Date.now()}.md`,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (!path) return;
      await writeTextFileAbsolute(path, text);
      message.success("反馈神经网报告已导出");
    } catch (e) {
      message.error(`导出失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [exportMarkdownReport]);

  const handleHabitsAi = useCallback(async () => {
    const prompt = requestHabitsPrompt();
    if (!prompt || !onDispatchSessionFeedbackLoop) {
      message.info("暂无习惯沉淀数据");
      return;
    }
    try {
      await onDispatchSessionFeedbackLoop(prompt, "habits");
      message.success("已派发习惯沉淀至神经网 worker");
    } catch (e) {
      message.error(`派发失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [onDispatchSessionFeedbackLoop, requestHabitsPrompt]);

  const handleSaveHabits = useCallback(async () => {
    try {
      const ok = await saveHabitsToComposer();
      if (ok) message.success("已写入 Composer 常用语「神经网习惯」");
      else message.info("暂无可用习惯");
    } catch (e) {
      message.error(`写入失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [saveHabitsToComposer]);

  if (!featureEnabled) {
    return (
      <section className="app-session-feedback-loop app-session-feedback-loop--disabled">
        <div className="app-session-feedback-loop__head">
          <ApiOutlined className="app-session-feedback-loop__icon" />
          <div>
            <Text className="app-session-feedback-loop__title">反馈神经网</Text>
            <Text type="secondary" className="app-session-feedback-loop__hint">
              开发功能已关闭。在 Author → 默认配置 → 开发实验 中开启后，可通过顶栏神经网图标打开。
            </Text>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="app-session-feedback-loop">
      <div className="app-session-feedback-loop__head">
        <ApiOutlined className="app-session-feedback-loop__icon" />
        <div className="app-session-feedback-loop__head-main">
          <Text className="app-session-feedback-loop__title">反馈神经网</Text>
          <Text type="secondary" className="app-session-feedback-loop__hint">
            增量轮次比对 · 收敛早停 · 最多 {state.maxCycles} 轮自我优化循环
          </Text>
        </div>
        <Tag
            variant="filled" className={`app-session-feedback-loop__phase app-session-feedback-loop__phase--${state.phase}`}
        >
          {phaseLabel}
          {state.currentCycleIndex > 0 ? ` · ${state.currentCycleIndex}/${state.maxCycles}` : ""}
          {state.completionReason ? ` · ${COMPLETION_LABEL[state.completionReason]}` : ""}
        </Tag>
      </div>

      {insights ? <PendingWarnings insights={insights} /> : null}
      {insights ? <RequestRationalityMini insights={insights} /> : null}
      {focusHint && (isActive || completedCycles.length > 0) ? (
        <div className="app-session-feedback-loop__focus">
          <Text type="secondary">本轮聚焦</Text>
          <Text className="app-session-feedback-loop__focus-text">{focusHint}</Text>
        </div>
      ) : null}
      {anchorSessionId ? <DispatchStatusList anchorSessionId={anchorSessionId} /> : null}

      <div className="app-session-feedback-loop__actions">
        <Space size={4} wrap>
          {!isActive ? (
            <Button title="启动闭环" size="small" type="primary" icon={<PlayCircleOutlined />} disabled={!insights || !onDispatchSessionFeedbackLoop || insights.overview.turnCount === 0} onClick={handleStart}>
              启动闭环
            </Button>
          ) : (
            <Button title="停止" size="small" icon={<PauseCircleOutlined />} onClick={stop}>
              停止
            </Button>
          )}
          {state.phase === "awaiting_turns" ? (
            <Button title="立即比对" size="small" icon={<SyncOutlined />} onClick={forceCompare}>
              立即比对
            </Button>
          ) : null}
          <Button title="重置" size="small" icon={<ReloadOutlined />} onClick={reset} disabled={isActive}>
            重置
          </Button>
          {completedCycles.length > 0 && onDispatchSessionFeedbackLoop ? (
            <>
              <Button title="AI 总结" size="small" icon={<IconAgent />} onClick={() => void handleSummary()}>
                AI 总结
              </Button>
              <Button title="AI 习惯" size="small" icon={<IconAgent />} onClick={() => void handleHabitsAi()}>
                AI 习惯
              </Button>
            </>
          ) : null}
          {habits.length > 0 ? (
            <Button title="写入常用语" size="small" icon={<SaveOutlined />} onClick={() => void handleSaveHabits()}>
              写入常用语
            </Button>
          ) : null}
          {(completedCycles.length > 0 || state.phase !== "idle") && (
            <Button title="导出" size="small" icon={<DownloadOutlined />} onClick={() => void handleExport()}>
              导出
            </Button>
          )}
        </Space>
      </div>

      {state.phase === "awaiting_turns" ? (
        <Text type="secondary" className="app-session-feedback-loop__waiting">
          已发送自我优化请求，请继续对话产生新轮次；系统将仅对<strong>新增轮次</strong>做增量比对（后台自动跟踪，无需保持洞察页打开）。也可点「立即比对」强制刷新。
        </Text>
      ) : null}

      {historyRecords.length > 0 ? (
        <div className="app-session-feedback-loop__history">
          <div className="app-session-feedback-loop__history-head">
            <HistoryOutlined />
            <Text type="secondary">本仓库历史闭环（{historyRecords.length}）</Text>
            {historyComparison.average != null && historyComparison.delta != null ? (
              <Tag variant="filled" color={historyComparison.delta >= 0 ? "success" : "default"}>
                较均 {historyComparison.delta >= 0 ? "+" : ""}
                {historyComparison.delta.toFixed(1)}（均 {historyComparison.average.toFixed(1)}）
              </Tag>
            ) : null}
          </div>
          <div className="app-session-feedback-loop__history-list">
            {historyRecords.slice(0, 4).map((rec) => (
              <div key={rec.id} className="app-session-feedback-loop__history-row">
                <span>{new Date(rec.completedAt).toLocaleString()}</span>
                <span>
                  {rec.cycleCount} 轮 · 得分 {rec.finalOverallScore?.toFixed(1) ?? "—"}
                </span>
                <span>{rec.finalSummary}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {habits.length > 0 ? (
        <div className="app-session-feedback-loop__habits">
          <div className="app-session-feedback-loop__habits-head">
            <Text type="secondary" className="app-session-feedback-loop__habits-title">
              沉淀习惯
            </Text>
            {injectHabitsToSystemPrompt ? (
              <Tag variant="filled" color="processing">
                已启用 System Prompt 注入（新会话 spawn 生效）
              </Tag>
            ) : null}
          </div>
          <ul className="app-session-feedback-loop__habits-list">
            {habits.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {completedCycles.length > 0 ? <TrendChart cycles={state.cycles} /> : null}

      <SessionFeedbackConfigPatchPanel
        loop={loop}
        optimizeConfigArtifacts={optimizeConfigArtifacts}
        onDispatchSessionFeedbackLoop={onDispatchSessionFeedbackLoop}
      />

      {state.cycles.length > 0 ? (
        <div className="app-session-feedback-loop__cycles">
          {state.cycles.map((cycle) => (
            <CycleCard key={cycle.cycleIndex} cycle={cycle} pendingPatchIds={pendingPatchIds} />
          ))}
        </div>
      ) : null}

      {state.phase === "completed" && completedCycles.length > 0 ? (
        <div className="app-session-feedback-loop__final">
          <Text type="secondary">
            最终对比
            {state.completionReason === "converged" ? "（指标已收敛，提前结束）" : ""}
          </Text>
          <pre className="app-session-feedback-loop__final-md">
            {formatComparisonMarkdown(completedCycles[completedCycles.length - 1]!.comparison!)}
          </pre>
        </div>
      ) : null}
    </section>
  );
});
