import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { isTauriIpcAlive } from "../utils/tauriEnv";
import { upsertEvalCase } from "./harnessEvalGate";
import {
  acceptWorktreeInboxTask,
  createWorktreeInboxTask,
  executeWorktreeInboxTask,
  inspectWorktreeInboxDiff,
  listWorktreeInboxTasks,
  type AcceptWorktreeInboxResult,
  type WorktreeInboxDiffPreview,
  type WorktreeInboxTask,
} from "./worktreeInbox";
import { runWorktreeUiRegression } from "./worktreePreview";

export const INCIDENT_PIPELINE_CHANGED_EVENT = "wise-incident-pipeline-changed";
const CHROME_DEVTOOLS_ISSUE_EVENT = "chrome-devtools-issue";

const ACTIONABLE_CHROME_ISSUE_KINDS = new Set([
  "page-error",
  "console-error",
  "network-http",
  "network-failed",
  "page-crash",
  "blank-screen",
  "vitals-alert",
  "synthetic-check",
]);

export type IncidentStage =
  | "sensed"
  | "reproducing"
  | "fixing"
  | "regressing"
  | "ready_for_review"
  | "resolved"
  | "failed"
  | "dismissed";

export interface IncidentPipelineRun {
  id: string;
  repositoryPath: string;
  fingerprint: string;
  source: string;
  kind: string;
  severity: "critical" | "error" | "warning";
  title: string;
  message: string;
  pageUrl: string | null;
  origSourceLocation: string | null;
  trailText: string | null;
  evidencePath: string | null;
  occurrenceCount: number;
  stage: IncidentStage;
  engine: string | null;
  worktreeTaskId: string | null;
  verificationRunId: string | null;
  reproSummary: string | null;
  regressionPassed: boolean | null;
  regressionDetail: string | null;
  evalCaseId: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
}

export interface IncidentPipelineSummary {
  total: number;
  sensed: number;
  active: number;
  readyForReview: number;
  resolved: number;
  failed: number;
  dismissed: number;
}

export interface IncidentUrlProbeResult {
  url: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
}

export interface IngestIncidentSignalInput {
  repositoryPath: string;
  source?: string;
  kind: string;
  title?: string | null;
  message: string;
  pageUrl?: string | null;
  evidencePath?: string | null;
}

export async function ingestIncidentSignal(
  input: IngestIncidentSignalInput,
): Promise<IncidentPipelineRun> {
  return invoke<IncidentPipelineRun>("incident_ingest_signal", {
    input: {
      repositoryPath: input.repositoryPath,
      source: input.source ?? "manual",
      kind: input.kind,
      title: input.title ?? null,
      message: input.message,
      pageUrl: input.pageUrl ?? null,
      evidencePath: input.evidencePath ?? null,
    },
  });
}

export async function listIncidentRuns(params?: {
  repositoryPath?: string | null;
  stageFilter?: IncidentStage | "all" | null;
  limit?: number;
}): Promise<IncidentPipelineRun[]> {
  if (!isTauriIpcAlive()) return [];
  return invoke<IncidentPipelineRun[]>("incident_list_runs", {
    repositoryPath: params?.repositoryPath ?? null,
    stageFilter: params?.stageFilter ?? null,
    limit: params?.limit ?? 80,
  });
}

export async function getIncidentSummary(
  repositoryPath?: string | null,
): Promise<IncidentPipelineSummary> {
  if (!isTauriIpcAlive()) {
    return {
      total: 0,
      sensed: 0,
      active: 0,
      readyForReview: 0,
      resolved: 0,
      failed: 0,
      dismissed: 0,
    };
  }
  return invoke<IncidentPipelineSummary>("incident_get_summary", {
    repositoryPath: repositoryPath ?? null,
  });
}

export async function updateIncidentStage(input: {
  incidentId: string;
  stage: IncidentStage;
  engine?: string | null;
  worktreeTaskId?: string | null;
  verificationRunId?: string | null;
  reproSummary?: string | null;
  regressionPassed?: boolean | null;
  regressionDetail?: string | null;
  evalCaseId?: string | null;
  errorMessage?: string | null;
}): Promise<IncidentPipelineRun> {
  return invoke<IncidentPipelineRun>("incident_update_stage", {
    input: {
      incidentId: input.incidentId,
      stage: input.stage,
      engine: input.engine ?? null,
      worktreeTaskId: input.worktreeTaskId ?? null,
      verificationRunId: input.verificationRunId ?? null,
      reproSummary: input.reproSummary ?? null,
      regressionPassed: input.regressionPassed ?? null,
      regressionDetail: input.regressionDetail ?? null,
      evalCaseId: input.evalCaseId ?? null,
      errorMessage: input.errorMessage ?? null,
    },
  });
}

export async function probeIncidentUrl(url: string): Promise<IncidentUrlProbeResult> {
  return invoke<IncidentUrlProbeResult>("incident_probe_url", { url });
}

