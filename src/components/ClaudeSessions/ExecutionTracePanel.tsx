import {
  ApiOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  CodeOutlined,
  CopyOutlined,
  DownOutlined,
  InfoCircleOutlined,
  LoadingOutlined,
  OrderedListOutlined,
  PauseOutlined,
  PlayCircleOutlined,
  SearchOutlined,
  ThunderboltOutlined,
  UpOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionLinkRecord } from "../../types/sessionLink";
import { parseHttpTraceDetailSections } from "../../utils/formatHttpBodyJson";
import { normalizeMarkdownCodeLanguage } from "../../utils/markdownCodeHighlight";
import { MODEL_INPUT_SCOPE_LABELS, modelInputSections } from "../../utils/sessionModelInputs";
import {
  asTraceObject,
  TRACE_KIND_LABELS,
  TRACE_STATUS_LABELS,
  traceDuration,
  traceTime,
} from "../../utils/sessionTracePresentation";
import {
  buildExecutionTraceModel,
  computeSwimlaneLayout,
  filterExecutionTraceItems,
  type ExecutionTraceAxisMode,
  type ExecutionTraceItem,
  type ExecutionTraceLane,
} from "../../utils/executionTraceTimeline";
import { TraceContent } from "./TraceContent";
import "./ExecutionTracePanel.css";

const LANE_DEFS: ReadonlyArray<{ id: ExecutionTraceLane; label: string }> = [
  { id: "input", label: "输入" },
  { id: "model", label: "模型" },
  { id: "tool", label: "工具" },
];

const SOURCES: Record<string, string> = {
  memory: "会话内存",
  jsonl: "原始会话日志",
  inferred: "推断记录",
  llm_proxy: "模型代理",
  fcc_trace: "FCC 记录",
  opencode_go_proxy: "OpenCode 代理",
};

function pretty(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "";
}

