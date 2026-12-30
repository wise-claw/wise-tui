import { TraceContent } from "./TraceContent";
import { ExecutionTracePanel } from "./ExecutionTracePanel";
import { SessionTraceExplorer } from "./SessionTraceExplorer";
import { MODEL_INPUT_SCOPE_LABELS, modelInputSections } from "../../utils/sessionModelInputs";
import { sessionAnalysisTraceSinceMs } from "../../services/sessionAnalysisTranscript";
import {
  Alert,
  Button,
  Collapse,
  Drawer,
  Empty,
  Input,
  Modal,
  Dropdown,
  Segmented,
  Select,
  Space,
  Typography,
  message,
} from "antd";
import {
  CopyOutlined,
  DownloadOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  ToolOutlined,
  GlobalOutlined,
  DatabaseOutlined,
  ApiOutlined,
  DownOutlined,
  RightOutlined,
} from "@ant-design/icons";
import { save } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ClaudeSession } from "../../types";
import type { SessionLinkRecord } from "../../types/sessionLink";
import { useSessionAnalysisTranscript } from "../../hooks/useSessionAnalysisTranscript";
import { getSessionContextMetrics } from "../../services/claudeSessionContext";
import { useFccSessionTraces } from "../../hooks/useFccSessionTraces";
import { useRepositoryUsageBaseline } from "../../hooks/useRepositoryUsageBaseline";
import { useOpencodeGoSessionTraces } from "../../hooks/useOpencodeGoSessionTraces";
import { writeTextFileAbsolute } from "../../services/sessionLink";
import { getLlmProxyStore } from "../../stores/claudeLlmProxyStore";
import { LlmProxyTrafficPanel } from "../ProgressMonitorPanel/LlmProxyTrafficPanel";
import { resolveSessionExecutionEngine } from "../../utils/sessionExecutionEngine";
import {
  SESSION_LINK_FILTER_OPTIONS,
  aggregateSessionLinkRecords,
  deriveTimestampRangeFromTurnMetrics,
  filterSessionLinkRecords,
  filterSessionLinkRecordsByTurnRange,
  filterTurnMetricsByTurnRange,
  type SessionLinkFilterPreset,
  type TurnRange,
} from "../../utils/sessionLinkFilters";
import {
  formatHttpBodyJsonForDisplay,
  formatHttpTraceDetailForDisplay,
} from "../../utils/formatHttpBodyJson";
import { filterLlmProxyRecordsForDisplay } from "../../utils/llmProxyTrafficDisplay";
import { buildSessionLinkPipeline } from "../../utils/sessionLinkPipeline";
import {
  buildSessionLinkExportBundle,
  serializeSessionLinkExportBundle,
  stripSessionLinkDetailsForMetadataExport,
} from "../../utils/sessionLinkExport";
import {
  computeSessionInsights,
  filterJsonlLinesForUsageScan,
  parseJsonlUsageRow,
} from "../../utils/sessionInsights";
import type { SessionDataLinkOpenView } from "../../stores/claudeUsageUiStore";
import { SessionInsightsPanel } from "./SessionInsightsPanel";
import {
  filterSequenceEventsForTurn,
  filterSequenceEventsForTurnRange,
} from "../../utils/claudeSessionTrajectorySequence";
import { ClaudeSessionSequenceDiagram } from "./ClaudeSessionSequenceDiagram";
import "./SessionDataLinkDrawer.css";

const { Text } = Typography;


const LAYER_LABELS: Record<SessionLinkRecord["layer"], string> = {
  input: "用户输入",
  model_input: "模型输入",
  protocol: "协议",
  tool: "工具",
  hook: "Hook",
  skill: "Skill",
  mcp: "MCP",
  subagent: "子代理",
  http: "HTTP",
  fcc_upstream: "FCC 上游",
};

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    return "—";
  }
}

function shouldShowSourceTag(source: string): boolean {
  const s = source.trim();
  return s.length > 0 && s !== "memory" && s !== "message";
}