export async function dismissIncidentRun(incidentId: string): Promise<IncidentPipelineRun> {
  return invoke<IncidentPipelineRun>("incident_dismiss_run", { incidentId });
}

export async function resolveIncidentRun(incidentId: string): Promise<IncidentPipelineRun> {
  return invoke<IncidentPipelineRun>("incident_resolve_run", { incidentId });
}

export async function subscribeIncidentPipelineChanged(
  handler: (payload: { repositoryPath?: string }) => void,
): Promise<() => void> {
  if (!isTauriIpcAlive()) return () => {};
  return listen<{ repositoryPath?: string }>(INCIDENT_PIPELINE_CHANGED_EVENT, (ev) => {
    handler(ev.payload ?? {});
  });
}

/**
 * 实时感知桥接：订阅 Chrome DevTools Monitor 异常事件，自动过滤可修复异常并入库去重。
 */
export async function subscribeChromeDevtoolsToIncidents(
  resolveRepositoryPath: () => string | null,
  onIngested?: (run: IncidentPipelineRun) => void,
): Promise<() => void> {
  if (!isTauriIpcAlive()) return () => {};
  return listen<{
    kind?: string;
    message?: string;
    url?: string;
    evidencePath?: string;
  }>(CHROME_DEVTOOLS_ISSUE_EVENT, (ev) => {
    const payload = ev.payload;
    if (!payload?.kind || !payload?.message) return;
    if (!ACTIONABLE_CHROME_ISSUE_KINDS.has(payload.kind)) return;
    const repo = resolveRepositoryPath()?.trim();
    if (!repo) return;
    void ingestIncidentSignal({
      repositoryPath: repo,
      source: "chrome_devtools",
      kind: payload.kind,
      message: payload.message,
      pageUrl: payload.url ?? null,
      evidencePath: payload.evidencePath ?? null,
    })
      .then((run) => onIngested?.(run))
      .catch(() => {});
  });
}

export function buildIncidentFixPrompt(
  incident: IncidentPipelineRun,
  reproSummary?: string | null,
): string {
  const lines = [
    `请完成以下线上/页面异常的「复现 → 根因定位 → 修复 → 回归测试」闭环：`,
    `- 异常类型：${incident.kind}（严重度：${incident.severity}，累计出现 ${incident.occurrenceCount} 次）`,
    `- 异常详情：${incident.message}`,
  ];
  if (incident.pageUrl) lines.push(`- 触发页面 URL：${incident.pageUrl}`);
  if (incident.origSourceLocation) {
    lines.push(`- SourceMap 源码定位：${incident.origSourceLocation}`);
  }
  if (incident.trailText) lines.push(`- 触发前操作轨迹：${incident.trailText}`);
  if (incident.evidencePath) lines.push(`- 截屏证据路径：${incident.evidencePath}`);
  if (reproSummary) lines.push(`- 探活复现信息：${reproSummary}`);
  lines.push(
    "",
    "执行要求：",
    "1. 先定位根因并尽量补充最小复现/回归单元测试；",
    "2. 在当前隔离 Worktree 中完成最小、干净的修复，避免无关改动；",
    "3. 修复后运行相关类型检查与单测，确认问题彻底解决。",
  );
  return lines.join("\n");
}

/**
 * 串联执行「复现 → 隔离 Worktree 修复 → M1 硬验证 + URL 复检回归 → 投递异步验收收件箱」全链路。
 */
