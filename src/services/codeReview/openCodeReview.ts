import { invoke } from "@tauri-apps/api/core";
import type { CodeReviewDiffPayload, CodeReviewParsedResult } from "../../types/codeReview";
import { sortCodeReviewFindings } from "./parseCodeReviewResult";

export interface OpenCodeReviewStatus {
  installed: boolean; version: string | null; path: string | null;
  configured?: boolean; model?: string | null;
}
export interface OpenCodeReviewModelSource { id: string; label: string; model: string; protocol: string }
export interface OpenCodeReviewManualModel { protocol: string; baseUrl: string; model: string; apiKey: string }
export const getOpenCodeReviewStatus = (repositoryPath?: string) => invoke<OpenCodeReviewStatus>("open_code_review_status", { repositoryPath: repositoryPath ?? null });
export const getOpenCodeReviewModelSources = () => invoke<OpenCodeReviewModelSource[]>("open_code_review_setup_sources");
export const addOpenCodeReviewConfiguration = (args: {
  repositoryPath: string; sourceId?: string; manual?: OpenCodeReviewManualModel;
}) => invoke<void>("open_code_review_setup", { args });
export const cancelOpenCodeReview = (invocationKey: string) => invoke<boolean>("open_code_review_cancel", { invocationKey });

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }

/** Adapt OCR's published JSON contract, rather than treating an empty/malformed reply as approval. */
export function parseOpenCodeReviewResult(raw: unknown): CodeReviewParsedResult {
  const result = record(raw);
  if (!result || !["success", "complete", "completed_with_warnings"].includes(text(result.status))) {
    throw new Error(`Open Code Review 未完成完整审查：${text(result?.message) || text(result?.status) || "结果格式无效"}`);
  }
  const manifest = record(result.manifest);
  if (manifest && (manifest.schema_version !== "ocr.run-manifest/v1" || manifest.terminal_state !== "complete" || manifest.run_failure)) {
    throw new Error("Open Code Review 审查覆盖不完整，请检查配置或失败文件后重试");
  }
  const coverage = record(manifest?.coverage);
  if (Array.isArray(coverage?.failed) && coverage.failed.length > 0) throw new Error("Open Code Review 存在未完成审查的文件");
  if (result.comments != null && !Array.isArray(result.comments)) throw new Error("Open Code Review comments 格式无效");
  if (!("comments" in result)) throw new Error("Open Code Review 结果缺少 comments");
  const comments: unknown[] = Array.isArray(result.comments) ? result.comments : [];
  const findings = sortCodeReviewFindings(comments.map((item) => {
    const comment = record(item);
    const path = text(comment?.path).replace(/\\/g, "/").replace(/^\.\//, "");
    const detail = text(comment?.content);
    if (!path || !detail || path.startsWith("/") || /^[a-z]:\//i.test(path) || path.split("/").includes("..")) {
      throw new Error("Open Code Review 返回了无效的问题位置或说明");
    }
    const severity = text(comment?.severity).toUpperCase();
    const line = comment?.start_line;
    return {
      path, detail, title: detail.split("\n").find((s) => s.trim())!.slice(0, 120),
      severity: ["CRITICAL", "HIGH", "MEDIUM", "LOW"].includes(severity) ? severity : "MEDIUM",
      confidence: "MEDIUM",
      line: typeof line === "number" && Number.isInteger(line) && line > 0 ? line : null,
      fix: text(comment?.suggestion_code),
    };
  }));
  const openQuestions = Array.isArray(result.warnings) ? result.warnings.map((w) => text(record(w)?.message)).filter(Boolean) : [];
  const recommendation = findings.some((f) => f.severity === "CRITICAL" || f.severity === "HIGH")
    ? "REQUEST_CHANGES" : findings.length || openQuestions.length ? "COMMENT" : "APPROVE";
  return { recommendation, summary: `Open Code Review：${findings.length ? `发现 ${findings.length} 项问题` : "未发现问题"}`, findings, openQuestions };
}

export async function runOpenCodeReview(input: {
  diff: CodeReviewDiffPayload;
  timeoutMs?: number;
  onInvocationKey?: (key: string) => void;
}): Promise<CodeReviewParsedResult> {
  const invocationKey = `ocr-${crypto.randomUUID()}`;
  const baseRef =
    input.diff.scope === "branch" || input.diff.scope === "commit"
      ? input.diff.headRef || input.diff.baseRef
      : null;
  const pending = invoke<unknown>("open_code_review_run", { args: {
    repositoryPath: input.diff.repositoryPath, scope: input.diff.scope,
    baseRef,
    expectedTree: input.diff.sourceTree ?? (input.diff.scope === "staged" ? input.diff.headRef : null),
    invocationKey, timeoutMs: input.timeoutMs ?? 180_000,
  } });
  input.onInvocationKey?.(invocationKey);
  return parseOpenCodeReviewResult(await pending);
}
