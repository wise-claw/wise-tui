import { normalizeMarkdownCodeLanguage } from "../../utils/markdownCodeHighlight";
import { TraceContent } from "./TraceContent";
import type { TraceContentMode } from "../../utils/traceContentFormat";
import { parseHttpTraceDetailSections } from "../../utils/formatHttpBodyJson";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ApiOutlined,
  ArrowRightOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CodeOutlined,
  CopyOutlined,
  DownOutlined,
  FileTextOutlined,
  InfoCircleOutlined,
  LoadingOutlined,
  MessageOutlined,
  NodeIndexOutlined,
  ThunderboltOutlined,
  ToolOutlined,
  UpOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import type { ReactNode } from "react";
import type { SessionLinkRecord } from "../../types/sessionLink";
import { filterSessionLinkRecords, type SessionLinkFilterPreset } from "../../utils/sessionLinkFilters";
import { MODEL_INPUT_SCOPE_LABELS, modelInputSections } from "../../utils/sessionModelInputs";
import {
  asTraceObject,
  buildSessionTraceTurns,
  TRACE_KIND_LABELS,
  TRACE_STATUS_LABELS,
  traceDuration,
  traceTime,
  type SessionTraceNode,
  type TraceNodeKind,
} from "../../utils/sessionTracePresentation";
import "./SessionTraceExplorer.css";

const BATCH_SIZE = 50;
const SLOW_STEP_DELTA_MS = 2000;

const ICONS: Record<TraceNodeKind, ReactNode> = {
  input: <MessageOutlined />,
  model_input: <ApiOutlined />,
  model_output: <MessageOutlined />,
  reasoning: <ThunderboltOutlined />,
  tool: <CodeOutlined />,
  skill: <FileTextOutlined />,
  mcp: <ApiOutlined />,
  subagent: <NodeIndexOutlined />,
  http: <ApiOutlined />,
  context: <FileTextOutlined />,
  runtime: <CodeOutlined />,
};

const SOURCES: Record<string, string> = {
  memory: "会话内存",
  jsonl: "原始会话日志",
  inferred: "推断记录",
  llm_proxy: "模型代理",
  fcc_trace: "FCC 记录",
  opencode_go_proxy: "OpenCode 代理",
};

const STAGES = [
  { id: "all", label: "全部步骤" },
  { id: "input", label: "输入与上下文" },
  { id: "model", label: "模型处理" },
  { id: "tool", label: "工具与集成" },
  { id: "runtime", label: "运行时协议" },
] as const;

type Stage = (typeof STAGES)[number]["id"];

interface ChainFlowSegment {
  id: string;
  label: string;
  stage: Stage;
  count: number;
  status: "ok" | "warn" | "error" | "idle";
}

function inStage(node: SessionTraceNode, stage: Stage): boolean {
  if (stage === "all") return node.kind !== "runtime";
  if (stage === "input") return ["input", "model_input", "context"].includes(node.kind);
  if (stage === "model") return ["model_input", "model_output", "reasoning", "http"].includes(node.kind);
  if (stage === "tool") return ["tool", "skill", "mcp", "subagent"].includes(node.kind);
  return node.kind === "runtime";
}

function stageLabelOfKind(kind: TraceNodeKind): string {
  if (["input", "model_input", "context"].includes(kind)) return "输入与上下文";
  if (["model_output", "reasoning", "http"].includes(kind)) return "模型处理";
  if (["tool", "skill", "mcp", "subagent"].includes(kind)) return "工具与集成";
  return "运行时协议";
}

function pretty(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "";
}

