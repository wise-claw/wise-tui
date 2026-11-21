import { invoke } from "@tauri-apps/api/core";
import { isTauriIpcAlive } from "../utils/tauriEnv";
import {
  probeStagehandBrowse,
  startStagehandBrowse,
  stopStagehandBrowse,
  callStagehandBrowse,
  parseStagehandPageStatus,
} from "./stagehandBrowse";
import type { WorktreeInboxTask } from "./worktreeInbox";

export interface WorktreePreviewInfo {
  taskId: string;
  worktreePath: string;
  port: number;
  url: string;
  command: string;
  pid: number;
  startedAt: number;
  ready: boolean;
  httpStatus: number | null;
  latencyMs: number;
}

export interface WorktreeUiVerifyEvidence {
  url: string;
  command: string;
  httpStatus: number | null;
  readyLatencyMs: number;
  stagehandUsed: boolean;
  pageTitle: string | null;
  pageUrl: string | null;
  checks: { name: string; passed: boolean; detail: string }[];
  checkedAt: number;
}

export interface RunWorktreeUiRegressionResult {
  task: WorktreeInboxTask;
  passed: boolean;
  summary: string;
  evidence: WorktreeUiVerifyEvidence;
}

export function parseWorktreeUiVerifyEvidence(
  raw: string | null | undefined,
): WorktreeUiVerifyEvidence | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as WorktreeUiVerifyEvidence;
  } catch {
    return null;
  }
}

export async function startWorktreePreview(params: {
  taskId: string;
  customCommand?: string | null;
  readyTimeoutMs?: number;
}): Promise<WorktreePreviewInfo> {
  return invoke<WorktreePreviewInfo>("worktree_preview_start", {
    taskId: params.taskId,
    customCommand: params.customCommand ?? null,
    readyTimeoutMs: params.readyTimeoutMs ?? 20_000,
  });
}

export async function stopWorktreePreview(taskId: string): Promise<boolean> {
  if (!isTauriIpcAlive()) return false;
  return invoke<boolean>("worktree_preview_stop", { taskId });
}

export async function listWorktreePreviews(): Promise<WorktreePreviewInfo[]> {
  if (!isTauriIpcAlive()) return [];
  return invoke<WorktreePreviewInfo[]>("worktree_preview_list");
}

export async function saveWorktreeUiVerify(input: {
  taskId: string;
  status: "none" | "running" | "passed" | "failed" | "skipped";
  previewUrl?: string | null;
  summary?: string | null;
  evidenceJson?: string | null;
}): Promise<WorktreeInboxTask> {
  return invoke<WorktreeInboxTask>("worktree_preview_save_ui_verify", {
    input: {
      taskId: input.taskId,
      status: input.status,
      previewUrl: input.previewUrl ?? null,
      summary: input.summary ?? null,
      evidenceJson: input.evidenceJson ?? null,
    },
  });
}

/**
 * 在隔离 Worktree 上执行端到端动态预览 + Stagehand 真实 UI 回归：
 * 1. 自动识别项目开发脚本，在随机本地端口拉起隔离 Worktree 预览服务并等待 HTTP 就绪
 * 2. 若本机 Stagehand 运行时已就绪，启动无头浏览器打开预览页，校验页面标题、非空渲染与交互可用性，并自动关闭浏览器会话
 * 3. 若未安装 Stagehand，降级为本地 HTTP 可达性与状态码断言，确保闭环不中断
 * 4. 除非 `keepServerAlive` 为 true，否则回归结束后自动销毁预览子进程防端口泄漏，并持久化回归证据
 */