export async function runIncidentSenseToRegressLoop(params: {
  incident: IncidentPipelineRun;
  engine: SessionExecutionEngine;
  model?: string | null;
}): Promise<IncidentPipelineRun> {
  const { incident, engine, model } = params;
  try {
    // 1. 复现阶段：若存在 URL 先做一次 HTTP 探活采集复现状态
    await updateIncidentStage({
      incidentId: incident.id,
      stage: "reproducing",
      engine,
      errorMessage: null,
    });

    let reproSummary = "已汇总异常堆栈、SourceMap 位置与操作轨迹";
    if (incident.pageUrl && /^https?:\/\//i.test(incident.pageUrl)) {
      const probe = await probeIncidentUrl(incident.pageUrl).catch(() => null);
      if (probe) {
        reproSummary = probe.ok
          ? `复现前探活 ${probe.url} 返回 HTTP ${probe.statusCode}（${probe.latencyMs}ms）`
          : `复现前探活 ${probe.url} 异常：${probe.error ?? "不可达"}（${probe.latencyMs}ms）`;
      }
    }

    // 2. 修复阶段：创建隔离 Worktree 任务并执行引擎修复 + M1 硬验证门闸
    const fixPrompt = buildIncidentFixPrompt(incident, reproSummary);
    const wtTask = await createWorktreeInboxTask({
      repositoryPath: incident.repositoryPath,
      title: `[闭环修复] ${incident.title}`.slice(0, 64),
      prompt: fixPrompt,
      engine,
      model: model ?? null,
    });

    await updateIncidentStage({
      incidentId: incident.id,
      stage: "fixing",
      engine,
      worktreeTaskId: wtTask.id,
      reproSummary,
      errorMessage: null,
    });

    const executedTask = await executeWorktreeInboxTask(wtTask);

    // 3. 回归阶段：汇总 M1 硬验证门闸 + 目标 URL 二次探活复检
    await updateIncidentStage({
      incidentId: incident.id,
      stage: "regressing",
      worktreeTaskId: executedTask.id,
      verificationRunId: executedTask.verificationRunId,
      errorMessage: null,
    });

    const regressionParts: string[] = [];
    let urlOk = true;
    if (executedTask.gatePassed === true) {
      regressionParts.push("M1 硬验证门闸：通过");
    } else if (executedTask.gatePassed === false) {
      regressionParts.push("M1 硬验证门闸：未通过");
    } else {
      regressionParts.push("M1 硬验证门闸：未配置/跳过");
    }

    // 优先在隔离 Worktree 随机端口拉起真实预览 + Stagehand UI 回归；若非前端项目则回退 URL 探活
    let uiRegressed = false;
    if (executedTask.status === "ready_for_review" && incident.pageUrl && /^https?:\/\//i.test(incident.pageUrl)) {
      let targetPath = "/";
      try {
        const parsed = new URL(incident.pageUrl);
        targetPath = `${parsed.pathname}${parsed.search}` || "/";
      } catch {
        targetPath = "/";
      }
      const uiRes = await runWorktreeUiRegression({
        task: executedTask,
        targetPath,
        readyTimeoutMs: 18_000,
      }).catch(() => null);
      if (uiRes && uiRes.evidence.httpStatus !== null) {
        uiRegressed = true;
        urlOk = uiRes.passed;
        regressionParts.push(uiRes.summary);
      }
    }
    if (!uiRegressed && incident.pageUrl && /^https?:\/\//i.test(incident.pageUrl)) {
      const postProbe = await probeIncidentUrl(incident.pageUrl).catch(() => null);
      if (postProbe) {
        urlOk = postProbe.ok;
        regressionParts.push(
          postProbe.ok
            ? `URL 复检：HTTP ${postProbe.statusCode}（${postProbe.latencyMs}ms）`
            : `URL 复检异常：${postProbe.error ?? "失败"}`,
        );
      }
    }
    regressionParts.push(
      `Worktree Diff：${executedTask.diffFilesCount} 文件（+${executedTask.diffInsertions}/-${executedTask.diffDeletions}）`,
    );

    const execSucceeded = executedTask.status === "ready_for_review";
    const regressionPassed =
      execSucceeded && executedTask.gatePassed !== false && urlOk;

    return await updateIncidentStage({
      incidentId: incident.id,
      stage: execSucceeded ? "ready_for_review" : "failed",
      worktreeTaskId: executedTask.id,
      verificationRunId: executedTask.verificationRunId,
      regressionPassed,
      regressionDetail: regressionParts.join(" · "),
      errorMessage: execSucceeded ? null : executedTask.errorMessage ?? "修复执行失败",
    });
  } catch (err) {
    return updateIncidentStage({
      incidentId: incident.id,
      stage: "failed",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function loadLinkedWorktreeTaskAndDiff(
  repositoryPath: string,
  worktreeTaskId: string,
): Promise<{ task: WorktreeInboxTask | null; diff: WorktreeInboxDiffPreview | null }> {
  const list = await listWorktreeInboxTasks({ repositoryPath, limit: 120 });
  const task = list.find((t) => t.id === worktreeTaskId) ?? null;
  if (!task || task.status === "merged" || task.status === "discarded") {
    return { task, diff: null };
  }
  const diff = await inspectWorktreeInboxDiff(task.worktreePath).catch(() => null);
  return { task, diff };
}

export async function acceptIncidentWorktreeAndResolve(params: {
  incident: IncidentPipelineRun;
  strategy?: "merge" | "cherry_pick";
}): Promise<AcceptWorktreeInboxResult> {
  if (!params.incident.worktreeTaskId) {
    throw new Error("当前异常未关联可合入的 Worktree 修复任务");
  }
  const res = await acceptWorktreeInboxTask({
    taskId: params.incident.worktreeTaskId,
    strategy: params.strategy ?? "merge",
  });
  await resolveIncidentRun(params.incident.id);
  return res;
}

/** 将已定位/修复的线上异常一键沉淀为 M3 留出集回归用例，防止后续 Harness 进化回归。 */
export async function promoteIncidentToEvalCase(
  incident: IncidentPipelineRun,
): Promise<IncidentPipelineRun> {
  const evalCase = await upsertEvalCase({
    repositoryPath: incident.repositoryPath,
    title: `[线上异常回归] ${incident.title}`.slice(0, 64),
    prompt: buildIncidentFixPrompt(incident, incident.reproSummary),
    tags: ["incident", incident.kind],
    enabled: true,
  });
  return updateIncidentStage({
    incidentId: incident.id,
    stage: incident.stage,
    evalCaseId: evalCase.id,
  });
}
