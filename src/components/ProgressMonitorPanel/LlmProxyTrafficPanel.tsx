import { Alert, Button, Collapse, Input, Segmented, Switch, message } from "antd";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  DeleteOutlined,
  ThunderboltOutlined,
  FieldTimeOutlined,
  GlobalOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  ExportOutlined,
} from "@ant-design/icons";
import type { ClaudeLlmProxyRecord } from "../../services/claudeLlmProxy";
import { getLlmProxyStore } from "../../stores/claudeLlmProxyStore";
import { SESSION_EXECUTION_ENGINE_LABELS, type SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import { supportsLlmProxy, llmProxyEnvironmentHint } from "../../utils/llmProxyEnvironment";
import {
  getOpencodeGoProxyStatus,
  type OpencodeGoProxyStatus,
} from "../../services/opencodeGoProxy";
import {
  anthropicProxyConflictMessage,
  resolveAnthropicProxyConflict,
} from "../../utils/anthropicProxyConflict";
import { filterLlmProxyRecordsForDisplay, isStreamJsonFallbackRecord } from "../../utils/llmProxyTrafficDisplay";
import {
  formatHttpTraceTimestampCompact,
  formatHttpTraceTimestampFull,
} from "../../utils/formatHttpTraceTimestamp";
import { resolveProxyTtftMs, resolveProxyFirstByteMs, resolveProxyRttMs } from "../../utils/llmProxyTtft";
import {
  exportLlmProxyRecordsJson,
  filterLlmProxyRecordsByPanelQuery,
  formatTokenCountShort,
  parseModelFromLlmProxyRequest,
  parseUsageFromLlmProxyRecord,
  summarizeLlmProxyRecords,
  type LlmProxyFilterKind,
} from "../../utils/llmProxyRecordMeta";
import { HttpBodyJsonViewer } from "./HttpBodyJsonViewer";
import { LlmProxyBodyAnalysis } from "./LlmProxyBodyAnalysis";
import "./LlmProxyTrafficPanel.css";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function RecordSummary({ record }: { record: ClaudeLlmProxyRecord }) {
  const fallback = isStreamJsonFallbackRecord(record);
  const isSuccess = record.statusCode != null && record.statusCode >= 200 && record.statusCode < 300;
  const isError = record.statusCode != null && record.statusCode >= 400;
  const ttftMs = resolveProxyTtftMs(record);
  const rttMs = resolveProxyRttMs(record);
  const ttfbMs = resolveProxyFirstByteMs(record);
  const ttftLikelyMisread =
    record.isStreaming &&
    ttftMs != null &&
    ttftMs > 0 &&
    record.durationMs > 0 &&
    ttftMs >= record.durationMs * 0.9;

  const methodColors: Record<string, { bg: string; text: string; border: string }> = {
    POST: {
      bg: "rgba(99, 102, 241, 0.08)",
      text: "#6366f1",
      border: "rgba(99, 102, 241, 0.25)",
    },
    GET: {
      bg: "rgba(16, 185, 129, 0.08)",
      text: "#10b981",
      border: "rgba(16, 185, 129, 0.25)",
    },
    PUT: {
      bg: "rgba(245, 158, 11, 0.08)",
      text: "#f59e0b",
      border: "rgba(245, 158, 11, 0.25)",
    },
    DELETE: {
      bg: "rgba(239, 68, 68, 0.08)",
      text: "#ef4444",
      border: "rgba(239, 68, 68, 0.25)",
    },
  };

  const defaultColor = {
    bg: "var(--ant-color-fill-quaternary)",
    text: "var(--ant-color-text-secondary)",
    border: "var(--ant-color-border-secondary)",
  };

  const mStyle = methodColors[record.method.toUpperCase()] || defaultColor;
  const model = parseModelFromLlmProxyRequest(record.requestBodyPreview);
  const usage = parseUsageFromLlmProxyRecord(record);

  return (
    <div className="app-llm-proxy-record__summary">
      <div className="app-llm-proxy-record__summary-left">
        <span
          className="app-llm-proxy-record__time"
          title={formatHttpTraceTimestampFull(record.timestampMs)}
        >
          <FieldTimeOutlined style={{ marginRight: 3, opacity: 0.7 }} />
          {formatHttpTraceTimestampCompact(record.timestampMs)}
        </span>

        <span
          className="app-llm-proxy-record__method-badge"
          style={{
            backgroundColor: mStyle.bg,
            color: mStyle.text,
            borderColor: mStyle.border,
          }}
        >
          {record.method}
        </span>

        <span className="app-llm-proxy-record__path-wrapper" title={record.path}>
          {record.path}
        </span>
      </div>

      <div className="app-llm-proxy-record__summary-right">
        <span className="app-llm-proxy-record__stream-badge" title={fallback ? "来自 Claude 输出，不是 HTTP 请求抓包" : "来自本地 HTTP 代理"}>{fallback ? "输出记录" : "HTTP"}</span>
        {record.requestTruncated || record.responseTruncated ? <span className="app-llm-proxy-record__stream-badge" title="至少一个正文预览已截断">正文截断</span> : null}
        {model ? (
          <span className="app-llm-proxy-record__stream-badge" title={`模型: ${model}`}>
            {model.length > 18 ? `${model.slice(0, 16)}…` : model}
          </span>
        ) : null}
        {usage ? (
          <span
            className="app-llm-proxy-record__metric-item app-llm-proxy-record__token-badge"
            title={`Token 用量 — 输入 ${usage.inputTokens}（含缓存读 ${usage.cacheReadTokens}）/ 输出 ${usage.outputTokens}`}
          >
            <span>↑{formatTokenCountShort(usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens)}</span>
            <span>↓{formatTokenCountShort(usage.outputTokens)}</span>
          </span>
        ) : null}
        {record.isStreaming ? (
          <span className="app-llm-proxy-record__stream-badge">流式</span>
        ) : null}

        {!fallback ? <div className="app-llm-proxy-record__metrics">
          <span
            className="app-llm-proxy-record__metric-item"
            title={`请求体: ${formatBytes(record.requestBytes)}`}
          >
            <ArrowUpOutlined style={{ fontSize: 9, opacity: 0.65 }} />
            <span>{formatBytes(record.requestBytes)}</span>
          </span>

          <span
            className="app-llm-proxy-record__metric-item"
            title={`响应体: ${formatBytes(record.responseBytes)}`}
          >
            <ArrowDownOutlined style={{ fontSize: 9, opacity: 0.65 }} />
            <span>{formatBytes(record.responseBytes)}</span>
          </span>

          <span className="app-llm-proxy-record__metric-item" title={`总耗时：请求体就绪后至响应结束（含上游处理${record.isStreaming ? "与整段流式输出" : ""}）`}>
            <ThunderboltOutlined style={{ fontSize: 9, color: "#eab308", opacity: 0.9 }} />
            <span>{record.durationMs}ms</span>
          </span>

          {rttMs != null && rttMs > 0 ? (
            <span
              className="app-llm-proxy-record__metric-item"
              title="RTT：发出上游请求至收到 HTTP 响应头（含连接、TLS、上传与排队）"
            >
              <span className="app-llm-proxy-record__ttft-label">RTT</span>
              <span>{rttMs}ms</span>
            </span>
          ) : null}

          {ttfbMs != null && ttfbMs > 0 && ttfbMs !== rttMs ? (
            <span
              className="app-llm-proxy-record__metric-item"
              title="TTFB：上游响应 body 首字节到达（响应头之后的首包）"
            >
              <span className="app-llm-proxy-record__ttft-label">TTFB</span>
              <span>{ttfbMs}ms</span>
            </span>
          ) : null}

          {record.isStreaming && ttftMs != null ? (
            <span
              className="app-llm-proxy-record__metric-item"
              title={
                ttftLikelyMisread
                  ? `首 Token TTFT: ${ttftMs}ms（接近总耗时，可能含长思考/上游缓冲，或事件格式未早期识别；请看 TTFB 区分网络与生成）`
                  : `首 Token TTFT: ${ttftMs}ms`
              }
            >
              <span className="app-llm-proxy-record__ttft-label">TTFT</span>
              <span>{ttftMs}ms</span>
            </span>
          ) : null}

          {record.statusCode != null ? (
            <span
              className={`app-llm-proxy-record__status-badge ${
                isSuccess
                  ? "app-llm-proxy-record__status-badge--success"
                  : isError
                    ? "app-llm-proxy-record__status-badge--error"
                    : ""
              }`}
            >
              <span className="app-llm-proxy-record__status-dot" />
              {record.statusCode}
            </span>
          ) : (
            <span className="app-llm-proxy-record__status-badge app-llm-proxy-record__status-badge--error">
              <span className="app-llm-proxy-record__status-dot" />
              失败
            </span>
          )}
        </div> : null}
      </div>
    </div>
  );
}

interface Props {
  repositoryPath?: string;
  executionEngine?: SessionExecutionEngine;
  /** 顶栏 Popover 内使用更宽的固定尺寸 */
  variant?: "sidebar" | "popover";
}

export function LlmProxyTrafficPanel({ repositoryPath, executionEngine = "claude", variant = "sidebar" }: Props) {
  const store = getLlmProxyStore(executionEngine);
  const supported = supportsLlmProxy(executionEngine);
  const engineTitle = SESSION_EXECUTION_ENGINE_LABELS[executionEngine].title;
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  const st = snapshot.status;
  const [upstreamDraft, setUpstreamDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [filterKind, setFilterKind] = useState<LlmProxyFilterKind>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(30);
  const [opencodeGo, setOpencodeGo] = useState<
    Pick<OpencodeGoProxyStatus, "enabled" | "running" | "claudeSettingsAligned"> | null
  >(null);
  const opencodeGoRunning = Boolean(opencodeGo?.enabled && opencodeGo?.running);

  useEffect(() => {
    const releaseRecords = store.retainRecords();
    const releaseStdoutIngest = store.retainStdoutIngest();
    return () => {
      releaseStdoutIngest();
      releaseRecords();
    };
  }, [store]);

  useEffect(() => {
    void store.refresh(repositoryPath);
    void getOpencodeGoProxyStatus()
      .then((ocgo) =>
        setOpencodeGo({
          enabled: ocgo.enabled,
          running: ocgo.running,
          claudeSettingsAligned: ocgo.claudeSettingsAligned,
        }),
      )
      .catch(() => setOpencodeGo(null));
  }, [repositoryPath, store]);

  useEffect(() => {
    if (!st) return;
    setUpstreamDraft(st.configuredUpstream ?? "");
  }, [store, st?.configuredUpstream]);

  const handleClear = useCallback(() => {
    void store.clear();
  }, [store]);

  const persistConfig = useCallback(
    async (listening: boolean, upstream: string) => {
      setSaving(true);
      try {
        await store.applyConfig(listening, upstream, repositoryPath);
        const ocgo = await getOpencodeGoProxyStatus().catch(() => null);
        setOpencodeGo(
          ocgo
            ? {
                enabled: ocgo.enabled,
                running: ocgo.running,
                claudeSettingsAligned: ocgo.claudeSettingsAligned,
              }
            : null,
        );
        if (!listening) {
          message.info("已关闭监听");
        }
      } catch (e) {
        message.error(typeof e === "string" ? e : "保存代理配置失败");
      } finally {
        setSaving(false);
      }
    },
    [repositoryPath, store],
  );

  const proxyConflict = useMemo(
    () =>
      resolveAnthropicProxyConflict(
        opencodeGo ?? { enabled: false, running: false, claudeSettingsAligned: false },
        st,
      ),
    [opencodeGo, st],
  );
  const proxyConflictMessage = executionEngine === "claude" ? anthropicProxyConflictMessage(proxyConflict) : null;

  const handleListeningChange = useCallback(
    (checked: boolean) => {
      if (checked && opencodeGoRunning && executionEngine === "claude") {
        const msg = anthropicProxyConflictMessage(
          resolveAnthropicProxyConflict(
            opencodeGo ?? { enabled: true, running: true, claudeSettingsAligned: false },
            { listening: true, running: true },
          ),
        );
        if (msg) {
          message.warning(msg);
        }
      }
      void persistConfig(checked, upstreamDraft);
    },
    [persistConfig, upstreamDraft, opencodeGo, opencodeGoRunning, executionEngine],
  );

  const handleUpstreamBlur = useCallback(() => {
    if (!st?.listening) return;
    const current = (st.configuredUpstream ?? "").trim();
    if (upstreamDraft.trim() === current.trim()) return;
    void persistConfig(true, upstreamDraft);
  }, [persistConfig, st, upstreamDraft]);

  const baseRecords = useMemo(
    () =>
      filterLlmProxyRecordsForDisplay(snapshot.records, {
        hideStreamJsonWhenProxyActive:
          snapshot.status?.listening === true && snapshot.status?.running === true,
      }),
    [snapshot.records, snapshot.status?.listening, snapshot.status?.running],
  );

  const visibleRecords = useMemo(
    () => filterLlmProxyRecordsByPanelQuery(baseRecords, { query: searchQuery, kind: filterKind }),
    [baseRecords, searchQuery, filterKind],
  );

  const summary = useMemo(() => summarizeLlmProxyRecords(visibleRecords), [visibleRecords]);
  useEffect(() => setVisibleLimit(30), [searchQuery, filterKind]);
  const displayedRecords = useMemo(() => visibleRecords.slice(0, visibleLimit), [visibleRecords, visibleLimit]);
  const truncatedCount = useMemo(() => visibleRecords.filter((record) => record.requestTruncated || record.responseTruncated).length, [visibleRecords]);

  const handleExport = useCallback(() => {
    if (visibleRecords.length === 0) return;
    const json = exportLlmProxyRecordsJson(visibleRecords);
    void navigator.clipboard.writeText(json).then(
      () => message.success(`已复制 ${visibleRecords.length} 条记录 JSON`),
      () => message.error("复制失败"),
    );
  }, [visibleRecords]);

  const items = useMemo(
    () =>
      displayedRecords.map((record) => ({
        key: record.id,
        label: <RecordSummary record={record} />,
        children: (
          <div className="app-llm-proxy-record__body">
            <LlmProxyBodyAnalysis record={record} />
            <HttpBodyJsonViewer
              title={isStreamJsonFallbackRecord(record) ? "可见输入（输出日志）" : "请求主体 (Request Body)"}
              rawContent={record.requestBodyPreview}
              byteCount={record.requestBytes}
              isTruncated={record.requestTruncated}
              defaultExpanded
              emptyHint={
                record.requestBytes === 0
                  ? `${record.method} 请求通常无请求体。`
                  : undefined
              }
            />
            <HttpBodyJsonViewer
              title={isStreamJsonFallbackRecord(record) ? "可见输出（输出日志）" : "响应主体 (Response Body)"}
              rawContent={record.responseBodyPreview}
              byteCount={record.responseBytes}
              isTruncated={record.responseTruncated}
              defaultExpanded={false}
              emptyHint={
                record.responseBytes === 0
                  ? `${record.method} 响应无正文或尚未返回。`
                  : undefined
              }
            />
            <div className="app-llm-proxy-record__footer">
              <GlobalOutlined style={{ fontSize: 10, color: "var(--ant-color-text-quaternary)" }} />
              <span className="app-llm-proxy-record__upstream-text">
                {record.upstreamUrl?.trim()
                  ? `转发: ${record.upstreamUrl}`
                  : `上游: ${record.upstream}`}
              </span>
              <span title={record.id}>记录 ID：{record.id}</span>
            </div>
          </div>
        ),
      })),
    [displayedRecords],
  );

  return (
    <div
      className={
        "app-llm-proxy-panel" +
        (variant === "popover" ? " app-llm-proxy-panel--popover" : "")
      }
    >
      <div className="app-llm-proxy-panel__toolbar">
        <div className="app-llm-proxy-panel__toolbar-head">
          <span className="app-llm-proxy-panel__title">LLM 代理 · {engineTitle}</span>
          <div className="app-llm-proxy-panel__toolbar-actions">
            <Button
              title="将当前筛选结果复制为 JSON"
              size="small"
              type="text"
              icon={<ExportOutlined />}
              onClick={handleExport}
              disabled={visibleRecords.length === 0}
              className="app-llm-proxy-panel__export-btn"
            >
              复制 JSON
            </Button>
            <Button
              title="清空"
              size="small"
              type="text"
              danger
              icon={<DeleteOutlined />}
              onClick={handleClear}
              disabled={baseRecords.length === 0}
              className="app-llm-proxy-panel__clear-btn"
            >
              清空
            </Button>
          </div>
        </div>

        {!supported ? <Alert type="info" showIcon title={llmProxyEnvironmentHint(executionEngine)} /> : null}
        {supported && proxyConflictMessage ? (
          <Alert
            type="warning"
            showIcon
            className="app-llm-proxy-panel__conflict-alert"
            message={
              <>
                <span className="app-llm-proxy-panel__conflict-alert-title">OpenCode 代理优先</span>
                {proxyConflictMessage}
              </>
            }
          />
        ) : supported && opencodeGoRunning && (executionEngine === "claude" || executionEngine === "codex" || executionEngine === "codex-rpc") ? (
          <Alert
            type="info"
            showIcon
            className="app-llm-proxy-panel__conflict-alert"
            message={
              <>
                <span className="app-llm-proxy-panel__conflict-alert-title">OpenCode 代理已运行</span>
                {engineTitle} 优先走 OpenCode 代理，请求不会记录在本面板。
              </>
            }
          />
        ) : null}

        <div className="app-llm-proxy-panel__toolbar-body">
          <div className="app-llm-proxy-panel__config-row app-llm-proxy-panel__config-row--switch">
            <span className="app-llm-proxy-panel__route-label">监听</span>
            <div className="app-llm-proxy-panel__config-control">
              <Switch
                size="small"
                checked={st?.listening === true}
                loading={saving}
                disabled={!supported || !st}
                onChange={handleListeningChange}
              />
              <span className="app-llm-proxy-panel__status-label">
                {st?.listening && st?.running ? (
                  <>
                    <span className="app-llm-proxy-panel__status-dot app-llm-proxy-panel__status-dot--active" />
                    监听中
                  </>
                ) : st?.listening ? (
                  "启动中…"
                ) : (
                  <>
                    <span className="app-llm-proxy-panel__status-dot" />
                    未监听
                  </>
                )}
              </span>
            </div>
          </div>
          <div className="app-llm-proxy-panel__config-row">
            <span className="app-llm-proxy-panel__route-label">本地</span>
            <Input
              size="small"
              readOnly
              className="app-llm-proxy-panel__config-input"
              value={
                st?.localProxyUrl ??
                (st?.running && st.port != null
                  ? `http://127.0.0.1:${st.port}`
                  : "开启监听后分配")
              }
            />
          </div>
          <div className="app-llm-proxy-panel__config-row">
            <span className="app-llm-proxy-panel__route-label">上游</span>
            <Input
              size="small"
              className="app-llm-proxy-panel__config-input"
              placeholder={st?.suggestedUpstream || "当前执行环境的上游地址"}
              value={upstreamDraft}
              disabled={saving || !supported || !st}
              onChange={(e) => setUpstreamDraft(e.target.value)}
              onBlur={handleUpstreamBlur}
              onPressEnter={handleUpstreamBlur}
            />
          </div>
          <p className="app-llm-proxy-panel__config-hint">
            {supported ? "上游留空时跟随当前执行环境配置。" : ""}{llmProxyEnvironmentHint(executionEngine)}
          </p>
        </div>

        {baseRecords.length > 0 ? (
          <div className="app-llm-proxy-panel__stats">
            <span className="app-llm-proxy-panel__stat" title="当前列表请求数">
              匹配 {summary.total} / {baseRecords.length} 条
            </span>
            <span className="app-llm-proxy-panel__stat" title="当前执行环境的模型 API 请求">
              {summary.messagesCount} 模型请求
            </span>
            {summary.errorCount > 0 ? (
              <span className="app-llm-proxy-panel__stat app-llm-proxy-panel__stat--error">
                {summary.errorCount} 失败
              </span>
            ) : null}
            {truncatedCount > 0 ? <span className="app-llm-proxy-panel__stat app-llm-proxy-panel__stat--error">{truncatedCount} 条正文截断</span> : null}
            {summary.totalInputTokens + summary.totalOutputTokens > 0 ? (
              <span className="app-llm-proxy-panel__stat" title="仅汇总能从已捕获响应中解析到的 usage，缺失或截断的记录不计入">
                已解析 Token ↑{formatTokenCountShort(summary.totalInputTokens)} ↓
                {formatTokenCountShort(summary.totalOutputTokens)}
              </span>
            ) : null}
            {summary.avgDurationMs != null ? (
              <span className="app-llm-proxy-panel__stat" title="可见记录的平均总耗时">
                均耗时 {summary.avgDurationMs}ms
              </span>
            ) : null}
            {summary.avgRttMs != null ? (
              <span className="app-llm-proxy-panel__stat" title="平均 RTT（至响应头）">
                均 RTT {summary.avgRttMs}ms
              </span>
            ) : null}
            {summary.avgTtfbMs != null &&
            summary.avgRttMs != null &&
            summary.avgTtfbMs !== summary.avgRttMs ? (
              <span className="app-llm-proxy-panel__stat" title="平均 TTFB（body 首字节）">
                均 TTFB {summary.avgTtfbMs}ms
              </span>
            ) : null}
            {summary.avgTtftMs != null ? (
              <span className="app-llm-proxy-panel__stat" title="仅统计流式模型请求的首 Token 延迟">
                流式均 TTFT {summary.avgTtftMs}ms
              </span>
            ) : null}
          </div>
        ) : null}

        {baseRecords.length > 0 ? (
          <div className="app-llm-proxy-panel__filters">
            <Input
              size="small"
              allowClear
              placeholder="搜索请求、响应、路径、模型或 ID"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="app-llm-proxy-panel__search-input"
            />
            <Segmented
              size="small"
              value={filterKind}
              onChange={(v) => setFilterKind(v as LlmProxyFilterKind)}
              options={[
                { label: "全部", value: "all" },
                { label: "模型请求", value: "messages" },
                { label: "错误", value: "errors" },
                { label: "流式", value: "streaming" },
                { label: "截断", value: "truncated" },
              ]}
              className="app-llm-proxy-panel__filter-segmented"
            />
          </div>
        ) : null}
      </div>

      {items.length > 0 ? (
        <div className="app-llm-proxy-panel__list-host" onScroll={(event) => {
          const element = event.currentTarget;
          if (element.scrollHeight - element.scrollTop - element.clientHeight < 120) setVisibleLimit((limit) => Math.min(limit + 30, visibleRecords.length));
        }}>
          <Collapse
            size="small"
            className="app-llm-proxy-panel__list"
            items={items}
          />
          {displayedRecords.length < visibleRecords.length ? <div className="app-llm-proxy-panel__list-footer"><Button size="small" onClick={() => setVisibleLimit((limit) => Math.min(limit + 30, visibleRecords.length))}>加载更多（{displayedRecords.length} / {visibleRecords.length}）</Button></div> : <div className="app-llm-proxy-panel__list-footer">已展示 {displayedRecords.length} 条匹配记录 · 最多保留最近 200 条 · 正文预览可能截断</div>}
        </div>
      ) : baseRecords.length > 0 && visibleRecords.length === 0 ? (
        <div className="app-llm-proxy-panel__empty-container app-llm-proxy-panel__empty-container--filter">
          <span className="app-llm-proxy-panel__empty-title">无匹配记录</span>
          <span className="app-llm-proxy-panel__empty-subtitle">
            调整筛选或搜索条件；当前共 {baseRecords.length} 条已捕获记录。
          </span>
        </div>
      ) : (
        <div className="app-llm-proxy-panel__empty-container">
          <div className="app-llm-proxy-empty-radar">
            <div className="app-llm-proxy-empty-radar__circle app-llm-proxy-empty-radar__circle--1" />
            <div className="app-llm-proxy-empty-radar__circle app-llm-proxy-empty-radar__circle--2" />
            <div className="app-llm-proxy-empty-radar__circle app-llm-proxy-empty-radar__circle--3" />
            <div className="app-llm-proxy-empty-radar__circle app-llm-proxy-empty-radar__circle--4" />
            <div className="app-llm-proxy-empty-radar__dot" />
          </div>

          <span className="app-llm-proxy-panel__empty-title">
            {st?.listening && st?.running ? (
              <>
                等待 LLM 流量
                <span className="app-llm-proxy-panel__pulse-dot" />
              </>
            ) : (
              "未开启监听"
            )}
          </span>

          <span className="app-llm-proxy-panel__empty-subtitle">
            {st?.listening
              ? `使用 ${engineTitle} 发送消息后，显示经过此代理的 API 请求与响应。`
              : supported ? `打开「监听」并配置上游地址后，使用 ${engineTitle} 会话开始捕获。` : llmProxyEnvironmentHint(executionEngine)}
          </span>

          <div className="app-llm-proxy-panel__empty-tip">
            <span className="app-llm-proxy-panel__empty-tip-icon">💡</span>
            <span className="app-llm-proxy-panel__empty-tip-text">
              <strong>捕获范围：</strong>仅记录实际经过此代理的请求；已有会话及其他代理路径可能不会经过这里。正文预览有长度上限，截断后无法从此处恢复完整内容。
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
