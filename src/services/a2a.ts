import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  A2aAuthConfig,
  A2aConsoleTarget,
  A2aMessage,
  A2aPart,
  A2aPeerAgent,
  A2aPushNotificationRecord,
  A2aRemoteAgent,
  A2aSendMessageInput,
  A2aServerConfig,
  A2aServerStatus,
  A2aTaskEventPayload,
  A2aTaskRecord,
  A2aTaskState,
  DiscoveredA2aAgentCard,
  LocalA2aCardsPayload,
  SaveA2aRemoteAgentInput,
} from "../types/a2a";

export const A2A_TASK_EVENT = "wise-a2a-task-event";

// ── Tauri IPC Wrappers ──

export async function listA2aRemoteAgents(enabledOnly = false): Promise<A2aRemoteAgent[]> {
  return invoke<A2aRemoteAgent[]>("a2a_list_remote_agents", { enabledOnly });
}

export async function listA2aGlobalPeers(enabledOnly = false): Promise<A2aPeerAgent[]> {
  return invoke<A2aPeerAgent[]>("a2a_list_global_peers", { enabledOnly });
}

export async function discoverA2aRemoteAgent(
  url: string,
  auth?: A2aAuthConfig,
): Promise<DiscoveredA2aAgentCard> {
  return invoke<DiscoveredA2aAgentCard>("a2a_discover_remote_agent", {
    input: { url, auth },
  });
}

export async function saveA2aRemoteAgent(
  input: SaveA2aRemoteAgentInput,
): Promise<A2aRemoteAgent> {
  return invoke<A2aRemoteAgent>("a2a_save_remote_agent", { input });
}

export async function deleteA2aRemoteAgent(agentId: string): Promise<void> {
  return invoke<void>("a2a_delete_remote_agent", { agentId });
}

export async function refreshA2aRemoteAgent(agentId: string): Promise<A2aRemoteAgent> {
  return invoke<A2aRemoteAgent>("a2a_refresh_remote_agent", { agentId });
}

export async function sendA2aMessage(input: A2aSendMessageInput): Promise<A2aTaskRecord> {
  return invoke<A2aTaskRecord>("a2a_send_message", { input });
}

export async function listA2aTasks(options?: {
  direction?: "outbound" | "inbound";
  remoteAgentId?: string;
  limit?: number;
}): Promise<A2aTaskRecord[]> {
  return invoke<A2aTaskRecord[]>("a2a_list_tasks", {
    direction: options?.direction ?? null,
    remoteAgentId: options?.remoteAgentId ?? null,
    limit: options?.limit ?? 80,
  });
}

export async function getA2aTask(
  taskId: string,
  refreshRemote = false,
): Promise<A2aTaskRecord> {
  return invoke<A2aTaskRecord>("a2a_get_task", { taskId, refreshRemote });
}

export async function cancelA2aTask(taskId: string): Promise<A2aTaskRecord> {
  return invoke<A2aTaskRecord>("a2a_cancel_task", { taskId });
}

export async function clearFinishedA2aTasks(
  direction?: "outbound" | "inbound",
): Promise<number> {
  return invoke<number>("a2a_clear_finished_tasks", { direction: direction ?? null });
}

export async function listA2aPushConfigs(
  taskId: string,
): Promise<A2aPushNotificationRecord[]> {
  return invoke<A2aPushNotificationRecord[]>("a2a_list_push_configs", { taskId });
}

export async function getA2aServerConfig(): Promise<A2aServerConfig> {
  return invoke<A2aServerConfig>("a2a_get_server_config");
}

export async function saveA2aServerConfig(
  config: A2aServerConfig,
): Promise<A2aServerConfig> {
  return invoke<A2aServerConfig>("a2a_save_server_config", { config });
}

export async function getA2aServerStatus(): Promise<A2aServerStatus> {
  return invoke<A2aServerStatus>("a2a_server_status");
}

export async function startA2aServer(): Promise<A2aServerStatus> {
  return invoke<A2aServerStatus>("a2a_server_start");
}