export async function runWorktreeUiRegression(params: {
  task: WorktreeInboxTask;
  targetPath?: string | null;
  customCommand?: string | null;
  readyTimeoutMs?: number;
  keepServerAlive?: boolean;
}): Promise<RunWorktreeUiRegressionResult> {
  const { task, customCommand, keepServerAlive = false } = params;
  const normalizedPath = params.targetPath?.trim()
    ? params.targetPath.trim().startsWith("/")
      ? params.targetPath.trim()
      : `/${params.targetPath.trim()}`
    : "";

  await saveWorktreeUiVerify({
    taskId: task.id,
    status: "running",
    summary: "正在隔离 Worktree 随机端口启动动态预览服务…",
  });

  let preview: WorktreePreviewInfo | null = null;
  const stagehandSessionId = `wt_ui_${task.id.slice(-10)}`;
  let stagehandStarted = false;

  try {
    preview = await startWorktreePreview({
      taskId: task.id,
      customCommand,
      readyTimeoutMs: params.readyTimeoutMs ?? 20_000,
    });

    const targetUrl = `${preview.url}${normalizedPath}`;
    const checks: { name: string; passed: boolean; detail: string }[] = [
      {
        name: "隔离预览服务启动",
        passed: preview.ready && (preview.httpStatus ?? 500) < 500,
        detail: preview.ready
          ? `HTTP ${preview.httpStatus ?? 200}（${preview.latencyMs}ms，${preview.command}）`
          : `等待 ${params.readyTimeoutMs ?? 20_000}ms 未就绪（${preview.command}）`,
      },
    ];

    let stagehandUsed = false;
    let pageTitle: string | null = null;
    let pageUrl: string | null = targetUrl;

    if (preview.ready) {
      const probe = await probeStagehandBrowse().catch(() => null);
      if (probe?.sidecarReady) {
        try {
          await startStagehandBrowse({
            sessionId: stagehandSessionId,
            options: { env: "local", headed: false, url: targetUrl },
          });
          stagehandStarted = true;
          stagehandUsed = true;

          const statusRaw = await callStagehandBrowse({
            sessionId: stagehandSessionId,
            method: "status",
          }).catch(() => null);
          const page = parseStagehandPageStatus(statusRaw);
          pageTitle = page.title;
          pageUrl = page.url ?? targetUrl;

          checks.push({
            name: "Stagehand 真实浏览器加载",
            passed: page.running && Boolean(page.url || page.title),
            detail: page.title
              ? `页面已渲染（title: ${page.title}）`
              : `页面已打开（${pageUrl}）`,
          });

          // 使用 Stagehand observe 校验页面存在可交互元素（排除完全白屏）
          const observeRes = await callStagehandBrowse({
            sessionId: stagehandSessionId,
            method: "observe",
            params: {
              instruction: "列出当前页面可见的主要交互按钮、链接或标题区域",
            },
          }).catch(() => null);
          const hasInteractive = Array.isArray(observeRes)
            ? observeRes.length > 0
            : Boolean(observeRes);
          checks.push({
            name: "非白屏 / DOM 可交互性断言",
            passed: hasInteractive,
            detail: hasInteractive
              ? "检测到可见交互/内容元素，无白屏异常"
              : "未检测到可见交互元素，可能存在白屏或渲染失败",
          });
        } catch (err) {
          checks.push({
            name: "Stagehand 真实浏览器加载",
            passed: false,
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        checks.push({
          name: "Stagehand 浏览器探针",
          passed: true,
          detail: "本机未启用 Stagehand 运行时，已降级通过 HTTP 探活校验",
        });
      }
    }

    const passed = checks.every((c) => c.passed);
    const evidence: WorktreeUiVerifyEvidence = {
      url: targetUrl,
      command: preview.command,
      httpStatus: preview.httpStatus,
      readyLatencyMs: preview.latencyMs,
      stagehandUsed,
      pageTitle,
      pageUrl,
      checks,
      checkedAt: Date.now(),
    };

    const summary = passed
      ? stagehandUsed
        ? `隔离预览与 Stagehand UI 回归通过（HTTP ${preview.httpStatus ?? 200}${pageTitle ? ` · ${pageTitle}` : ""}）`
        : `隔离预览 HTTP 回归通过（HTTP ${preview.httpStatus ?? 200} · ${preview.latencyMs}ms）`
      : `UI 回归未通过：${checks.filter((c) => !c.passed).map((c) => `${c.name}（${c.detail}）`).join("；")}`;

    const updated = await saveWorktreeUiVerify({
      taskId: task.id,
      status: passed ? "passed" : "failed",
      previewUrl: targetUrl,
      summary,
      evidenceJson: JSON.stringify(evidence),
    });

    return { task: updated, passed, summary, evidence };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const evidence: WorktreeUiVerifyEvidence = {
      url: preview?.url ?? "",
      command: preview?.command ?? customCommand ?? "auto-detect",
      httpStatus: preview?.httpStatus ?? null,
      readyLatencyMs: preview?.latencyMs ?? 0,
      stagehandUsed: false,
      pageTitle: null,
      pageUrl: null,
      checks: [{ name: "隔离预览启动", passed: false, detail: msg }],
      checkedAt: Date.now(),
    };
    const updated = await saveWorktreeUiVerify({
      taskId: task.id,
      status: "failed",
      previewUrl: preview?.url ?? null,
      summary: `隔离预览启动失败：${msg}`,
      evidenceJson: JSON.stringify(evidence),
    });
    return { task: updated, passed: false, summary: `隔离预览启动失败：${msg}`, evidence };
  } finally {
    if (stagehandStarted) {
      await stopStagehandBrowse(stagehandSessionId).catch(() => {});
    }
    if (!keepServerAlive && preview) {
      await stopWorktreePreview(task.id).catch(() => {});
    }
  }
}
