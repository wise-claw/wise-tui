/** 会话全链路分析记录层（见 design/session-data-link-observability/）。 */

export type SessionLinkLayer =
  | "input"
  | "model_input"
  | "protocol"
  | "tool"
  | "hook"
  | "skill"
  | "mcp"
  | "subagent"
  | "http"
  | "fcc_upstream";

export type SessionLinkObservedSource =
  | "memory"
  | "jsonl"
  | "inferred"
  | "llm_proxy"
  | "fcc_trace"
  | "opencode_go_proxy";

export type ModelInputScope = "model_request" | "agent_request" | "context_fragment" | "visible_context";

export interface SessionLinkRecord {
  id: string;
  timestampMs: number;
  layer: SessionLinkLayer;
  kind: string;
  turnIndex: number;
  summary: string;
  detail?: string;
  observed: boolean;
  source: SessionLinkObservedSource;
  messageId?: number;
  toolName?: string;
  status?: string;
  /** 未裁剪的结构化原始载荷。 */
  payload?: unknown;
  rawJsonlLine?: string;
  timestampEstimated?: boolean;
  toolUseId?: string;
  httpTraceId?: string;
  inputScope?: ModelInputScope;
  inputTruncated?: boolean;
  refs?: {
    sequenceEventId?: string;
    jsonlLineNo?: number;
    llmProxyRecordId?: string;
    fccTraceId?: string;
    opencodeGoProxyTraceId?: string;
  };
}

export interface SessionLinkExportBundle {
  exportedAt: string;
  session: {
    wiseTabSessionId?: string;
    claudeSessionId?: string | null;
    repositoryPath?: string;
  };
  records: SessionLinkRecord[];
  /** 完整导出的源快照；元数据导出移除此字段。 */
  rawSources?: {
    messages: readonly unknown[];
    jsonlLines: readonly string[];
    llmProxyRecords: readonly unknown[];
    fccTraces: readonly unknown[];
    opencodeGoProxyTraces: readonly unknown[];
  };
  sources: {
    messageCount: number;
    jsonlTailLines: number;
    llmProxyRecordCount: number;
    fccTraceCount: number;
    opencodeGoProxyTraceCount: number;
    inferredHttpCount: number;
    observedHttpCount: number;
  };
}