export async function stopA2aServer(): Promise<A2aServerStatus> {
  return invoke<A2aServerStatus>("a2a_server_stop");
}

export async function getLocalA2aAgentCards(): Promise<LocalA2aCardsPayload> {
  return invoke<LocalA2aCardsPayload>("a2a_get_local_agent_cards");
}

export async function onA2aTaskEvent(
  handler: (payload: A2aTaskEventPayload) => void,
): Promise<() => void> {
  return listen<A2aTaskEventPayload>(A2A_TASK_EVENT, (event) => {
    handler(event.payload);
  });
}

// ── Pure Normalization & Display Helpers ──

export interface A2aTaskStateMeta {
  label: string;
  color: string;
  terminal: boolean;
}

export function a2aTaskStateMeta(state: A2aTaskState | string): A2aTaskStateMeta {
  switch (state) {
    case "submitted":
      return { label: "已提交", color: "default", terminal: false };
    case "working":
      return { label: "执行中", color: "processing", terminal: false };
    case "input-required":
      return { label: "等待补充输入", color: "warning", terminal: false };
    case "completed":
      return { label: "已完成", color: "success", terminal: true };
    case "canceled":
      return { label: "已取消", color: "default", terminal: true };
    case "failed":
      return { label: "失败", color: "error", terminal: true };
    case "rejected":
      return { label: "已拒绝", color: "error", terminal: true };
    case "auth-required":
      return { label: "需鉴权", color: "warning", terminal: false };
    default:
      return { label: "未知", color: "default", terminal: false };
  }
}

export function a2aAuthLabel(authType: string): string {
  switch (authType) {
    case "bearer":
      return "Bearer Token";
    case "api_key":
      return "API Key";
    case "custom_header":
      return "自定义请求头";
    default:
      return "无鉴权";
  }
}

export function formatA2aDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return "-";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

export function extractTextFromA2aParts(parts: A2aPart[] | undefined): string {
  if (!Array.isArray(parts)) return "";
  const chunks: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if (part.kind === "text" && typeof part.text === "string" && part.text.trim()) {
      chunks.push(part.text);
    } else if (part.kind === "data" && part.data !== undefined && part.data !== null) {
      try {
        chunks.push(JSON.stringify(part.data, null, 2));
      } catch {
        // ignore unserializable data
      }
    } else if (part.kind === "file" && part.file) {
      const label = part.file.name || part.file.uri || "附件";
      chunks.push(`[文件: ${label}]`);
    }
  }
  return chunks.join("\n");
}

export function extractTextFromA2aMessage(message: A2aMessage): string {
  return extractTextFromA2aParts(message.parts);
}

export function generateA2aSecretToken(bytes = 24): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const buf = new Uint8Array(bytes);
    crypto.getRandomValues(buf);
    let out = "wise_a2a_";
    for (let i = 0; i < buf.length; i++) {
      out += alphabet[buf[i] % alphabet.length];
    }
    return out;
  }
  return `wise_a2a_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

export interface A2aIntegrationSnippets {
  discoverCurl: string;
  rpcSendCurl: string;
  rpcStreamCurl: string;
  restSendCurl: string;
}

export function buildA2aIntegrationSnippets(input: {
  cardUrl: string;
  rpcUrl: string;
  restUrl: string;
  authMode: string;
}): A2aIntegrationSnippets {
  const authHeader =
    input.authMode === "bearer"
      ? ` \\\n  -H "Authorization: Bearer <YOUR_TOKEN>"`
      : input.authMode === "api_key"
        ? ` \\\n  -H "X-API-Key: <YOUR_API_KEY>"`
        : "";

  const discoverCurl = `curl -sS "${input.cardUrl}" | jq .`;

  const rpcSendCurl = `curl -sS -X POST "${input.rpcUrl}" \\
  -H "Content-Type: application/json"${authHeader} \\
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "message/send",
    "params": {
      "message": {
        "role": "user",
        "contextId": "ctx-demo-1",
        "parts": [{ "kind": "text", "text": "你好，请分析当前项目的技术栈" }]
      },
      "configuration": { "blocking": true }
    }
  }'`;

  const rpcStreamCurl = `curl -N -X POST "${input.rpcUrl}" \\
  -H "Content-Type: application/json" \\
  -H "Accept: text/event-stream"${authHeader} \\
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "message/stream",
    "params": {
      "message": {
        "role": "user",
        "contextId": "ctx-demo-1",
        "parts": [{ "kind": "text", "text": "请执行代码安全扫描并流式汇报进度" }]
      }
    }
  }'`;

  const restSendCurl = `curl -sS -X POST "${input.restUrl}/message:send" \\
  -H "Content-Type: application/json"${authHeader} \\
  -d '{
    "message": {
      "role": "user",
      "contextId": "ctx-rest-1",
      "parts": [{ "kind": "text", "text": "通过 HTTP+JSON REST 绑定发起任务" }]
    },
    "configuration": { "blocking": true }
  }'`;

  return {
    discoverCurl,
    rpcSendCurl,
    rpcStreamCurl,
    restSendCurl,
  };
}