function formatRecordDetail(detail: string, record: SessionLinkRecord): string {
  if (record.layer === "http" || record.kind === "api_request") {
    return formatHttpTraceDetailForDisplay(detail);
  }
  return formatHttpBodyJsonForDisplay(detail);
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

interface RecordItemProps {
  record: SessionLinkRecord;
}

export function SessionLinkRecordItem({ record }: RecordItemProps) {
  const [expanded, setExpanded] = useState(record.layer === "model_input");
  const [copied, setCopied] = useState(false);
  const [detailMode, setDetailMode] = useState<"content" | "payload" | "raw">("content");
  const copyResetTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyResetTimerRef.current != null) {
        window.clearTimeout(copyResetTimerRef.current);
      }
    },
    [],
  );

  const detailText = detailMode === "raw" ? record.rawJsonlLine ?? ""
    : detailMode === "payload" ? JSON.stringify(record.payload ?? record, null, 2)
    : record.detail ?? (record.payload != null ? JSON.stringify(record.payload, null, 2) : "");
  const hasDetails = Boolean(record.detail || record.payload || record.rawJsonlLine);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(detailText);
      setCopied(true);
      if (copyResetTimerRef.current != null) {
        window.clearTimeout(copyResetTimerRef.current);
      }
      copyResetTimerRef.current = window.setTimeout(() => {
        copyResetTimerRef.current = null;
        setCopied(false);
      }, 2000);
    } catch {
      message.error("复制失败");
    }
  };

  return (
    <li
      className={`app-session-data-link__record app-session-data-link__record--layer-${record.layer} ${
        record.kind === "api_request" && !record.observed
          ? "app-session-data-link__record--inferred"
          : ""
      }`}
    >
      <div className="app-session-data-link__record-node" />
      <div className="app-session-data-link__record-body">
        <div className="app-session-data-link__record-head">
          <span className="app-session-data-link__record-time">
            {formatTime(record.timestampMs)}
          </span>
          <span className="app-session-data-link__layer-dot" />
          <span className="app-session-data-link__layer-text">
            {record.kind === "assistant_text" ? "模型输出" : record.kind === "thinking" ? "推理摘要" : record.kind === "system" ? "系统上下文" : record.kind === "tool_result" ? "工具结果" : LAYER_LABELS[record.layer]}
          </span>
          {record.inputScope ? <span className="app-session-data-link__source-badge">{MODEL_INPUT_SCOPE_LABELS[record.inputScope]}{record.inputTruncated ? " · 已截断" : ""}</span> : null}
          {record.layer === "http" ? (
            <span className={`app-session-data-link__badge app-session-data-link__badge--${record.observed ? "observed" : "inferred"}`}>
              {record.observed ? "已观测" : "推断"}
            </span>
          ) : null}
          {shouldShowSourceTag(record.source) ? (
            <span className="app-session-data-link__source-badge">
              {record.source}
            </span>
          ) : null}

          {hasDetails ? (
            <span
              className={`app-session-data-link__detail-toggle ${expanded ? "expanded" : ""}`}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? "收起" : "详情"}
              {expanded ? <DownOutlined style={{ fontSize: 9, marginLeft: 2 }} /> : <RightOutlined style={{ fontSize: 9, marginLeft: 2 }} />}
            </span>
          ) : null}
        </div>

        <div className="app-session-data-link__record-summary">
          {record.summary}
        </div>

        {expanded ? <div className="app-session-data-link__record-metadata">
          {new Date(record.timestampMs).toISOString()}{record.timestampEstimated ? "（日志无时间戳，沿用邻近记录）" : ""} · {record.kind}
          {record.toolUseId ? ` · 调用 ID：${record.toolUseId}` : ""}
          {record.status ? ` · 状态：${record.status}` : ""}
          {record.refs?.jsonlLineNo ? ` · 日志第 ${record.refs.jsonlLineNo} 行` : ""}
        </div> : null}
        {hasDetails && expanded ? (
          <div className="app-session-data-link__console">
            <div className="app-session-data-link__console-header">
              <div className="app-session-data-link__console-dots">
                <span className="dot dot-red" />
                <span className="dot dot-yellow" />
                <span className="dot dot-green" />
              </div>
              <Segmented size="small" value={detailMode} onChange={value => setDetailMode(value as typeof detailMode)} options={[
                { label: "内容", value: "content" },
                { label: "结构化载荷", value: "payload" },
                ...(record.rawJsonlLine ? [{ label: "原始 JSONL", value: "raw" }] : []),
              ]} />
              <span className="app-session-data-link__console-title">
                {record.layer === "http" || record.kind === "api_request" ? "HTTP TRACE" : "PAYLOAD"}
              </span>
              <span
                className={`app-session-data-link__console-copy ${copied ? "copied" : ""}`}
                onClick={handleCopy}
              >
                {copied ? <CheckOutlined style={{ color: "#10b981", fontSize: 10 }} /> : <CopyOutlined style={{ fontSize: 10 }} />}
                <span className="copy-label">{copied ? "已复制" : "复制"}</span>
              </span>
            </div>
            {detailMode === "content" && record.layer === "model_input" ? <div className="app-session-data-link__model-input">
              {record.inputScope !== "model_request" ? <div className="app-session-data-link__input-notice">
                {record.inputScope === "agent_request" ? "这是客户端发给 Agent 的输入，Agent 还可能追加系统指令、历史和工具定义。" : "这是已记录的可见上下文，未捕获完整模型请求。"}
              </div> : record.inputTruncated ? <div className="app-session-data-link__input-notice">此请求正文已被采集端截断，仅展示实际保留部分。</div> : null}
              {modelInputSections(record).map(section => <section key={section.key}>
                <div className="app-session-data-link__input-section-title">{section.label}</div>
                <TraceContent value={section.text} mode={section.key === "instructions" || section.key === "messages" ? "markdown" : "auto"} />
              </section>)}
            </div> : detailMode === "raw" ? <pre className="app-session-data-link__console-body">{detailText}</pre> : <TraceContent value={detailMode === "payload" ? record.payload ?? record : formatRecordDetail(detailText, record)} mode={detailMode === "content" && ["assistant_text", "thinking", "system", "user_input"].includes(record.kind) ? "markdown" : "auto"} />}
          </div>
        ) : null}
      </div>
    </li>
  );
}

function RawTraceRecordList({ records }: { records: readonly SessionLinkRecord[] }) {
  const [limit, setLimit] = useState(50);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const hasMore = limit < records.length;
  useEffect(() => { setLimit(50); }, [records[0]?.id]);
  useEffect(() => {
    if (!hasMore || !sentinelRef.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setLimit(value => value + 50);
    }, { root: sentinelRef.current.closest(".app-session-data-link__body"), rootMargin: "200px" });
    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [hasMore, limit, records.length]);
  return <>
    <ul className="app-session-data-link__record-list">{records.slice(0, limit).map(record => <SessionLinkRecordItem key={record.id} record={record} />)}</ul>
    {hasMore ? <div className="trace-load-more" ref={sentinelRef}><button type="button" onClick={() => setLimit(value => value + 50)}>继续加载 {Math.min(50, records.length - limit)} 条原始记录</button><small>已显示 {Math.min(limit, records.length)} / {records.length} 条 · 滚动自动加载</small></div> : null}
  </>;
}

