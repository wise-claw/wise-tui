import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export const CLAUDE_LLM_PROXY_RECORD_EVENT = "claude-llm-proxy-record";
export const CLAUDE_LLM_PROXY_COUNT_EVENT = "claude-llm-proxy-count";

export interface ClaudeLlmProxyCountEvent {
  executionEngine: SessionExecutionEngine;
  recordCount: number;
}

export interface ClaudeLlmProxyRecord {
  executionEngine?: SessionExecutionEngine;
  id: string;
  timestampMs: number;
  method: string;
  path: string;
  /** 代理实际转发的完整 URL */
  upstreamUrl: string;
  statusCode: number | null;
  requestBodyPreview: string;
  responseBodyPreview: string;
  requestBytes: number;
  responseBytes: number;
  durationMs: number;
  /** 上游 RTT：至 HTTP 响应头返回（毫秒） */
  rttMs?: number | null;
  /** 上游响应 body 首字节（毫秒） */
  firstByteMs?: number | null;
  /** 流式首个 text/thinking token（毫秒） */
  ttftMs?: number | null;
  isStreaming: boolean;
  requestTruncated: boolean;
  responseTruncated: boolean;
  upstream: string;
}

export interface ClaudeLlmProxyStatus {
  listening: boolean;
  running: boolean;
  port: number | null;
  upstream: string;
  recordCount: number;
  localProxyUrl: string | null;
  suggestedUpstream: string;
  /** 为空时跟随执行环境的 Provider 配置。 */
  configuredUpstream?: string | null;
}

export interface ClaudeLlmProxyConfigView extends ClaudeLlmProxyStatus {}

export interface SetClaudeLlmProxyConfigInput {
  executionEngine?: SessionExecutionEngine;
  listening: boolean;
  upstream?: string | null;
  projectPath?: string | null;
}

export async function listClaudeLlmProxyRecords(executionEngine?: SessionExecutionEngine): Promise<ClaudeLlmProxyRecord[]> {
  return invoke<ClaudeLlmProxyRecord[]>("list_claude_llm_proxy_records", { executionEngine });
}

export async function clearClaudeLlmProxyRecords(executionEngine?: SessionExecutionEngine): Promise<void> {
  await invoke("clear_claude_llm_proxy_records", { executionEngine });
}

export async function getClaudeLlmProxyStatus(
  projectPath?: string | null,
  executionEngine?: SessionExecutionEngine,
): Promise<ClaudeLlmProxyStatus> {
  return invoke<ClaudeLlmProxyStatus>("get_claude_llm_proxy_status", {
    projectPath: projectPath?.trim() || null,
    executionEngine,
  });
}

export async function getClaudeLlmProxyConfig(
  projectPath?: string | null,
  executionEngine?: SessionExecutionEngine,
): Promise<ClaudeLlmProxyConfigView> {
  return invoke<ClaudeLlmProxyConfigView>("get_claude_llm_proxy_config", {
    projectPath: projectPath?.trim() || null,
    executionEngine,
  });
}

export async function setClaudeLlmProxyConfig(
  input: SetClaudeLlmProxyConfigInput,
): Promise<ClaudeLlmProxyConfigView> {
  return invoke<ClaudeLlmProxyConfigView>("set_claude_llm_proxy_config", {
    input: {
      executionEngine: input.executionEngine,
      listening: input.listening,
      upstream: input.upstream?.trim() || null,
      projectPath: input.projectPath?.trim() || null,
    },
  });
}

export async function setClaudeLlmProxyRecordsStream(
  active: boolean,
  executionEngine?: SessionExecutionEngine,
): Promise<void> {
  await invoke("set_claude_llm_proxy_records_stream", { active, executionEngine });
}

export async function subscribeClaudeLlmProxyCount(
  onCount: (event: ClaudeLlmProxyCountEvent) => void,
): Promise<UnlistenFn> {
  return listen<ClaudeLlmProxyCountEvent>(CLAUDE_LLM_PROXY_COUNT_EVENT, (ev) => {
    if (ev.payload) onCount(ev.payload);
  });
}

export async function subscribeClaudeLlmProxyRecords(
  onRecord: (record: ClaudeLlmProxyRecord) => void,
): Promise<UnlistenFn> {
  return listen<ClaudeLlmProxyRecord>(CLAUDE_LLM_PROXY_RECORD_EVENT, (ev) => {
    if (ev.payload) onRecord(ev.payload);
  });
}