export function buildLocalAgentA2aTarget(
  agent: { id: string; name: string; scope?: string },
  baseUrl?: string | null,
): A2aConsoleTarget {
  const cleanBase = (baseUrl || "http://127.0.0.1:9321").replace(/\/+$/, "");
  return {
    id: `local:${agent.id}`,
    name: agent.name,
    endpointUrl: `${cleanBase}/a2a/agents/${agent.id}`,
    cardUrl: `${cleanBase}/a2a/agents/${agent.id}/.well-known/agent-card.json`,
    source: "local",
    scope: agent.scope ?? "global",
    streaming: true,
  };
}

export function buildGlobalA2aSessionPromptBlock(
  peers: readonly A2aPeerAgent[],
  excludeLocalAgentId?: string | null,
): string | null {
  const active = peers.filter(
    (p) =>
      p.enabled &&
      p.exposed &&
      (!excludeLocalAgentId || p.localAgentId !== excludeLocalAgentId),
  );
  if (active.length === 0) return null;

  const lines = active.slice(0, 20).map((p) => {
    const refId = p.localAgentId || p.id;
    const kindLabel =
      p.source === "local"
        ? p.scope === "global"
          ? "Wise全局智能体"
          : "Wise仓库智能体"
        : "外部A2A智能体";
    const skillNames = (p.skills ?? [])
      .map((s) => s.name?.trim() || s.id?.trim())
      .filter(Boolean)
      .slice(0, 5);
    const skillNote = skillNames.length > 0 ? ` · 技能：${skillNames.join("、")}` : "";
    const desc = p.description?.trim() ? `：${p.description.trim()}` : "";
    return `- **${p.name}** (\`${refId}\` · ${kindLabel}${skillNote})${desc}`;
  });

  return [
    "# Wise A2A 全局智能体网络",
    "",
    "当前工作台已启用标准 Agent2Agent (A2A) 全局联通总线，你可在任何会话中跨仓库/跨工作区调用下列智能体协作：",
    ...lines,
    "",
    "调用方式（终端命令）：",
    "- 查询实时节点列表：`wise a2a peers`",
    "- 委派协作任务：`wise a2a send '{\"agentId\":\"<目标智能体ID或名称>\",\"message\":\"任务说明\",\"contextId\":\"可选多轮会话ID\",\"blocking\":true}'`",
    "- 查询异步任务进度：`wise a2a task '{\"taskId\":\"<任务ID>\"}'`",
  ].join("\n");
}

export async function loadGlobalA2aSessionPromptBlock(
  excludeLocalAgentId?: string | null,
): Promise<string | null> {
  try {
    const peers = await listA2aGlobalPeers(true);
    return buildGlobalA2aSessionPromptBlock(peers, excludeLocalAgentId);
  } catch {
    return null;
  }
}

export function formatA2aError(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message.trim()) return rec.message;
    if (typeof rec.error === "string" && rec.error.trim()) return rec.error;
  }
  return "A2A 请求执行失败";
}