function formatDeltaMs(ms: number | null): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 50) return null;
  if (ms < 1000) return `+${Math.round(ms)}ms`;
  if (ms < 60_000) return `+${(ms / 1000).toFixed(1)}s`;
  return `+${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

function Status({ node }: { node: SessionTraceNode }) {
  return (
    <span className={`trace-status trace-status--${node.status}`}>
      {node.status === "error" ? (
        <WarningOutlined />
      ) : node.status === "running" ? (
        <LoadingOutlined />
      ) : node.status === "completed" ? (
        <CheckCircleOutlined />
      ) : (
        <ClockCircleOutlined />
      )}
      {TRACE_STATUS_LABELS[node.status]}
    </span>
  );
}

function ContentBlock({
  title,
  children,
  mode,
  language,
}: {
  title: string;
  children: string;
  mode?: TraceContentMode;
  language?: string;
}) {
  return (
    <section className="trace-inspector__section">
      <h4>{title}</h4>
      <TraceContent value={children} mode={mode} language={language} />
    </section>
  );
}

function InputSummary({ record }: { record: SessionLinkRecord }) {
  const body = asTraceObject(record.payload);
  const messages = body.messages ?? body.input ?? body.contents ?? body.content;
  return (
    <div className="trace-input-summary">
      {typeof body.model === "string" ? (
        <span>
          <ApiOutlined />
          {body.model}
        </span>
      ) : null}
      {Array.isArray(messages) ? (
        <span>
          <MessageOutlined />
          {messages.length} 条消息 / 输入
        </span>
      ) : null}
      {Array.isArray(body.tools) ? (
        <span>
          <ToolOutlined />
          {body.tools.length} 个工具定义
        </span>
      ) : null}
      {["system", "instructions", "base_instructions", "baseInstructions", "developerInstructions"].some(
        (field) => body[field] !== undefined,
      ) ? (
        <span>
          <FileTextOutlined />
          系统指令已记录
        </span>
      ) : null}
      {record.inputScope !== "model_request" ? (
        <span className="trace-input-summary__partial">
          <InfoCircleOutlined />
          可见上下文 · 非完整模型请求
        </span>
      ) : null}
      {record.inputTruncated ? (
        <span className="trace-input-summary__partial">正文已截断</span>
      ) : null}
    </div>
  );
}

function TraceInspector({
  node,
  stepIndex,
  totalSteps,
  turnStartMs,
  deltaFromPrevMs,
  onNavigate,
  onOpenProxySettings,
}: {
  node: SessionTraceNode;
  stepIndex: number;
  totalSteps: number;
  turnStartMs: number;
  deltaFromPrevMs: number | null;
  onNavigate?: (delta: -1 | 1) => void;
  onOpenProxySettings?: () => void;
}) {
  const [tab, setTab] = useState<"content" | "sources" | "raw">("content");
  const [rawFormat, setRawFormat] = useState<"pretty" | "tree" | "verbatim">("pretty");
  const [sourceIndex, setSourceIndex] = useState(0);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const record = node.records[sourceIndex] ?? node.records[0]!;
  const main = node.records.find((r) => r.kind !== "tool_result") ?? record;
  const raw = record.rawJsonlLine ?? pretty(record.payload ?? record);
  const parsedRaw = useMemo(() => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }, [raw]);
  const formattedRawJson = useMemo(
    () => (parsedRaw !== null ? JSON.stringify(parsedRaw, null, 2) : raw),
    [parsedRaw, raw],
  );
  const filePath = asTraceObject(node.input).file_path ?? asTraceObject(node.input).path;
  const outputLanguage =
    /(?:^|[._])(?:read|read_file|readfile)$/i.test(node.title) && typeof filePath === "string"
      ? normalizeMarkdownCodeLanguage(filePath.split(".").pop() ?? "")
      : "";

  const offsetFromTurnStart =
    turnStartMs > 0 && node.startMs >= turnStartMs ? node.startMs - turnStartMs : null;

  const copy = async () => {
    const value =
      tab === "raw"
        ? raw
        : tab === "sources"
          ? pretty(node.records)
          : node.input !== undefined
            ? `输入参数:\n${pretty(node.input)}\n\n返回结果:\n${node.output ?? "尚无已记录的返回结果"}`
            : main.detail ?? pretty(main.payload);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setCopyFailed(false);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopyFailed(true);
    }
  };

  return (
    <aside className="trace-inspector" aria-label="节点详情">
      <header className="trace-inspector__header">
        <span className={`trace-kind-icon trace-kind-icon--${node.kind}`}>{ICONS[node.kind]}</span>
        <div>
          {node.title !== TRACE_KIND_LABELS[node.kind] ? (
            <span className="trace-eyebrow">{TRACE_KIND_LABELS[node.kind]}</span>
          ) : null}
          <h3>{node.title}</h3>
        </div>
        {onNavigate && totalSteps > 1 ? (
          <div className="trace-inspector__nav" aria-label="切换步骤">
            <span className="trace-inspector__step-counter">
              {stepIndex + 1}/{totalSteps}
            </span>
            <button
              type="button"
              className="trace-icon-button"
              disabled={stepIndex <= 0}
              onClick={() => onNavigate(-1)}
              title="上一步"
              aria-label="上一步"
            >
              <UpOutlined />
            </button>
            <button
              type="button"
              className="trace-icon-button"
              disabled={stepIndex >= totalSteps - 1}
              onClick={() => onNavigate(1)}
              title="下一步"
              aria-label="下一步"
            >
              <DownOutlined />
            </button>
          </div>
        ) : null}
        <button
          type="button"
          className="trace-icon-button"
          onClick={() => void copy()}
          title="复制节点内容"
          aria-label="复制节点内容"
        >
          {copied ? <CheckCircleOutlined /> : <CopyOutlined />}
        </button>
      </header>
      {copyFailed ? (
        <p role="status" className="trace-notice">
          复制失败，请重试。
        </p>
      ) : null}
      <div className="trace-inspector__meta">
        <Status node={node} />
        <span>{traceTime(node.startMs)}</span>
        {node.durationMs != null ? <span>耗时 {traceDuration(node.durationMs)}</span> : null}
        {formatDeltaMs(deltaFromPrevMs) ? (
          <span
            className={
              deltaFromPrevMs != null && deltaFromPrevMs >= SLOW_STEP_DELTA_MS
                ? "trace-delta--slow"
                : ""
            }
          >
            距上步 {formatDeltaMs(deltaFromPrevMs)}
          </span>
        ) : null}
      </div>
      <nav className="trace-detail-tabs" aria-label="详情类型">
        {(
          [
            ["content", "完整内容"],
            ["sources", `来源记录 ${node.records.length}`],
            ["raw", "原始数据"],
          ] as const
        ).map(([id, label]) => (
          <button
            type="button"
            key={id}
            aria-pressed={tab === id}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>
      <div className="trace-inspector__scroll">
        {tab === "content" ? (
          <>
            {main.layer === "model_input" ? (
              <>
                <div
                  className={`trace-notice ${
                    main.inputScope === "model_request" && !main.inputTruncated
                      ? "trace-notice--observed"
                      : ""
                  }`}
                >
                  <InfoCircleOutlined />
                  <div>
                    <strong>
                      {main.inputScope === "visible_context"
                        ? "可见输入 · 完整请求未捕获"
                        : main.inputScope
                          ? MODEL_INPUT_SCOPE_LABELS[main.inputScope]
                          : "模型输入"}
                    </strong>
                    <p>
                      {main.inputTruncated
                        ? "采集正文已截断，以下仅展示实际保留内容。"
                        : main.inputScope === "model_request"
                          ? "来自实际捕获的请求正文。"
                          : "已记录的输入，不代表提供商收到的完整模型请求。"}
                    </p>
                    {main.inputScope !== "model_request" && onOpenProxySettings ? (
                      <button
                        type="button"
                        className="trace-notice__action"
                        onClick={onOpenProxySettings}
                      >
                        前往 LLM 代理检查请求捕获 →
                      </button>
                    ) : null}
                  </div>
                </div>
                {modelInputSections(main).map((section) => (
                  <ContentBlock
                    key={section.key}
                    title={section.label}
                    mode={
                      section.key === "instructions" || section.key === "messages"
                        ? "markdown"
                        : "auto"
                    }
                  >
                    {section.text}
                  </ContentBlock>
                ))}
              </>
            ) : node.input !== undefined || main.toolUseId ? (
              <>
                <ContentBlock title="输入参数">
                  {node.input !== undefined
                    ? pretty(node.input)
                    : "此记录未包含调用参数；可在来源记录中核对。"}
                </ContentBlock>
                <ContentBlock
                  title={node.status === "error" ? "返回结果与错误" : "返回结果"}
                  language={outputLanguage && outputLanguage !== "json" ? outputLanguage : undefined}
                >
                  {node.output ?? "尚无已记录的返回结果。"}
                </ContentBlock>
              </>
            ) : node.kind === "http" ? (
              <>
                {node.status === "inferred" && onOpenProxySettings ? (
                  <div className="trace-notice">
                    <InfoCircleOutlined />
                    <div>
                      <strong>推断的模型请求（未捕获 HTTP 正文）</strong>
                      <p>仅根据会话日志推算请求时点；开启 LLM 代理后可采集完整请求头与正文。</p>
                      <button
                        type="button"
                        className="trace-notice__action"
                        onClick={onOpenProxySettings}
                      >
                        前往 LLM 代理开启正文捕获 →
                      </button>
                    </div>
                  </div>
                ) : null}
                {parseHttpTraceDetailSections(main.detail ?? main.summary).map((section, index) => (
                  <ContentBlock
                    key={index}
                    title={
                      {
                        meta: "请求信息",
                        request: "请求正文",
                        response: "响应正文",
                        upstream: "上游内容",
                      }[section.kind]
                    }
                  >
                    {section.content}
                  </ContentBlock>
                ))}
              </>
            ) : (
              <ContentBlock
                title={TRACE_KIND_LABELS[node.kind]}
                mode={
                  ["input", "model_output", "reasoning", "context"].includes(node.kind)
                    ? "markdown"
                    : "auto"
                }
              >
                {main.detail ?? pretty(main.payload) ?? main.summary}
              </ContentBlock>
            )}
            <section className="trace-inspector__facts">
              <h4>关联信息</h4>
              <dl>
                <dt>轮次</dt>
                <dd>第 {node.turnIndex} 轮</dd>
                <dt>所属阶段</dt>
                <dd>{stageLabelOfKind(node.kind)}</dd>
                <dt>来源</dt>
                <dd>
                  {[...new Set(node.records.map((r) => SOURCES[r.source] ?? r.source))].join("、")}
                </dd>
                {offsetFromTurnStart != null ? (
                  <>
                    <dt>相对起点</dt>
                    <dd>+{traceDuration(offsetFromTurnStart)}</dd>
                  </>
                ) : null}
                {main.toolUseId ? (
                  <>
                    <dt>调用 ID</dt>
                    <dd>{main.toolUseId}</dd>
                  </>
                ) : null}
                {main.httpTraceId ? (
                  <>
                    <dt>请求 ID</dt>
                    <dd>{main.httpTraceId}</dd>
                  </>
                ) : null}
                <dt>原始记录</dt>
                <dd>{node.records.length} 条</dd>
                <dt>计时依据</dt>
                <dd>
                  {node.durationMs != null ? "调用与返回记录的时间差" : "未记录独立起止时间"}
                  {node.records.some((r) => r.timestampEstimated) ? "；部分记录沿用邻近时间" : ""}
                </dd>
              </dl>
            </section>
          </>
        ) : tab === "sources" ? (
          <div className="trace-source-list">
            {node.records.map((entry, index) => (
              <button
                type="button"
                key={entry.id}
                onClick={() => {
                  setSourceIndex(index);
                  setTab("raw");
                }}
              >
                <span>{traceTime(entry.timestampMs)}</span>
                <strong>{entry.kind}</strong>
                <p>{entry.summary}</p>
                <small>
                  {SOURCES[entry.source] ?? entry.source}
                  {entry.refs?.jsonlLineNo ? ` · 日志第 ${entry.refs.jsonlLineNo} 行` : ""}
                </small>
              </button>
            ))}
          </div>
        ) : (
          <>
            <label className="trace-source-picker">
              查看原始记录
              <select
                aria-label="选择原始记录"
                value={sourceIndex}
                onChange={(event) => setSourceIndex(Number(event.target.value))}
              >
                {node.records.map((entry, index) => (
                  <option key={entry.id} value={index}>
                    {index + 1}. {entry.kind} · {traceTime(entry.timestampMs)}
                  </option>
                ))}
              </select>
            </label>
            <div className="trace-raw-toolbar" role="group" aria-label="原始数据展示格式">
              <span className="trace-raw-toolbar__title">
                {record.rawJsonlLine ? "原始 JSONL" : "结构化原始载荷"}
              </span>
              <div className="trace-raw-toolbar__modes">
                {(
                  [
                    ["pretty", "格式化 JSON"],
                    ["tree", "结构化树"],
                    ["verbatim", "原文"],
                  ] as const
                ).map(([modeKey, label]) => (
                  <button
                    key={modeKey}
                    type="button"
                    aria-pressed={rawFormat === modeKey}
                    onClick={() => setRawFormat(modeKey)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {rawFormat === "pretty" ? (
              <TraceContent value={formattedRawJson} mode="json" language="json" />
            ) : rawFormat === "tree" ? (
              <TraceContent value={parsedRaw ?? raw} mode="auto" />
            ) : (
              <TraceContent value={raw} mode="raw" />
            )}
          </>
        )}
      </div>
    </aside>
  );
}

export interface SessionTraceExplorerProps {
  records: readonly SessionLinkRecord[];
  searchText?: string;
  filterPreset?: SessionLinkFilterPreset;
  modelInputOnly?: boolean;
  preferredTurn?: number;
  onOpenTurnDiagram?: (turn: number) => void;
  onOpenProxySettings?: () => void;
}

export function SessionTraceExplorer({
  records,
  searchText = "",
  filterPreset = "all",
  modelInputOnly = false,
  preferredTurn,
  onOpenTurnDiagram,
  onOpenProxySettings,
}: SessionTraceExplorerProps) {
  const turns = useMemo(() => buildSessionTraceTurns(records), [records]);
  const [turnIndex, setTurnIndex] = useState<number | null>(null);
  const [stage, setStage] = useState<Stage>("all");
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [limit, setLimit] = useState(BATCH_SIZE);

  useEffect(() => {
    setStage("all");
    setErrorsOnly(false);
  }, [modelInputOnly]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const activeTurnBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (preferredTurn != null) setTurnIndex(preferredTurn);
  }, [preferredTurn]);

  const turn = turns.find((t) => t.turnIndex === turnIndex) ?? turns[turns.length - 1];

  // 自动将当前选中轮次滚动至左侧轮次列表可视区，避免默认选中最后一轮却停留在顶部造成误解
  useEffect(() => {
    activeTurnBtnRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [turn?.turnIndex]);

  const matchedRecordIds = useMemo(
    () =>
      new Set(
        filterSessionLinkRecords(records, modelInputOnly ? "model_input" : filterPreset).map(
          (r) => r.id,
        ),
      ),
    [records, filterPreset, modelInputOnly],
  );

  const nodes = useMemo(
    () =>
      (turn?.nodes ?? []).filter((node) => {
        const query = searchText.trim().toLowerCase();
        // Runtime protocol is available as a separate stage; explicit filters/search
        // include it so a matching record can never disappear behind that grouping.
        return (
          (modelInputOnly || query || filterPreset !== "all" || stage === "runtime"
            ? true
            : inStage(node, stage)) &&
          (stage === "all" || inStage(node, stage)) &&
          (!errorsOnly || node.status === "error") &&
          node.records.some((r) => matchedRecordIds.has(r.id)) &&
          (!query ||
            node.records.some((r) =>
              [r.summary, r.detail, r.toolName, r.toolUseId, r.rawJsonlLine].some((value) =>
                value?.toLowerCase().includes(query),
              ),
            ))
        );
      }),
    [turn, stage, errorsOnly, matchedRecordIds, modelInputOnly, filterPreset, searchText],
  );

  const selected =
    nodes.find((n) => n.id === selectedId) ??
    nodes.find((n) => n.kind === "model_input") ??
    nodes[0];
  const selectedIndex = selected ? nodes.findIndex((n) => n.id === selected.id) : -1;
  const visible = nodes.slice(0, limit);

  useEffect(() => {
    setLimit(BATCH_SIZE);
    scrollRef.current?.scrollTo?.({ top: 0 });
  }, [turn?.turnIndex, stage, errorsOnly, searchText, filterPreset, modelInputOnly]);

  const hasMore = limit < nodes.length;
  useEffect(() => {
    if (!hasMore || !sentinelRef.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setLimit((prev) => prev + BATCH_SIZE);
        }
      },
      { root: scrollRef.current, rootMargin: "240px" },
    );
    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [hasMore, limit, nodes.length, turn?.turnIndex]);

  const actualRequests = records.filter((r) => r.inputScope === "model_request").length;
  const toolCount = turns.reduce((sum, item) => sum + item.toolCount, 0);
  const errorCount = turns.reduce((sum, item) => sum + item.errorCount, 0);
  const runtimeCount = turn?.nodes.filter((n) => n.kind === "runtime").length ?? 0;

  const stageCounts: Partial<Record<Stage, number>> = {
    input: turn?.nodes.filter((n) => ["input", "model_input", "context"].includes(n.kind)).length ?? 0,
    model:
      turn?.nodes.filter((n) => ["model_input", "model_output", "reasoning", "http"].includes(n.kind))
        .length ?? 0,
    tool: turn?.toolCount ?? 0,
    runtime: runtimeCount,
  };

  // 本轮完整 6 环节功能链路概览（用户输入 → 模型输入 → 模型请求 → 推理 → 工具/集成 → 模型输出）
  const chainFlow = useMemo<ChainFlowSegment[]>(() => {
    const allNodes = turn?.nodes ?? [];
    const pick = (kinds: TraceNodeKind[]) => allNodes.filter((n) => kinds.includes(n.kind));
    const calcStatus = (list: SessionTraceNode[]): ChainFlowSegment["status"] => {
      if (list.length === 0) return "idle";
      if (list.some((n) => n.status === "error")) return "error";
      if (list.some((n) => n.status === "inferred")) return "warn";
      return "ok";
    };
    const userNodes = pick(["input"]);
    const modelInNodes = pick(["model_input"]);
    const httpNodes = pick(["http"]);
    const reasoningNodes = pick(["reasoning"]);
    const toolNodes = pick(["tool", "skill", "mcp", "subagent"]);
    const outputNodes = pick(["model_output"]);

    return [
      { id: "user", label: "用户输入", stage: "input", count: userNodes.length, status: calcStatus(userNodes) },
      { id: "model_in", label: "模型输入", stage: "input", count: modelInNodes.length, status: calcStatus(modelInNodes) },
      { id: "http", label: "模型请求", stage: "model", count: httpNodes.length, status: calcStatus(httpNodes) },
      { id: "reasoning", label: "推理", stage: "model", count: reasoningNodes.length, status: calcStatus(reasoningNodes) },
      { id: "tools", label: "工具/集成", stage: "tool", count: toolNodes.length, status: calcStatus(toolNodes) },
      { id: "model_out", label: "模型输出", stage: "model", count: outputNodes.length, status: calcStatus(outputNodes) },
    ];
  }, [turn]);

  const handleJumpError = () => {
    if (errorCount === 0) return;
    const targetTurn =
      turn && turn.errorCount > 0
        ? turn
        : turns.find((item) => item.errorCount > 0);
    if (targetTurn) {
      setTurnIndex(targetTurn.turnIndex);
      setStage("all");
      setErrorsOnly((prev) => (turn?.turnIndex === targetTurn.turnIndex ? !prev : true));
      setSelectedId(null);
    }
  };

  const handleNavigateStep = (delta: -1 | 1) => {
    if (selectedIndex < 0) return;
    const nextIdx = selectedIndex + delta;
    if (nextIdx < 0 || nextIdx >= nodes.length) return;
    if (nextIdx >= limit) setLimit(nextIdx + BATCH_SIZE);
    setSelectedId(nodes[nextIdx]!.id);
  };

  const selectedDeltaMs =
    selectedIndex > 0 && selected && nodes[selectedIndex - 1]
      ? Math.max(0, selected.startMs - nodes[selectedIndex - 1]!.startMs)
      : null;

  return (
    <div className="trace-explorer">
      <div className="trace-overview">
        <div className="trace-overview__label">
          <h2>链路总览</h2>
          <span>{records.length.toLocaleString()} 条记录</span>
        </div>
        <div className="trace-overview__metrics">
          <div>
            <b>{turns.length}</b>
            <span>对话轮次</span>
          </div>
          <div>
            <b>{toolCount}</b>
            <span>工具调用</span>
          </div>
          <div
            className={`${errorCount ? "is-error is-clickable" : ""}`}
            onClick={errorCount ? handleJumpError : undefined}
            title={errorCount ? "点击定位并筛选异常节点" : undefined}
          >
            <b>{errorCount}</b>
            <span>异常节点</span>
          </div>
          <div
            className={`${actualRequests ? "is-observed" : "is-missing"}${
              !actualRequests && onOpenProxySettings ? " is-clickable" : ""
            }`}
            onClick={!actualRequests && onOpenProxySettings ? onOpenProxySettings : undefined}
            title={!actualRequests && onOpenProxySettings ? "点击前往 LLM 代理开启完整请求正文捕获" : undefined}
          >
            <b>{actualRequests || "未捕获"}</b>
            <span>模型请求正文</span>
          </div>
        </div>
      </div>

      <div className={`trace-workbench ${selected ? "" : "trace-workbench--no-selection"}`}>
        <nav className="trace-turns" aria-label="对话轮次">
          <header>
            对话轮次 <span>{turns.length}</span>
          </header>
          {turns.map((item) => {
            const isActive = item.turnIndex === turn?.turnIndex;
            return (
              <button
                type="button"
                key={item.turnIndex}
                ref={isActive ? activeTurnBtnRef : undefined}
                className={`trace-turn ${isActive ? "is-active" : ""}`}
                aria-pressed={isActive}
                onClick={() => {
                  setTurnIndex(item.turnIndex);
                  setSelectedId(null);
                }}
              >
                <span className="trace-turn__number">
                  <span>第 {String(item.turnIndex).padStart(2, "0")} 轮</span>
                  {item.errorCount ? (
                    <span className="trace-turn__error-pill">
                      <WarningOutlined /> {item.errorCount}
                    </span>
                  ) : null}
                </span>
                <strong>{item.prompt}</strong>
                <span className="trace-turn__meta">
                  {item.toolCount} 次调用 · {traceDuration(item.endMs - item.startMs)}
                </span>
                <span className="trace-turn__density">
                  {item.nodes.slice(0, 40).map((node) => (
                    <i key={node.id} className={`trace-density--${node.kind}`} />
                  ))}
                </span>
              </button>
            );
          })}
        </nav>

        <main className="trace-execution">
          <header className="trace-execution__header">
            <div className="trace-execution__title-group">
              <h3>第 {turn?.turnIndex ?? "—"} 轮 · 执行过程</h3>
              {turn ? (
                <span className="trace-execution__turn-duration">
                  总耗时 {traceDuration(turn.endMs - turn.startMs)}
                </span>
              ) : null}
            </div>
            {turn && onOpenTurnDiagram ? (
              <button
                type="button"
                className="trace-text-button"
                onClick={() => onOpenTurnDiagram(turn.turnIndex)}
              >
                <NodeIndexOutlined />
                查看时序图
              </button>
            ) : null}
          </header>

          {turn ? (
            <div className="trace-chain-flow" aria-label="本轮完整链路覆盖">
              {chainFlow.map((seg, idx) => (
                <span key={seg.id} className="trace-chain-flow__group">
                  {idx > 0 ? <span className="trace-chain-flow__arrow">→</span> : null}
                  <button
                    type="button"
                    className={`trace-chain-flow__pill trace-chain-flow__pill--${seg.status}`}
                    onClick={() => {
                      setStage(seg.stage);
                      setErrorsOnly(seg.status === "error");
                    }}
                    title={`点击筛选「${seg.label}」（${seg.count} 步）`}
                  >
                    <i className="trace-chain-flow__dot" />
                    <span>{seg.label}</span>
                    <b>{seg.count}</b>
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          <div className="trace-node-toolbar">
            <div className="trace-stage-tabs" aria-label="执行阶段">
              {STAGES.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  aria-pressed={stage === item.id}
                  onClick={() => setStage(item.id)}
                >
                  {item.label}
                  {stageCounts[item.id] != null ? (
                    <span className="trace-stage-count">{stageCounts[item.id]}</span>
                  ) : null}
                </button>
              ))}
            </div>
            <label className="trace-errors-filter">
              <input
                type="checkbox"
                checked={errorsOnly}
                onChange={(event) => setErrorsOnly(event.target.checked)}
              />
              仅异常
            </label>
          </div>

          <div className="trace-timeline-scroll" ref={scrollRef}>
            <div className="trace-timeline-caption">
              <span>
                显示 {visible.length} / {nodes.length} 个节点
              </span>
              <span>{turn?.recordCount ?? 0} 条关联记录</span>
            </div>
            {visible.length ? (
              <ol className="trace-timeline">
                {visible.map((node, index) => {
                  const prevNode = index > 0 ? visible[index - 1] : null;
                  const deltaMs =
                    prevNode && node.startMs >= prevNode.startMs
                      ? node.startMs - prevNode.startMs
                      : null;
                  const deltaLabel = formatDeltaMs(deltaMs);
                  const isSlowGap = deltaMs != null && deltaMs >= SLOW_STEP_DELTA_MS;

                  return (
                    <li
                      key={node.id}
                      className={`trace-step trace-step--${node.kind} ${
                        node.id === selected?.id ? "is-selected" : ""
                      }`}
                    >
                      <span className={`trace-step__marker trace-kind-icon trace-kind-icon--${node.kind}`}>
                        {ICONS[node.kind]}
                      </span>
                      <button
                        type="button"
                        className="trace-step__card"
                        aria-pressed={node.id === selected?.id}
                        onClick={() => setSelectedId(node.id)}
                        data-trace-kind={node.kind}
                      >
                        <div className="trace-step__heading">
                          <strong>
                            <span className="trace-step__index">
                              {String(index + 1).padStart(2, "0")}
                            </span>
                            {node.title === TRACE_KIND_LABELS[node.kind] ? (
                              node.title
                            ) : (
                              <>
                                <span className="trace-step__category">
                                  {TRACE_KIND_LABELS[node.kind]} ·{" "}
                                </span>
                                {node.title}
                              </>
                            )}
                          </strong>
                          <span className="trace-step__meta">
                            {deltaLabel ? (
                              <span
                                className={`trace-step__delta${isSlowGap ? " is-slow" : ""}`}
                                title="距上一步时间间隔"
                              >
                                {deltaLabel}
                              </span>
                            ) : null}
                            <Status node={node} />
                            <time>{traceTime(node.startMs)}</time>
                          </span>
                        </div>
                        {node.kind === "model_input" ? (
                          <InputSummary record={node.records[0]!} />
                        ) : node.input !== undefined ? (
                          <pre className="trace-step__command">
                            {node.description || "查看完整输入参数"}
                          </pre>
                        ) : (
                          <p className="trace-step__preview">
                            {node.kind === "http" && node.status === "inferred"
                              ? "未捕获请求正文 · 可查看已记录的上下文"
                              : node.preview || node.description}
                          </p>
                        )}
                        {node.output ? (
                          <div
                            className={`trace-step__result ${
                              node.status === "error" ? "is-error" : ""
                            }`}
                          >
                            <span>{node.status === "error" ? "错误" : "返回"}</span>
                            <code>{node.output.slice(0, 240)}</code>
                          </div>
                        ) : null}
                        <footer>
                          <span>
                            {node.records.length} 条来源
                            {node.durationMs != null ? ` · ${traceDuration(node.durationMs)}` : ""}
                            {node.records[0]?.inputScope &&
                            node.records[0].inputScope !== "visible_context"
                              ? ` · ${MODEL_INPUT_SCOPE_LABELS[node.records[0].inputScope]}`
                              : ""}
                          </span>
                          <span>
                            详情 <ArrowRightOutlined />
                          </span>
                        </footer>
                      </button>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <div className="trace-empty">
                <InfoCircleOutlined />
                <h3>没有匹配的执行节点</h3>
                <p>可以切换轮次、执行阶段或调整搜索条件。</p>
                <button
                  type="button"
                  className="trace-text-button"
                  onClick={() => {
                    setStage("all");
                    setErrorsOnly(false);
                  }}
                >
                  重置阶段与异常筛选
                </button>
              </div>
            )}
            {hasMore ? (
              <div ref={sentinelRef} className="trace-load-more">
                <button type="button" onClick={() => setLimit((prev) => prev + BATCH_SIZE)}>
                  继续加载 {Math.min(BATCH_SIZE, nodes.length - limit)} 个节点
                </button>
                <small>向下滚动自动分批加载</small>
              </div>
            ) : nodes.length ? (
              <div className="trace-timeline-end">
                本轮所选阶段已展示完毕 · 原始协议可在「运行时协议」中查看
              </div>
            ) : null}
          </div>
        </main>

        {selected ? (
          <TraceInspector
            key={selected.id}
            node={selected}
            stepIndex={selectedIndex}
            totalSteps={nodes.length}
            turnStartMs={turn?.startMs ?? 0}
            deltaFromPrevMs={selectedDeltaMs}
            onNavigate={handleNavigateStep}
            onOpenProxySettings={onOpenProxySettings}
          />
        ) : null}
      </div>
    </div>
  );
}