const ExecutionTraceInspector = memo(function ExecutionTraceInspector({
  item,
  stepIndex,
  totalSteps,
  turnStartMs,
  onNavigate,
  onClose,
  onOpenProxySettings,
}: {
  item: ExecutionTraceItem;
  stepIndex: number;
  totalSteps: number;
  turnStartMs: number;
  onNavigate: (delta: -1 | 1) => void;
  onClose: () => void;
  onOpenProxySettings?: () => void;
}) {
  const [tab, setTab] = useState<"content" | "sources" | "raw">("content");
  const [sourceIndex, setSourceIndex] = useState(0);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setSourceIndex(0);
  }, [item.id]);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const { node } = item;
  const record = node.records[sourceIndex] ?? node.records[0]!;
  const main = node.records.find((r) => r.kind !== "tool_result") ?? record;
  const raw = record.rawJsonlLine ?? pretty(record.payload ?? record);
  const filePath = asTraceObject(node.input).file_path ?? asTraceObject(node.input).path;
  const outputLanguage =
    /(?:^|[._])(?:read|read_file|readfile)$/i.test(node.title) && typeof filePath === "string"
      ? normalizeMarkdownCodeLanguage(filePath.split(".").pop() ?? "")
      : "";
  const offsetMs = turnStartMs > 0 && item.startMs >= turnStartMs ? item.startMs - turnStartMs : null;

  const handleCopy = async () => {
    const text =
      tab === "raw"
        ? raw
        : tab === "sources"
          ? pretty(node.records)
          : node.input !== undefined
            ? `输入参数:\n${pretty(node.input)}\n\n返回结果:\n${node.output ?? "尚无已记录的返回结果"}`
            : main.detail ?? pretty(main.payload);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore clipboard error */
    }
  };

  return (
    <aside className="exec-trace-inspector" aria-label="执行轨迹节点详情">
      <header className="exec-trace-inspector__head">
        <span className={`exec-trace-pill exec-trace-pill--${item.badgeKind}`}>
          {item.badgeLabel}
        </span>
        <div className="exec-trace-inspector__title-wrap">
          <h4 className="exec-trace-inspector__title">{item.toolName || node.title}</h4>
          <span className="exec-trace-inspector__sub">
            第 {item.turnIndex} 轮 · {traceTime(item.startMs)}
            {item.durationMs != null ? ` · ${traceDuration(item.durationMs)}` : ""}
          </span>
        </div>
        <div className="exec-trace-inspector__actions">
          {totalSteps > 1 ? (
            <>
              <span className="exec-trace-inspector__counter">
                {stepIndex + 1}/{totalSteps}
              </span>
              <button
                type="button"
                className="exec-trace-icon-btn"
                disabled={stepIndex <= 0}
                onClick={() => onNavigate(-1)}
                title="上一条 (↑)"
                aria-label="上一条"
              >
                <UpOutlined />
              </button>
              <button
                type="button"
                className="exec-trace-icon-btn"
                disabled={stepIndex >= totalSteps - 1}
                onClick={() => onNavigate(1)}
                title="下一条 (↓)"
                aria-label="下一条"
              >
                <DownOutlined />
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="exec-trace-icon-btn"
            onClick={() => void handleCopy()}
            title="复制详情"
            aria-label="复制详情"
          >
            {copied ? <CheckCircleOutlined /> : <CopyOutlined />}
          </button>
          <button
            type="button"
            className="exec-trace-icon-btn"
            onClick={onClose}
            title="收起详情 (Esc)"
            aria-label="收起详情"
          >
            <CloseOutlined />
          </button>
        </div>
      </header>

      <div className="exec-trace-inspector__status-bar">
        <span className={`exec-trace-status exec-trace-status--${node.status}`}>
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
        {offsetMs != null ? <span>轮内偏移 +{traceDuration(offsetMs)}</span> : null}
        {main.toolUseId ? <span className="exec-trace-mono">ID: {main.toolUseId}</span> : null}
      </div>

      <nav className="exec-trace-inspector__tabs" aria-label="详情视图">
        {(
          [
            ["content", "完整内容"],
            ["sources", `来源记录 (${node.records.length})`],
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

      <div className="exec-trace-inspector__body">
        {tab === "content" ? (
          <>
            {main.layer === "model_input" ? (
              <>
                <div className="exec-trace-notice">
                  <InfoCircleOutlined />
                  <div>
                    <strong>
                      {main.inputScope
                        ? MODEL_INPUT_SCOPE_LABELS[main.inputScope]
                        : "运行时上下文与模型输入"}
                    </strong>
                    {main.inputScope !== "model_request" && onOpenProxySettings ? (
                      <button
                        type="button"
                        className="exec-trace-link-btn"
                        onClick={onOpenProxySettings}
                      >
                        前往 LLM 代理开启完整请求正文捕获 →
                      </button>
                    ) : null}
                  </div>
                </div>
                {modelInputSections(main).map((sec) => (
                  <section key={sec.key} className="exec-trace-inspector__section">
                    <h5>{sec.label}</h5>
                    <TraceContent
                      value={sec.text}
                      mode={sec.key === "instructions" || sec.key === "messages" ? "markdown" : "auto"}
                    />
                  </section>
                ))}
              </>
            ) : node.input !== undefined || main.toolUseId ? (
              <>
                <section className="exec-trace-inspector__section">
                  <h5>输入参数</h5>
                  <TraceContent
                    value={
                      node.input !== undefined
                        ? pretty(node.input)
                        : "此记录未包含调用参数；可在来源记录中核对。"
                    }
                  />
                </section>
                <section className="exec-trace-inspector__section">
                  <h5>{node.status === "error" ? "返回结果与错误" : "返回结果"}</h5>
                  <TraceContent
                    value={node.output ?? "尚无已记录的返回结果。"}
                    language={outputLanguage && outputLanguage !== "json" ? outputLanguage : undefined}
                  />
                </section>
              </>
            ) : node.kind === "http" ? (
              <>
                {parseHttpTraceDetailSections(main.detail ?? main.summary).map((sec, idx) => (
                  <section key={idx} className="exec-trace-inspector__section">
                    <h5>
                      {
                        {
                          meta: "请求信息",
                          request: "请求正文",
                          response: "响应正文",
                          upstream: "上游内容",
                        }[sec.kind]
                      }
                    </h5>
                    <TraceContent value={sec.content} />
                  </section>
                ))}
              </>
            ) : (
              <section className="exec-trace-inspector__section">
                <h5>{TRACE_KIND_LABELS[node.kind]}</h5>
                <TraceContent
                  value={main.detail ?? pretty(main.payload) ?? main.summary}
                  mode={
                    ["input", "model_output", "reasoning", "context"].includes(node.kind)
                      ? "markdown"
                      : "auto"
                  }
                />
              </section>
            )}

            <section className="exec-trace-inspector__facts">
              <h5>运行元数据</h5>
              <dl>
                <dt>轮次</dt>
                <dd>第 {item.turnIndex} 轮</dd>
                <dt>类型</dt>
                <dd>{TRACE_KIND_LABELS[node.kind]}</dd>
                <dt>来源</dt>
                <dd>
                  {[...new Set(node.records.map((r) => SOURCES[r.source] ?? r.source))].join("、")}
                </dd>
                {main.toolUseId ? (
                  <>
                    <dt>调用 ID</dt>
                    <dd className="exec-trace-mono">{main.toolUseId}</dd>
                  </>
                ) : null}
                {main.httpTraceId ? (
                  <>
                    <dt>请求 ID</dt>
                    <dd className="exec-trace-mono">{main.httpTraceId}</dd>
                  </>
                ) : null}
                <dt>关联记录</dt>
                <dd>{node.records.length} 条</dd>
              </dl>
            </section>
          </>
        ) : tab === "sources" ? (
          <div className="exec-trace-sources">
            {node.records.map((entry, idx) => (
              <button
                type="button"
                key={entry.id}
                className="exec-trace-source-item"
                onClick={() => {
                  setSourceIndex(idx);
                  setTab("raw");
                }}
              >
                <div className="exec-trace-source-item__top">
                  <strong>{entry.kind}</strong>
                  <span>{traceTime(entry.timestampMs)}</span>
                </div>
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
            {node.records.length > 1 ? (
              <label className="exec-trace-raw-picker">
                <span>选择来源记录</span>
                <select
                  aria-label="选择来源记录"
                  value={sourceIndex}
                  onChange={(e) => setSourceIndex(Number(e.target.value))}
                >
                  {node.records.map((entry, idx) => (
                    <option key={entry.id} value={idx}>
                      {idx + 1}. {entry.kind} · {traceTime(entry.timestampMs)}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <section className="exec-trace-inspector__section">
              <h5>{record.rawJsonlLine ? "原始 JSONL" : "原始载荷"}</h5>
              <TraceContent value={raw} mode="raw" />
            </section>
          </>
        )}
      </div>
    </aside>
  );
});

export interface ExecutionTracePanelProps {
  records: readonly SessionLinkRecord[];
  /** 外部搜索词（与抽屉顶栏搜索同步时可透传，组件内部也自带独立搜索框） */
  externalSearchText?: string;
  onOpenProxySettings?: () => void;
}

export function ExecutionTracePanel({
  records,
  externalSearchText = "",
  onOpenProxySettings,
}: ExecutionTracePanelProps) {
  const [axisMode, setAxisMode] = useState<ExecutionTraceAxisMode>("duration");
  const [localQuery, setLocalQuery] = useState("");
  const [laneFilter, setLaneFilter] = useState<ExecutionTraceLane | "all">("all");
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [includeRuntime, setIncludeRuntime] = useState(false);
  const [paused, setPaused] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const listRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const prevItemCountRef = useRef(0);

  const effectiveQuery = localQuery.trim() || externalSearchText.trim();

  const model = useMemo(
    () => buildExecutionTraceModel(records, { includeRuntime }),
    [records, includeRuntime],
  );

  const { blocks, turnMarkers } = useMemo(
    () => computeSwimlaneLayout(model, axisMode),
    [model, axisMode],
  );

  const blocksByLane = useMemo(() => {
    const grouped: Record<ExecutionTraceLane, typeof blocks> = {
      input: [],
      model: [],
      tool: [],
    };
    for (const block of blocks) {
      grouped[block.lane].push(block);
    }
    return grouped;
  }, [blocks]);

  const itemById = useMemo(() => {
    const map = new Map<string, ExecutionTraceItem>();
    for (const item of model.items) {
      map.set(item.id, item);
    }
    return map;
  }, [model.items]);

  const filteredItems = useMemo(
    () =>
      filterExecutionTraceItems(model.items, {
        query: effectiveQuery,
        errorsOnly,
        laneFilter,
      }),
    [model.items, effectiveQuery, errorsOnly, laneFilter],
  );

  const matchedIds = useMemo(
    () => new Set(filteredItems.map((item) => item.id)),
    [filteredItems],
  );

  const hasActiveFilter = Boolean(effectiveQuery || errorsOnly || laneFilter !== "all");

  const { selectedItem, selectedIndex } = useMemo(() => {
    if (!selectedId) return { selectedItem: null, selectedIndex: -1 };
    for (let i = 0; i < filteredItems.length; i += 1) {
      if (filteredItems[i]!.id === selectedId) {
        return { selectedItem: filteredItems[i]!, selectedIndex: i };
      }
    }
    return { selectedItem: null, selectedIndex: -1 };
  }, [filteredItems, selectedId]);

  const hoveredItem = hoveredId ? itemById.get(hoveredId) ?? null : null;
  const handleCloseInspector = useCallback(() => setSelectedId(null), []);

  // 流式输出新增事件时，若未暂停自动跟随，滚动到最新轨迹行
  useEffect(() => {
    if (!paused && model.items.length > prevItemCountRef.current && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
    prevItemCountRef.current = model.items.length;
  }, [model.items.length, paused]);

  const selectAndScrollTo = useCallback((id: string) => {
    setSelectedId(id);
    const el = rowRefs.current.get(id);
    el?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, []);

  const handleNavigate = useCallback(
    (delta: -1 | 1) => {
      if (selectedIndex < 0) return;
      const next = filteredItems[selectedIndex + delta];
      if (!next) return;
      selectAndScrollTo(next.id);
    },
    [filteredItems, selectedIndex, selectAndScrollTo],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if ((event.target as HTMLElement)?.tagName === "INPUT") return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (selectedIndex < 0 && filteredItems[0]) {
          selectAndScrollTo(filteredItems[0].id);
        } else {
          handleNavigate(1);
        }
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        handleNavigate(-1);
      } else if (event.key === "Escape" && selectedId) {
        setSelectedId(null);
      }
    },
    [filteredItems, handleNavigate, selectAndScrollTo, selectedId, selectedIndex],
  );

  const turnStartByTurnIndex = useMemo(() => {
    const map = new Map<number, number>();
    for (const t of model.turns) {
      map.set(t.turnIndex, t.startMs);
    }
    return map;
  }, [model.turns]);

  // 计算每行是否作为当前筛选结果中该轮次的第一条（用于渲染左侧 `第 N 轮` 标记）
  const firstVisibleInTurnIds = useMemo(() => {
    const seen = new Set<number>();
    const ids = new Set<string>();
    for (const item of filteredItems) {
      if (!seen.has(item.turnIndex)) {
        seen.add(item.turnIndex);
        ids.add(item.id);
      }
    }
    return ids;
  }, [filteredItems]);

  return (
    <div
      className="exec-trace"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      aria-label="开发者工具执行轨迹"
    >
      {/* 顶部控制栏：时长 / 轮次 / 调用 + 快捷筛选 + 搜索 + 暂停跟随 */}
      <div className="exec-trace__toolbar">
        <div className="exec-trace__axis-tabs" role="tablist" aria-label="轨迹横轴视图">
          <button
            type="button"
            role="tab"
            aria-selected={axisMode === "duration"}
            className={`exec-trace__axis-tab${axisMode === "duration" ? " is-active" : ""}`}
            onClick={() => setAxisMode("duration")}
            title="按真实执行时长与时间偏移比例展示三泳道"
          >
            <ClockCircleOutlined />
            <span>时长</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={axisMode === "turn"}
            className={`exec-trace__axis-tab${axisMode === "turn" ? " is-active" : ""}`}
            onClick={() => setAxisMode("turn")}
            title="按对话轮次均分展示每轮执行轨迹"
          >
            <OrderedListOutlined />
            <span>轮次</span>
            <span className="exec-trace__axis-count">{model.turnCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={axisMode === "call"}
            className={`exec-trace__axis-tab${axisMode === "call" ? " is-active" : ""}`}
            onClick={() => setAxisMode("call")}
            title="按调用顺序等宽展开全部事件"
          >
            <ThunderboltOutlined />
            <span>调用</span>
            <span className="exec-trace__axis-count">{model.callCount}</span>
          </button>
        </div>

        <div className="exec-trace__filters">
          {model.errorCount > 0 ? (
            <button
              type="button"
              className={`exec-trace__chip exec-trace__chip--error${errorsOnly ? " is-active" : ""}`}
              aria-pressed={errorsOnly}
              onClick={() => setErrorsOnly((v) => !v)}
            >
              <WarningOutlined />
              <span>异常 {model.errorCount}</span>
            </button>
          ) : null}
          <button
            type="button"
            className={`exec-trace__chip${includeRuntime ? " is-active" : ""}`}
            aria-pressed={includeRuntime}
            onClick={() => setIncludeRuntime((v) => !v)}
            title="显示或隐藏底层运行时协议事件"
          >
            <CodeOutlined />
            <span>协议</span>
          </button>
          {laneFilter !== "all" ? (
            <button
              type="button"
              className="exec-trace__chip is-active"
              onClick={() => setLaneFilter("all")}
              title="清除泳道筛选"
            >
              <span>
                仅{LANE_DEFS.find((l) => l.id === laneFilter)?.label}
              </span>
              <CloseOutlined style={{ fontSize: 9 }} />
            </button>
          ) : null}
        </div>

        <div className="exec-trace__toolbar-right">
          <div className="exec-trace__search">
            <SearchOutlined className="exec-trace__search-icon" />
            <input
              type="text"
              value={localQuery}
              onChange={(e) => setLocalQuery(e.target.value)}
              placeholder="搜索"
              aria-label="搜索执行轨迹"
            />
            {localQuery ? (
              <button
                type="button"
                className="exec-trace__search-clear"
                onClick={() => setLocalQuery("")}
                aria-label="清除搜索"
              >
                <CloseOutlined />
              </button>
            ) : null}
          </div>
          {hasActiveFilter ? (
            <span className="exec-trace__match-stat">
              {filteredItems.length}/{model.items.length}
            </span>
          ) : null}
          <button
            type="button"
            className={`exec-trace-icon-btn${paused ? " is-active" : ""}`}
            onClick={() => setPaused((v) => !v)}
            title={paused ? "恢复自动跟随最新轨迹" : "暂停自动跟随"}
            aria-label={paused ? "恢复自动跟随" : "暂停自动跟随"}
          >
            {paused ? <PlayCircleOutlined /> : <PauseOutlined />}
          </button>
        </div>
      </div>

      {/* 三泳道交互时间轴（输入 / 模型 / 工具） */}
      <div className="exec-trace__minimap" aria-label="三泳道执行时间轴">
        <div className="exec-trace__lanes">
          {LANE_DEFS.map((lane) => {
            const laneBlocks = blocksByLane[lane.id];
            const isLaneActive = laneFilter === lane.id;
            return (
              <div
                key={lane.id}
                className={`exec-trace__lane${isLaneActive ? " is-filtered" : ""}`}
              >
                <button
                  type="button"
                  className="exec-trace__lane-label"
                  aria-pressed={isLaneActive}
                  onClick={() =>
                    setLaneFilter((prev) => (prev === lane.id ? "all" : lane.id))
                  }
                  title={`点击仅查看「${lane.label}」泳道`}
                >
                  {lane.label}
                </button>
                <div className="exec-trace__lane-track">
                  {/* 轮次分隔线 */}
                  {axisMode === "turn" &&
                    turnMarkers.slice(1).map((m) => (
                      <span
                        key={`sep-${m.turnIndex}`}
                        className="exec-trace__turn-sep"
                        style={{ left: `${m.leftPct}%` }}
                      />
                    ))}
                  {laneBlocks.map((block) => {
                    const isSelected = block.item.id === selectedId;
                    const isHovered = block.item.id === hoveredId;
                    const isDimmed = hasActiveFilter && !matchedIds.has(block.item.id);
                    const isError = block.item.status === "error";
                    return (
                      <button
                        type="button"
                        key={block.item.id}
                        className={`exec-trace__block exec-trace__block--${block.badgeKind}${
                          isSelected ? " is-selected" : ""
                        }${isHovered ? " is-hovered" : ""}${isDimmed ? " is-dimmed" : ""}${
                          isError ? " is-error" : ""
                        }`}
                        style={{
                          left: `${block.leftPct}%`,
                          width: `${block.widthPct}%`,
                        }}
                        onMouseEnter={() => setHoveredId(block.item.id)}
                        onMouseLeave={() =>
                          setHoveredId((cur) => (cur === block.item.id ? null : cur))
                        }
                        onClick={() => {
                          if (isDimmed) {
                            setLocalQuery("");
                            setLaneFilter("all");
                            setErrorsOnly(false);
                          }
                          selectAndScrollTo(block.item.id);
                        }}
                        title={`[第 ${block.item.turnIndex} 轮 · ${block.item.badgeLabel}] ${block.item.textPreview}${
                          block.item.durationMs != null
                            ? ` (${traceDuration(block.item.durationMs)})`
                            : ""
                        }`}
                        aria-label={`${block.item.badgeLabel} ${block.item.toolName ?? block.item.textPreview}`}
                      />
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        {/* 泳道底部信息条：悬停预览或总时长/轮次统计 */}
        <div className="exec-trace__minimap-foot">
          {hoveredItem ? (
            <div className="exec-trace__hover-hint">
              <span className={`exec-trace-pill exec-trace-pill--${hoveredItem.badgeKind}`}>
                {hoveredItem.badgeLabel}
              </span>
              <span className="exec-trace__hover-turn">第 {hoveredItem.turnIndex} 轮</span>
              <span className="exec-trace__hover-text">{hoveredItem.textPreview}</span>
              {hoveredItem.durationMs != null ? (
                <span className="exec-trace__hover-dur">
                  {traceDuration(hoveredItem.durationMs)}
                </span>
              ) : null}
            </div>
          ) : (
            <div className="exec-trace__summary-bar">
              <span>
                <ApiOutlined /> 共 {model.turnCount} 轮 · {model.callCount} 步 ·{" "}
                {model.toolCount} 次工具调用
              </span>
              <span>
                总跨度 {model.totalDurationMs > 0 ? traceDuration(model.totalDurationMs) : "—"}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* 主体区：左侧紧凑轨迹行列表 + 右侧可展开详情检查器 */}
      <div
        className={`exec-trace__workspace${
          selectedItem ? " has-inspector" : ""
        }`}
      >
        <div className="exec-trace__list" ref={listRef} role="list">
          {filteredItems.length === 0 ? (
            <div className="exec-trace__empty">
              <InfoCircleOutlined />
              <p>
                {model.items.length === 0
                  ? "当前会话暂无执行轨迹记录，发送消息后将实时采集。"
                  : "没有匹配的轨迹事件，请调整搜索关键词或筛选条件。"}
              </p>
              {hasActiveFilter ? (
                <button
                  type="button"
                  className="exec-trace__reset-btn"
                  onClick={() => {
                    setLocalQuery("");
                    setLaneFilter("all");
                    setErrorsOnly(false);
                  }}
                >
                  重置全部筛选
                </button>
              ) : null}
            </div>
          ) : (
            filteredItems.map((item) => {
              const isSelected = item.id === selectedId;
              const isHovered = item.id === hoveredId;
              const showTurnTag = firstVisibleInTurnIds.has(item.id);
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    if (el) rowRefs.current.set(item.id, el);
                    else rowRefs.current.delete(item.id);
                  }}
                  type="button"
                  role="listitem"
                  data-trace-row-id={item.id}
                  data-trace-lane={item.lane}
                  data-trace-badge={item.badgeKind}
                  className={`exec-trace-row${isSelected ? " is-selected" : ""}${
                    isHovered ? " is-hovered" : ""
                  }${item.status === "error" ? " is-error" : ""}${
                    showTurnTag && item.index > 0 ? " is-turn-start" : ""
                  }`}
                  aria-pressed={isSelected}
                  onMouseEnter={() => setHoveredId(item.id)}
                  onMouseLeave={() =>
                    setHoveredId((cur) => (cur === item.id ? null : cur))
                  }
                  onClick={() =>
                    setSelectedId((prev) => (prev === item.id ? null : item.id))
                  }
                >
                  <span className="exec-trace-row__turn-gutter">
                    {showTurnTag ? (
                      <span className="exec-trace-turn-badge">第 {item.turnIndex} 轮</span>
                    ) : null}
                  </span>
                  <span className={`exec-trace-pill exec-trace-pill--${item.badgeKind}`}>
                    {item.badgeLabel}
                  </span>
                  <span className="exec-trace-row__content">
                    {item.lane === "tool" ? (
                      <>
                        <span className="exec-trace-row__tool-name">{item.toolName}</span>
                        {item.argsPreview ? (
                          <span className="exec-trace-row__tool-args">{item.argsPreview}</span>
                        ) : null}
                        {item.resultPreview ? (
                          <>
                            <span className="exec-trace-row__arrow" aria-hidden>
                              →
                            </span>
                            <span
                              className={`exec-trace-row__tool-result${
                                item.status === "error" ? " is-error" : ""
                              }`}
                            >
                              {item.resultPreview}
                            </span>
                          </>
                        ) : null}
                      </>
                    ) : (
                      <span className="exec-trace-row__text">{item.textPreview}</span>
                    )}
                  </span>
                  <span className="exec-trace-row__meta">
                    {item.status === "running" ? (
                      <LoadingOutlined className="exec-trace-row__status-icon is-running" />
                    ) : item.status === "error" ? (
                      <WarningOutlined className="exec-trace-row__status-icon is-error" />
                    ) : null}
                    {item.durationMs != null ? (
                      <span className="exec-trace-row__duration">
                        {traceDuration(item.durationMs)}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {selectedItem ? (
          <ExecutionTraceInspector
            key={selectedItem.id}
            item={selectedItem}
            stepIndex={selectedIndex}
            totalSteps={filteredItems.length}
            turnStartMs={turnStartByTurnIndex.get(selectedItem.turnIndex) ?? 0}
            onNavigate={handleNavigate}
            onClose={handleCloseInspector}
            onOpenProxySettings={onOpenProxySettings}
          />
        ) : null}
      </div>
    </div>
  );
}