interface Props {
  open: boolean;
  onClose: () => void;
  session: ClaudeSession | null;
  initialViewMode?: SessionDataLinkOpenView;
  /** 将 AI 深度解读 prompt 发往主会话（通常关闭抽屉并 execute） */
  onRequestAiAnalysis?: (prompt: string) => void | Promise<void>;
}

export function SessionDataLinkDrawer({
  open,
  onClose,
  session,
  initialViewMode = "trace",
  onRequestAiAnalysis,
}: Props) {
  const [viewMode, setViewMode] = useState<"trace" | "list" | "model_input" | "raw" | "diagram" | "insights">("trace");
  const [searchText, setSearchText] = useState("");
  const [filterPreset, setFilterPreset] = useState<SessionLinkFilterPreset>("all");
  const [headerCopied, setHeaderCopied] = useState(false);
  const [section, setSection] = useState<"analysis" | "proxy">("analysis");
  const headerCopyResetTimerRef = useRef<number | null>(null);
  const [turnDiagramTurn, setTurnDiagramTurn] = useState<number | null>(null);
  /** null = 默认展开最后一轮；[] = 用户已收起全部；非空 = 用户所选轮次 */
  const [activeTurnKeys, setActiveTurnKeys] = useState<string[] | null>(null);
  const [turnRange, setTurnRange] = useState<TurnRange | null>(null);
  const executionEngine = session ? resolveSessionExecutionEngine(session, [], []) : "claude";
  const proxyStore = getLlmProxyStore(executionEngine);
  const subscribeProxy = useCallback((listener: () => void) => open ? proxyStore.subscribe(listener) : () => {}, [open, proxyStore]);
  const proxySnap = useSyncExternalStore(subscribeProxy, proxyStore.getSnapshot, proxyStore.getSnapshot);
  const proxyReady = proxySnap.status?.listening === true && proxySnap.status?.running === true;

  const messages = session?.messages ?? [];
  const repositoryPath = session?.repositoryPath?.trim() ?? "";
  const claudeSessionId = session?.claudeSessionId?.trim() ?? "";
  const { canLoadDisk, lines: jsonlLines, loading: jsonlLoading, error: jsonlError, refresh: refreshTranscript } = useSessionAnalysisTranscript(session, open);
  const repositoryBaseline = useRepositoryUsageBaseline(repositoryPath || null);

  useEffect(() => {
    if (!open) return;
    const releaseRecords = proxyStore.retainRecords();
    const releaseStdoutIngest = proxyStore.retainStdoutIngest();
    void proxyStore.refresh(repositoryPath || undefined);
    return () => {
      releaseStdoutIngest();
      releaseRecords();
    };
  }, [open, repositoryPath, proxyStore]);

  useEffect(() => {
    if (open) {
      setViewMode(initialViewMode);
      return;
    }
    setViewMode("trace");
    setFilterPreset("all");
    setActiveTurnKeys(null);
    setTurnRange(null);
  }, [open, initialViewMode]);

  useEffect(() => {
    setActiveTurnKeys(null);
    setTurnRange(null);
    setTurnDiagramTurn(null);
    setSearchText("");
    setFilterPreset("all");
  }, [session?.id]);

  const traceSinceMs = sessionAnalysisTraceSinceMs(session);
  const { fccAligned, traces: fccTraces, loading: fccLoading } = useFccSessionTraces({
    open,
    sessionHint: claudeSessionId || undefined,
    sinceMs: traceSinceMs,
  });
  const {
    proxyAligned: opencodeAligned,
    traces: opencodeGoTraces,
    loading: opencodeLoading,
  } = useOpencodeGoSessionTraces({
    open,
    sinceMs: traceSinceMs,
  });

  const llmProxyRecords = useMemo(
    () =>
      filterLlmProxyRecordsForDisplay(proxySnap.records.filter(record => traceSinceMs == null || record.timestampMs >= traceSinceMs), {
        hideStreamJsonWhenProxyActive:
          proxySnap.status?.listening === true && proxySnap.status?.running === true,
      }),
    [proxySnap.records, proxySnap.status?.listening, proxySnap.status?.running, traceSinceMs],
  );

  const linkPipeline = useMemo(
    () =>
      buildSessionLinkPipeline({
        messages,
        jsonlLines: jsonlLines ?? undefined,
        llmProxyRecords,
        fccTraces: fccAligned ? fccTraces : undefined,
        opencodeGoProxyTraces: opencodeAligned ? opencodeGoTraces : undefined,
      }),
    [
      messages,
      jsonlLines,
      llmProxyRecords,
      fccAligned,
      fccTraces,
      opencodeAligned,
      opencodeGoTraces,
    ],
  );

  const linkRecords = linkPipeline.records;
  const events = linkPipeline.events;

  const { stats, turnMetrics } = useMemo(
    () => aggregateSessionLinkRecords(linkRecords),
    [linkRecords],
  );

  const jsonlUsageLines = useMemo(
    () => filterJsonlLinesForUsageScan(jsonlLines),
    [jsonlLines],
  );

  const filteredRecords = useMemo(
    () => {
      const records = filterSessionLinkRecords(linkRecords, viewMode === "model_input" ? "model_input" : filterPreset);
      const query = searchText.trim().toLowerCase();
      return query ? records.filter(record => [record.summary, record.detail, record.toolName, record.toolUseId, record.rawJsonlLine].some(value => value?.toLowerCase().includes(query))) : records;
    },
    [linkRecords, filterPreset, searchText, viewMode],
  );

  // ── 轮次区间过滤（仅作用于 diagram / insights 视图） ──────────────────────────
  const diagramEvents = useMemo(
    () =>
      turnRange == null
        ? events
        : filterSequenceEventsForTurnRange(events, turnRange.fromTurn, turnRange.toTurn),
    [events, turnRange],
  );

  const insightsLinkRecords = useMemo(
    () => filterSessionLinkRecordsByTurnRange(linkRecords, turnRange),
    [linkRecords, turnRange],
  );

  const insightsTurnMetrics = useMemo(
    () => filterTurnMetricsByTurnRange(turnMetrics, turnRange),
    [turnMetrics, turnRange],
  );

  const insightsTimestampRange = useMemo(
    () => deriveTimestampRangeFromTurnMetrics(turnMetrics, turnRange),
    [turnMetrics, turnRange],
  );

  const filterByTimestampRange = useCallback(
    <T extends { timestampMs: number }>(rows: readonly T[] | undefined): readonly T[] | undefined => {
      if (!rows) return rows;
      if (!insightsTimestampRange) return rows;
      const { startMs, endMs } = insightsTimestampRange;
      return rows.filter((r) => r.timestampMs >= startMs && r.timestampMs <= endMs);
    },
    [insightsTimestampRange],
  );

  const insightsLlmProxyRecords = useMemo(
    () => filterByTimestampRange(llmProxyRecords) ?? llmProxyRecords,
    [llmProxyRecords, filterByTimestampRange],
  );

  const insightsFccTraces = useMemo(() => {
    if (!fccAligned) return undefined;
    if (!insightsTimestampRange) return fccTraces;
    return fccTraces.filter(
      (t) =>
        t.timestampMs >= insightsTimestampRange.startMs &&
        t.timestampMs <= insightsTimestampRange.endMs,
    );
  }, [fccAligned, fccTraces, insightsTimestampRange]);

  const insightsOpencodeGoTraces = useMemo(() => {
    if (!opencodeAligned) return undefined;
    if (!insightsTimestampRange) return opencodeGoTraces;
    return opencodeGoTraces.filter(
      (t) =>
        t.timestampMs >= insightsTimestampRange.startMs &&
        t.timestampMs <= insightsTimestampRange.endMs,
    );
  }, [opencodeAligned, opencodeGoTraces, insightsTimestampRange]);

  const insightsJsonlUsageLines = useMemo(() => {
    if (!insightsTimestampRange) return jsonlUsageLines;
    const { startMs, endMs } = insightsTimestampRange;
    return jsonlUsageLines.filter((line) => {
      const parsed = parseJsonlUsageRow(line);
      const ts = parsed?.timestampMs;
      if (ts == null) return false;
      return ts >= startMs && ts <= endMs;
    });
  }, [jsonlUsageLines, insightsTimestampRange]);

  const displayInsights = useMemo(() => {
    if (!open || viewMode !== "insights") return null;
    const contextMetrics = session ? getSessionContextMetrics(session) : null;
    return computeSessionInsights({
      linkRecords: insightsLinkRecords,
      turnMetrics: insightsTurnMetrics,
      llmProxyRecords: insightsLlmProxyRecords,
      fccTraces: insightsFccTraces,
      opencodeGoProxyTraces: insightsOpencodeGoTraces,
      jsonlUsageLines: insightsJsonlUsageLines,
      llmProxyListening: proxySnap.status?.listening ?? false,
      contextMetrics,
      repositoryBaseline,
    });
  }, [
    open,
    viewMode,
    insightsLinkRecords,
    insightsTurnMetrics,
    insightsLlmProxyRecords,
    insightsFccTraces,
    insightsOpencodeGoTraces,
    insightsJsonlUsageLines,
    proxySnap.status?.listening,
    session,
    repositoryBaseline,
  ]);

  const buildExportBundle = useCallback(
    (records: readonly SessionLinkRecord[]) => {
      if (!session) return null;
      return buildSessionLinkExportBundle({
        messages,
        jsonlLines: jsonlLines ?? undefined,
        llmProxyRecords,
        fccTraces: fccAligned ? fccTraces : undefined,
        opencodeGoProxyTraces: opencodeAligned ? opencodeGoTraces : undefined,
        wiseTabSessionId: session.id,
        claudeSessionId: session.claudeSessionId,
        repositoryPath: session.repositoryPath,
        records,
      });
    },
    [
      session,
      messages,
      jsonlLines,
      llmProxyRecords,
      fccAligned,
      fccTraces,
      opencodeAligned,
      opencodeGoTraces,
    ],
  );

  const exportBundle = useMemo(
    () => buildExportBundle(linkRecords),
    [buildExportBundle, linkRecords],
  );

  const resolveLinkMetaBundle = useCallback(() => {
    const bundle = buildExportBundle(linkRecords);
    return bundle ? stripSessionLinkDetailsForMetadataExport(bundle) : null;
  }, [buildExportBundle, linkRecords]);

  const handleInsightsAiAnalysis = useCallback(
    async (prompt: string) => {
      if (!onRequestAiAnalysis) return;
      onClose();
      await onRequestAiAnalysis(prompt);
    },
    [onClose, onRequestAiAnalysis],
  );

  const turnDiagramEvents = useMemo(() => {
    if (turnDiagramTurn == null) return [];
    return filterSequenceEventsForTurn(events, turnDiagramTurn);
  }, [events, turnDiagramTurn]);

  const handleJumpTurnFromInsights = useCallback((turn: number) => {
    setViewMode("list");
    setFilterPreset("all");
    setActiveTurnKeys([String(turn)]);
    setTurnRange(null);
  }, []);

  const openTurnDiagram = useCallback((turn: number, e: React.MouseEvent) => {
    e.stopPropagation();
    setTurnDiagramTurn(turn);
  }, []);

  const runExport = useCallback(
    async (metadataOnly: boolean) => {
      if (!exportBundle || !session) return;
      const bundle = metadataOnly
        ? stripSessionLinkDetailsForMetadataExport(exportBundle)
        : exportBundle;
      const text = serializeSessionLinkExportBundle(bundle);
      const sid = session.claudeSessionId?.slice(0, 8) ?? session.id.slice(0, 8);
      const defaultName = `session-link-${sid}-${Date.now()}${metadataOnly ? "-meta" : ""}.json`;
      try {
        const path = await save({
          defaultPath: defaultName,
          filters: [{ name: "JSON", extensions: ["json"] }],
        });
        if (!path) return;
        await writeTextFileAbsolute(path, text);
      } catch (e) {
        message.error(`导出失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [exportBundle, session],
  );

  useEffect(
    () => () => {
      if (headerCopyResetTimerRef.current != null) {
        window.clearTimeout(headerCopyResetTimerRef.current);
      }
    },
    [],
  );

  const handleCopyExport = useCallback(async () => {
    if (!exportBundle) return;
    const text = serializeSessionLinkExportBundle(exportBundle);
    try {
      await navigator.clipboard.writeText(text);
      setHeaderCopied(true);
      if (headerCopyResetTimerRef.current != null) {
        window.clearTimeout(headerCopyResetTimerRef.current);
      }
      headerCopyResetTimerRef.current = window.setTimeout(() => {
        headerCopyResetTimerRef.current = null;
        setHeaderCopied(false);
      }, 2000);
    } catch {
      message.error("复制失败");
    }
  }, [exportBundle]);

  const exportMenuItems = useMemo(
    () => [
      { key: "full", label: "完整导出（全部链路与源快照）", onClick: () => void runExport(false) },
      { key: "meta", label: "仅元数据（无 detail）", onClick: () => void runExport(true) },
    ],
    [runExport],
  );

  const collapseItems = useMemo(() => {
    const byTurn = new Map<number, SessionLinkRecord[]>();
    for (const r of filteredRecords) {
      const list = byTurn.get(r.turnIndex) ?? [];
      list.push(r);
      byTurn.set(r.turnIndex, list);
    }
    return [...byTurn.entries()]
      .sort(([a], [b]) => a - b)
      .map(([turn, recs]) => {
        const metric = turnMetrics.find((m) => m.turnIndex === turn);
        return {
          key: String(turn),
          label: (
            <span className="app-session-data-link__turn-label">
              轮次 {turn}
              {metric ? (
                <Text type="secondary" className="app-session-data-link__turn-meta">
                  {formatDuration(metric.durationMs)} · {recs.length} 条
                  {metric.httpObserved > 0 ? ` · HTTP ${metric.httpObserved}` : ""}
                </Text>
              ) : (
                <Text type="secondary" className="app-session-data-link__turn-meta">
                  {recs.length} 条
                </Text>
              )}
            </span>
          ),
          extra: (
            <Button
              type="link"
              size="small"
              className="app-session-data-link__turn-diagram-btn"
              onClick={(e) => openTurnDiagram(turn, e)}
            >
              时序图
            </Button>
          ),
          children: <RawTraceRecordList records={recs} />,
        };
      });
  }, [filteredRecords, turnMetrics, openTurnDiagram]);

  const resolvedActiveTurnKeys = useMemo(() => {
    if (activeTurnKeys !== null) return activeTurnKeys;
    if (collapseItems.length === 0) return [];
    return [collapseItems[collapseItems.length - 1]!.key];
  }, [activeTurnKeys, collapseItems]);

  const diskStatusLine = useMemo(() => {
    if (!canLoadDisk) return null;
    if (jsonlLoading) return "JSONL 合并中…";
    if (jsonlError) return `JSONL 失败：${jsonlError}`;
    if (jsonlLines) return `JSONL ${jsonlLines.length} 行`;
    return null;
  }, [canLoadDisk, jsonlLoading, jsonlError, jsonlLines]);

  const showFccHint =
    fccAligned &&
    !opencodeAligned &&
    stats.httpInferred > 0 &&
    stats.httpObserved === 0 &&
    fccTraces.length === 0 &&
    !fccLoading;

  const showOpencodeHint =
    opencodeAligned &&
    stats.httpInferred > 0 &&
    stats.httpObserved === 0 &&
    opencodeGoTraces.length === 0 &&
    !opencodeLoading;

  return (
    <Drawer
      rootClassName="app-session-link-drawer-root"
      title={
        session ? (
          <div className="app-session-link-drawer__title">
            <span className="title-dot" />
            <span className="title-text">全链路分析</span>
            <span className="title-divider">·</span>
            <span className="title-session-label">当前会话</span>
            <span className="title-session-name" title={`${session.repositoryName} · ${session.id}`}>({session.threadName?.trim() || session.repositoryName.trim() || "未命名"})</span>
          </div>
        ) : (
          "全链路分析"
        )
      }
      placement="right"
      size="min(1560px, calc(100vw - 32px))"
      destroyOnHidden
      open={open}
      onClose={onClose}
      extra={section === "analysis" ? (
        <Space size={8} wrap>
          <Button
            title={headerCopied ? "已复制" : "复制 JSON"}
            size="small"
            className={`app-session-link-header-btn app-session-link-header-btn--copy ${headerCopied ? "copied" : ""}`}
            icon={headerCopied ? <CheckOutlined style={{ color: "#10b981" }} /> : <CopyOutlined />}
            disabled={!exportBundle}
            onClick={() => void handleCopyExport()}
          >
            {headerCopied ? "已复制" : "复制 JSON"}
          </Button>
          <Dropdown menu={{ items: exportMenuItems }} disabled={!exportBundle}>
            <Button
              title="导出"
              size="small"
              type="primary"
              className="app-session-link-header-btn app-session-link-header-btn--export"
              icon={<DownloadOutlined />}
              disabled={!exportBundle}
            >
              导出
            </Button>
          </Dropdown>
        </Space>
      ) : null}
      styles={{ body: { padding: 0, display: "flex", flexDirection: "column", height: "100%" } }}
    >
      <div className="app-session-data-link">
        {!session ? (
          <Empty className="app-session-data-link__empty" description="请先打开一个会话" />
        ) : (
          <>
            <div className="app-session-link-proxy-nav">
              <Segmented
                aria-label="开发者工具与代理设置"
                value={section}
                options={[
                  { label: "开发者工具 · 执行轨迹", value: "analysis" },
                  { label: proxyReady ? "LLM 代理（运行中）" : "LLM 代理", value: "proxy" },
                ]}
                onChange={(value) => setSection(value as "analysis" | "proxy")}
              />
            </div>
            {section === "proxy" ? (
              <div className="app-session-link-proxy-panel">
                <LlmProxyTrafficPanel executionEngine={executionEngine} repositoryPath={repositoryPath} />
              </div>
            ) : <>
            {jsonlError && <Alert type="warning" showIcon title="会话日志加载失败，当前展示内存中的记录" description={jsonlError} action={<Button size="small" onClick={refreshTranscript}>重试</Button>} />}
            <div className="app-session-data-link__toolbar">
              <div className="app-session-data-link__toolbar-left">
                <Segmented
                  size="small"
                  value={viewMode}
                  onChange={(v) => setViewMode(v as "trace" | "list" | "model_input" | "raw" | "diagram" | "insights")}
                  options={[
                    { label: "执行轨迹", value: "trace" },
                    { label: "执行链路", value: "list" },
                    { label: "模型输入", value: "model_input" },
                    { label: "原始记录", value: "raw" },
                    { label: "序列图", value: "diagram" },
                    { label: "洞察", value: "insights" },
                  ]}
                />
                {viewMode === "list" || viewMode === "raw" ? (
                  <Select
                    size="small"
                    className="app-session-data-link__filter"
                    value={filterPreset}
                    onChange={setFilterPreset}
                    options={SESSION_LINK_FILTER_OPTIONS}
                    aria-label="链路过滤"
                  />
                ) : viewMode === "trace" || viewMode === "model_input" ? null : (
                  <TurnRangeFilter
                    turnMetrics={turnMetrics}
                    value={turnRange}
                    onChange={setTurnRange}
                  />
                )}
              </div>

              {viewMode === "list" || viewMode === "model_input" || viewMode === "raw" ? <Input.Search size="small" allowClear placeholder="搜索内容、Skill、MCP、调用 ID 或原始载荷" aria-label="搜索链路" value={searchText} onChange={e => setSearchText(e.target.value)} style={{ flex: "1 1 240px", maxWidth: 420, minWidth: 200, marginLeft: "auto" }} /> : null}
              <div className="app-session-data-link__stats-bar" style={viewMode === "trace" || viewMode === "list" || viewMode === "model_input" ? { display: "none" } : undefined}>
              <div className="app-session-data-link__stat-item">
                <ClockCircleOutlined className="stat-icon stat-icon--turns" />
                <span className="stat-label">轮次</span>
                <span className="stat-num">{stats.turns}</span>
              </div>
              <div className="app-session-data-link__stat-divider" />
              <div className="app-session-data-link__stat-item">
                <ToolOutlined className="stat-icon stat-icon--tools" />
                <span className="stat-label">工具</span>
                <span className="stat-num">{stats.tools}</span>
              </div>
              <div className="app-session-data-link__stat-divider" />
              <div className="app-session-data-link__stat-item">
                <GlobalOutlined className="stat-icon stat-icon--http" />
                <span className="stat-label">HTTP/推断</span>
                <span className="stat-num">
                  {stats.httpObserved}
                  {stats.httpInferred > 0 ? <span className="stat-num-sub">/{stats.httpInferred}</span> : null}
                </span>
              </div>
              {llmProxyRecords.length > 0 ? (
                <>
                  <div className="app-session-data-link__stat-divider" />
                  <div className="app-session-data-link__stat-item">
                    <ApiOutlined className="stat-icon stat-icon--proxy" />
                    <span className="stat-label">代理</span>
                    <span className="stat-num">{llmProxyRecords.length}</span>
                  </div>
                </>
              ) : null}
              {opencodeAligned && (opencodeGoTraces.length > 0 || opencodeLoading) ? (
                <>
                  <div className="app-session-data-link__stat-divider" />
                  <div className="app-session-data-link__stat-item">
                    <ApiOutlined className="stat-icon stat-icon--proxy" />
                    <span className="stat-label">OpenCode</span>
                    <span className="stat-num">
                      {opencodeLoading ? "..." : opencodeGoTraces.length}
                    </span>
                  </div>
                </>
              ) : null}
              {fccAligned && (fccTraces.length > 0 || fccLoading) ? (
                <>
                  <div className="app-session-data-link__stat-divider" />
                  <div className="app-session-data-link__stat-item">
                    <DatabaseOutlined className="stat-icon stat-icon--fcc" />
                    <span className="stat-label">FCC</span>
                    <span className="stat-num">{fccLoading ? "..." : fccTraces.length}</span>
                  </div>
                </>
              ) : null}
              {diskStatusLine ? (
                <>
                  <div className="app-session-data-link__stat-divider" />
                  <div className="app-session-data-link__stat-item">
                    <DatabaseOutlined className="stat-icon stat-icon--disk" />
                    <span className="stat-label">JSONL行</span>
                    <span className="stat-num">{jsonlLines ? jsonlLines.length : "..."}</span>
                  </div>
                </>
              ) : null}
              </div>
            </div>

            <div className="app-session-data-link__coverage" hidden={viewMode === "trace" || viewMode === "list" || viewMode === "model_input"}>
              已采集 {linkRecords.length} 条记录 · Skill {linkRecords.filter(r => r.layer === "skill").length} · MCP {linkRecords.filter(r => r.layer === "mcp").length} · 模型输入 {linkRecords.filter(r => r.layer === "model_input").length} · 模型输出 {linkRecords.filter(r => r.kind === "assistant_text").length}
              <br />
              {jsonlLoading ? "正在读取会话原始日志…" : jsonlLines?.length ? "已读取可用的完整日志文件；详情包含完整载荷及原始 JSONL。" : "当前仅有内存记录，尚无磁盘日志。"}
              {linkRecords.some(r => r.summary.includes("wise_trace_gap")) ? " 原始协议采集存在缺口，请展开错误记录查看原因。" : ""}
              {stats.httpObserved === 0 ? " 尚未采集到模型 HTTP 请求正文；推断节点不能还原模型的完整输入。" : " HTTP 正文以代理实际保留的内容为准，预览可能截断。"}
            </div>

            {showOpencodeHint ? (
              <Alert
                className="app-session-data-link__alert app-session-data-link__alert--compact"
                type="info"
                showIcon
                message={
                  <span className="app-session-data-link__alert-line">
                    <span className="app-session-data-link__alert-title">OpenCode Go 代理：HTTP 未观测</span>
                    <span className="app-session-data-link__alert-detail">
                      确认代理已运行且会话内有模型请求；顶栏 OpenCode「流量」Tab 可看 trace。
                    </span>
                  </span>
                }
              />
            ) : null}
            {showFccHint ? (
              <Alert
                className="app-session-data-link__alert app-session-data-link__alert--compact"
                type="info"
                showIcon
                message={
                  <span className="app-session-data-link__alert-line">
                    <span className="app-session-data-link__alert-title">FCC 直连：HTTP 未观测</span>
                    <span className="app-session-data-link__alert-detail">
                      开启 FCC 后查看 server.log trace，或临时用 LLM 代理中转。
                    </span>
                  </span>
                }
              />
            ) : null}

            {session.diskTranscriptPartial && canLoadDisk && !jsonlLines?.length ? (
              <Alert
                className="app-session-data-link__alert"
                type="warning"
                showIcon
                message="磁盘消息可能仅为尾部子集"
              />
            ) : null}

            {!canLoadDisk ? (
              <div className="app-session-data-link__stats-fallback">
                <Text type="secondary">无会话 ID，仅内存消息</Text>
              </div>
            ) : null}

            <div className="app-session-data-link__body">
              {viewMode === "insights" ? (
                displayInsights ? (
                  <SessionInsightsPanel
                    insights={displayInsights}
                    sessionLabel={session.repositoryName.trim() || undefined}
                    claudeSessionId={session.claudeSessionId}
                    resolveLinkMetaBundle={resolveLinkMetaBundle}
                    repositoryPath={session.repositoryPath}
                    onJumpTurn={handleJumpTurnFromInsights}
                    onRequestAiAnalysis={onRequestAiAnalysis ? handleInsightsAiAnalysis : undefined}
                  />
                ) : (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="正在计算洞察…" />
                )
              ) : viewMode === "trace" ? (
                <ExecutionTracePanel
                  key={session.id}
                  records={linkRecords}
                  externalSearchText={searchText}
                  onOpenProxySettings={() => setSection("proxy")}
                />
              ) : viewMode === "list" || viewMode === "model_input" ? (
                <SessionTraceExplorer
                  key={session.id}
                  records={linkRecords}
                  searchText={searchText}
                  filterPreset={filterPreset}
                  modelInputOnly={viewMode === "model_input"}
                  preferredTurn={activeTurnKeys?.length === 1 ? Number(activeTurnKeys[0]) : undefined}
                  onOpenTurnDiagram={turn => setTurnDiagramTurn(turn)}
                  onOpenProxySettings={() => setSection("proxy")}
                />
              ) : viewMode === "raw" ? (
                filteredRecords.length === 0 ? (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无链路记录" />
                ) : (
                  <Collapse
                    size="small"
                    className="app-session-data-link__collapse"
                    items={collapseItems}
                    activeKey={resolvedActiveTurnKeys}
                    onChange={(keys) => setActiveTurnKeys(Array.isArray(keys) ? keys.map(String) : [String(keys)])}
                  />
                )
              ) : events.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无序列事件" />
              ) : diagramEvents.length === 0 ? (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="所选轮次无序列事件"
                />
              ) : (
                <ClaudeSessionSequenceDiagram events={diagramEvents} markInferredHttp />
              )}
            </div>
            </>}
          </>
        )}
      </div>

      <Modal
        title={turnDiagramTurn != null ? `轮次 ${turnDiagramTurn} · 时序图` : "时序图"}
        open={turnDiagramTurn != null}
        onCancel={() => setTurnDiagramTurn(null)}
        footer={null}
        width={920}
        destroyOnHidden
        className="app-session-data-link-turn-diagram-modal"
        styles={{ body: { padding: 0 } }}
      >
        {turnDiagramEvents.length === 0 ? (
          <Empty
            className="app-session-data-link-turn-diagram-modal__empty"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="该轮次暂无序列事件"
          />
        ) : (
          <ClaudeSessionSequenceDiagram events={turnDiagramEvents} markInferredHttp />
        )}
      </Modal>
    </Drawer>
  );
}

interface TurnRangeFilterProps {
  turnMetrics: readonly { turnIndex: number }[];
  value: TurnRange | null;
  onChange: (next: TurnRange | null) => void;
}

const TURN_RANGE_CUSTOM_VALUE = "__range";
const TURN_RANGE_ALL_VALUE = "__all";

function TurnRangeFilter({ turnMetrics, value, onChange }: TurnRangeFilterProps) {
  const totalTurns = turnMetrics.length;
  const sortedTurns = useMemo(
    () => [...turnMetrics].map((m) => m.turnIndex).sort((a, b) => a - b),
    [turnMetrics],
  );
  const minTurn = sortedTurns[0] ?? 1;
  const maxTurn = sortedTurns[sortedTurns.length - 1] ?? minTurn;

  const customMode = value != null && value.fromTurn !== value.toTurn;

  const presetValue = value == null
    ? TURN_RANGE_ALL_VALUE
    : customMode
      ? TURN_RANGE_CUSTOM_VALUE
      : `:${value.fromTurn}`;

  const presetOptions = useMemo(() => {
    const opts: { label: string; value: string }[] = [
      { label: `全部（${totalTurns} 轮）`, value: TURN_RANGE_ALL_VALUE },
    ];
    for (const turn of sortedTurns) {
      opts.push({ label: `第 ${turn} 轮`, value: `:${turn}` });
    }
    opts.push({ label: "自定义区间…", value: TURN_RANGE_CUSTOM_VALUE });
    return opts;
  }, [sortedTurns, totalTurns]);

  const turnOptions = useMemo(
    () => sortedTurns.map((t) => ({ label: `第 ${t} 轮`, value: t })),
    [sortedTurns],
  );

  const handlePresetChange = useCallback(
    (raw: string) => {
      if (raw === TURN_RANGE_ALL_VALUE) {
        onChange(null);
        return;
      }
      if (raw === TURN_RANGE_CUSTOM_VALUE) {
        // 进入自定义模式：默认覆盖最小到最大
        if (sortedTurns.length === 0) {
          onChange(null);
          return;
        }
        if (sortedTurns.length === 1) {
          onChange({ fromTurn: minTurn, toTurn: maxTurn });
          return;
        }
        // 默认 [min, max] 表示「全部，但用户可调」
        onChange({ fromTurn: minTurn, toTurn: maxTurn });
        return;
      }
      const turn = Number(raw.slice(1));
      if (!Number.isFinite(turn) || turn < 1) {
        onChange(null);
        return;
      }
      onChange({ fromTurn: turn, toTurn: turn });
    },
    [onChange, sortedTurns.length, minTurn, maxTurn],
  );

  const handleFromChange = useCallback(
    (next: number) => {
      const current = value ?? { fromTurn: minTurn, toTurn: maxTurn };
      const from = next;
      const to = Math.max(from, current.toTurn);
      onChange({ fromTurn: from, toTurn: to });
    },
    [onChange, value, minTurn, maxTurn],
  );

  const handleToChange = useCallback(
    (next: number) => {
      const current = value ?? { fromTurn: minTurn, toTurn: maxTurn };
      const to = next;
      const from = Math.min(current.fromTurn, to);
      onChange({ fromTurn: from, toTurn: to });
    },
    [onChange, value, minTurn, maxTurn],
  );

  if (totalTurns === 0) {
    return null;
  }

  return (
    <Space size={4} wrap>
      <Select
        size="small"
        className="app-session-data-link__filter"
        style={{ minWidth: 140 }}
        value={presetValue}
        onChange={handlePresetChange}
        options={presetOptions}
        aria-label="轮次过滤"
      />
      {customMode ? (
        <>
          <Select
            size="small"
            style={{ minWidth: 96 }}
            value={value?.fromTurn ?? minTurn}
            onChange={handleFromChange}
            options={turnOptions}
            aria-label="起始轮次"
          />
          <span style={{ color: "var(--ant-color-text-tertiary, rgba(0,0,0,0.45))" }}>~</span>
          <Select
            size="small"
            style={{ minWidth: 96 }}
            value={value?.toTurn ?? maxTurn}
            onChange={handleToChange}
            options={turnOptions}
            aria-label="结束轮次"
          />
          <Button size="small" type="text" onClick={() => onChange(null)}>
            清除
          </Button>
        </>
      ) : null}
    </Space>
  );
}
