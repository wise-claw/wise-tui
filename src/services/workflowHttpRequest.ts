import type { WorkflowGraphNode, WorkflowGraphNodeData } from "../types";
import type {
  WorkflowHttpHeader,
  WorkflowHttpMethod,
  WorkflowHttpRequestConfig,
} from "../types/workflowNodes";
import { DEFAULT_WORKFLOW_HTTP_CONFIG } from "../types/workflowNodes";
import { applyWorkflowVariableSubstitution } from "../utils/workflowVariables";
import type { BranchEvaluationContext } from "./workflowBranchEvaluation";

const VALID_METHODS = new Set<WorkflowHttpMethod>(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export function normalizeHttpHeaders(raw: unknown): WorkflowHttpHeader[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkflowHttpHeader[] = [];
  raw.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const rec = item as Record<string, unknown>;
    const key = typeof rec.key === "string" ? rec.key.trim() : "";
    const value = typeof rec.value === "string" ? rec.value : "";
    if (!key) return;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `hdr-${index + 1}`;
    out.push({ id, key, value });
  });
  return out;
}

export function httpConfigFromNodeData(data: WorkflowGraphNodeData): WorkflowHttpRequestConfig {
  const method =
    typeof data.httpMethod === "string" && VALID_METHODS.has(data.httpMethod as WorkflowHttpMethod)
      ? (data.httpMethod as WorkflowHttpMethod)
      : DEFAULT_WORKFLOW_HTTP_CONFIG.method;
  const url = typeof data.httpUrl === "string" ? data.httpUrl.trim() : "";
  const headers = Array.isArray(data.httpHeaders)
    ? normalizeHttpHeaders(data.httpHeaders)
    : DEFAULT_WORKFLOW_HTTP_CONFIG.headers.map((h) => ({ ...h }));
  const body = typeof data.httpBody === "string" ? data.httpBody : "";
  const timeoutSeconds =
    typeof data.httpTimeoutSeconds === "number" && Number.isFinite(data.httpTimeoutSeconds) && data.httpTimeoutSeconds > 0
      ? Math.min(3600, Math.round(data.httpTimeoutSeconds))
      : DEFAULT_WORKFLOW_HTTP_CONFIG.timeoutSeconds;
  const responseVariable =
    typeof data.httpResponseVariable === "string" && data.httpResponseVariable.trim()
      ? data.httpResponseVariable.trim()
      : undefined;
  const continueOnError = Boolean(data.httpContinueOnError);
  return {
    method,
    url,
    headers,
    body,
    timeoutSeconds,
    responseVariable,
    continueOnError,
  };
}

export function serializeHttpConfigToNodeData(config: WorkflowHttpRequestConfig): Partial<WorkflowGraphNodeData> {
  return {
    httpMethod: config.method,
    httpUrl: config.url.trim(),
    httpHeaders: normalizeHttpHeaders(config.headers),
    httpBody: config.body,
    ...(config.timeoutSeconds ? { httpTimeoutSeconds: config.timeoutSeconds } : {}),
    ...(config.responseVariable?.trim() ? { httpResponseVariable: config.responseVariable.trim() } : {}),
    httpContinueOnError: Boolean(config.continueOnError),
  };
}

export function renderHttpRequestSpec(config: WorkflowHttpRequestConfig, ctx: BranchEvaluationContext): {
  method: WorkflowHttpMethod;
  url: string;
  headers: Array<{ key: string; value: string }>;
  body: string;
} {
  const scopeVars: Record<string, string> = {
    ...ctx.variables,
    ...(ctx.taskContent !== undefined ? { task_content: ctx.taskContent } : {}),
    ...(ctx.lastOutput !== undefined ? { last_output: ctx.lastOutput } : {}),
  };
  return {
    method: config.method,
    url: applyWorkflowVariableSubstitution(config.url, scopeVars),
    headers: config.headers.map((h) => ({
      key: h.key,
      value: applyWorkflowVariableSubstitution(h.value, scopeVars),
    })),
    body: applyWorkflowVariableSubstitution(config.body, scopeVars),
  };
}

export function renderHttpExecutionBlock(config: WorkflowHttpRequestConfig, ctx: BranchEvaluationContext): string {
  const spec = renderHttpRequestSpec(config, ctx);
  const lines: string[] = [
    `【HTTP 请求节点】`,
    `- 方法：${spec.method}`,
    `- 地址：${spec.url || "（未配置 URL）"}`,
  ];
  if (spec.headers.length > 0) {
    lines.push("- 请求头：");
    spec.headers.forEach((h) => lines.push(`  - ${h.key}: ${h.value}`));
  }
  if (spec.body.trim() && spec.method !== "GET") {
    lines.push("- 请求体：", "```json", spec.body.trim(), "```");
  }
  if (config.timeoutSeconds) {
    lines.push(`- 超时时间：${config.timeoutSeconds} 秒`);
  }
  if (config.responseVariable) {
    lines.push(`- 响应绑定变量：\`{{${config.responseVariable}}}\``);
  }
  if (config.continueOnError) {
    lines.push("- 失败策略：忽略异常继续下游执行");
  }
  return lines.join("\n");
}

export function formatHttpPassthroughBlockFromNode(node: WorkflowGraphNode, ctx: BranchEvaluationContext): string {
  return renderHttpExecutionBlock(httpConfigFromNodeData(node.data), ctx);
}

export function summarizeHttpConfig(config: WorkflowHttpRequestConfig): string {
  const urlText = config.url.trim();
  if (!urlText) return `${config.method} · 未配置地址`;
  const shortUrl = urlText.length > 30 ? `${urlText.slice(0, 30)}…` : urlText;
  return `${config.method} ${shortUrl}`;
}
