import { scheduledTaskSessionOptions } from "../utils/scheduledTaskRuntime";
import { useEffect, useRef, type MutableRefObject } from "react";
import type { PendingExecutionTask, Repository, WorkflowTemplateItem } from "../types";
import { buildClaudeOutgoingPrompt } from "../services/claudeComposerPrompt";
import {
  hydrateAutomationPause,
  isGlobalAutomationPaused,
  isRepositoryAutomationPaused,
} from "../services/automationPauseStore";
import { patchRepositoryScheduledClaudeTask, readRepositoryScheduledClaudeTasks } from "../services/repositoryScheduledClaudeTasksStore";
import { runShellCommand } from "../services/terminal";
import {
  resolveScheduledTaskExecutionKind,
} from "../utils/scheduledTaskExecution";
import { buildScheduledTaskScriptCommand } from "../utils/scheduledTaskScript";
import {
  SCHEDULED_TASK_RETRY_BUSY,
  SCHEDULED_TASK_RETRY_DISPATCH,
  SCHEDULED_TASK_SKIP_CRON,
  SCHEDULED_TASK_SKIP_EMPTY,
  SCHEDULED_TASK_SKIP_PROMPT_EMPTY,
  SCHEDULED_TASK_SKIP_WORKFLOW,
  buildScheduledTaskResultPatch,
  evaluateScheduledTaskGate,
  type ScheduledTaskLastKind,
} from "../utils/scheduledTaskReliability";
import { startAdaptiveInterval } from "../utils/adaptivePoll";
import { isCurrentPrimaryMainWorkspaceWindowSync } from "../services/mainWindow";

const TICK_MS = 45_000;
const TICK_MS_HIDDEN = 180_000;

type ScheduledTaskDispatch = Pick<
  PendingExecutionTask,
  "targetType" | "targetEmployeeName" | "targetWorkflowId" | "targetWorkflowName"
>;

interface Params {
  repositoriesRef: MutableRefObject<Repository[]>;
  workflowTemplatesRef: MutableRefObject<WorkflowTemplateItem[]>;
  createSessionRef: MutableRefObject<
    (
      repositoryPath: string,
      repositoryName: string,
      opts?: ReturnType<typeof scheduledTaskSessionOptions>,
    ) => Promise<string>
  >;
  executeSessionRef: MutableRefObject<(sessionId: string, prompt: string) => boolean>;
  /** 支持团队工作流派发（与 Composer 执行路径一致）。 */
  executeWithDispatchRef: MutableRefObject<
    (sessionId: string, prompt: string, dispatchTarget?: ScheduledTaskDispatch) => Promise<boolean>
  >;
  closeSessionRef: MutableRefObject<(sessionId: string) => void | Promise<void>>;
}

function truncateMessage(text: string, max = 240): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}…`;
}

function buildScheduledTaskSessionName(repoName: string, taskTitle: string, suffix?: string): string {
  const base = repoName.trim() || "仓库";
  const title = taskTitle.trim() || "未命名任务";
  const stamp = new Date().toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const mid = suffix?.trim() ? `${title}·${suffix.trim()}` : title;
  return `${base}/定时任务:${mid}·${stamp}`;
}

async function recordScheduledTaskResult(
  repoPath: string,
  task: { id: string; cronExpression: string; recentRuns?: import("../types").ScheduledTaskRunRecord[] },
  input: {
    nextFireMs?: number;
    nowMs: number;
    consumeSlot: boolean;
    kind: ScheduledTaskLastKind;
    message?: string;
    sessionId?: string | null;
    durationMs?: number;
    trigger?: "scheduled" | "manual";
  },
): Promise<void> {
  await patchRepositoryScheduledClaudeTask(
    repoPath,
    task.id,
    buildScheduledTaskResultPatch({
      ...input,
      cronExpression: task.cronExpression,
      existingRuns: task.recentRuns,
    }),
  );
}

/** 单次调度使用与应用一致的存储、提示词和执行入口，供集成测试覆盖。 */
export async function runScheduledTaskTick({
  repositoriesRef, workflowTemplatesRef, createSessionRef, executeSessionRef,
  executeWithDispatchRef, closeSessionRef,
}: Params, cancelled: () => boolean = () => false): Promise<void> {
  const repos = repositoriesRef.current;
  const workflowTemplates = workflowTemplatesRef.current;
  const createSession = createSessionRef.current;
  const executeSession = executeSessionRef.current;
  const executeWithDispatch = executeWithDispatchRef.current;
  const closeSession = closeSessionRef.current;
  const now = Date.now();
  if (isGlobalAutomationPaused()) return;

  let anyUpdated = false;
  const recordAndMark = async (
    repoPath: string,
    task: { id: string; cronExpression: string; recentRuns?: import("../types").ScheduledTaskRunRecord[] },
    input: Parameters<typeof recordScheduledTaskResult>[2],
  ) => {
    await recordScheduledTaskResult(repoPath, task, { trigger: "scheduled", ...input });
    anyUpdated = true;
  };

  const visitedPaths = new Set<string>();
  try {
    for (const repo of repos) {
      if (cancelled() || isGlobalAutomationPaused()) return;
      const repoPath = repo.path.trim();
      if (!repoPath || visitedPaths.has(repoPath)) continue;
      visitedPaths.add(repoPath);
      if (isRepositoryAutomationPaused(repoPath)) continue;

      let tasks: Awaited<ReturnType<typeof readRepositoryScheduledClaudeTasks>>;
      try {
        tasks = await readRepositoryScheduledClaudeTasks(repoPath);
      } catch {
        continue;
      }
      if (tasks.length === 0) continue;

      for (const task of tasks) {
        if (cancelled() || isGlobalAutomationPaused()) return;
        if (isRepositoryAutomationPaused(repoPath)) break;
        const startedAt = Date.now();
        try {
          const gate = evaluateScheduledTaskGate({
            enabled: task.enabled,
            cronExpression: task.cronExpression,
            lastScheduledSlotAt: task.lastScheduledSlotAt,
            nowMs: now,
            pausedGlobal: false,
            pausedRepository: false,
          });
          if (gate.status === "disabled" || gate.status === "hold" || gate.status === "paused") {
            continue;
          }
          if (gate.status === "invalid_cron") {
            if (task.lastExecuteKind !== "skipped" || task.lastExecuteMessage !== SCHEDULED_TASK_SKIP_CRON) {
              await recordAndMark(repoPath, task, {
                nowMs: now,
                consumeSlot: false,
                kind: "skipped",
                message: SCHEDULED_TASK_SKIP_CRON,
              });
            }
            continue;
          }

          const nextFireMs = gate.nextFireMs;
          const executionKind = resolveScheduledTaskExecutionKind(task);

          if (executionKind === "script") {
            const built = buildScheduledTaskScriptCommand(task);
            if (!built.ok) {
              await recordAndMark(repoPath, task, {
                nextFireMs,
                nowMs: now,
                consumeSlot: true,
                kind: "skipped",
                message: `${built.reason}，已跳过`,
              });
              continue;
            }
            try {
              const result = await runShellCommand(repoPath, built.command);
              const durationMs = Math.max(0, Date.now() - startedAt);
              const ok = result.exit_code === 0;
              const detail = [
                ok
                  ? built.mode === "file"
                    ? `脚本文件执行成功（${built.scriptFilePath}）`
                    : "脚本执行成功"
                  : `脚本退出码 ${result.exit_code}`,
                result.stderr.trim() ? `stderr: ${truncateMessage(result.stderr)}` : "",
                !ok && result.stdout.trim() ? `stdout: ${truncateMessage(result.stdout)}` : "",
              ]
                .filter(Boolean)
                .join("；");
              await recordAndMark(repoPath, task, {
                nextFireMs,
                nowMs: now,
                consumeSlot: true,
                kind: ok ? "ok" : "failed",
                message: ok ? undefined : detail,
                durationMs,
              });
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              await recordAndMark(repoPath, task, {
                nextFireMs,
                nowMs: now,
                consumeSlot: true,
                kind: "failed",
                message: `脚本执行失败：${msg}`,
                durationMs: Math.max(0, Date.now() - startedAt),
              });
            }
            continue;
          }


          const md = task.contentMarkdown.trim();
          if (!md) {
            await recordAndMark(repoPath, task, {
              nextFireMs,
              nowMs: now,
              consumeSlot: true,
              kind: "skipped",
              message: SCHEDULED_TASK_SKIP_EMPTY,
            });
            continue;
          }

          let outbound: string;
          try {
            outbound = await buildClaudeOutgoingPrompt({
              prompt: [{ type: "text", text: md, start: 0, end: md.length }],
              contextItems: [],
              images: [],
              repositoryPath: repoPath,
            });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            await recordAndMark(repoPath, task, {
              nextFireMs,
              nowMs: now,
              consumeSlot: true,
              kind: "failed",
              message: `组装提示失败：${msg}`,
              durationMs: Math.max(0, Date.now() - startedAt),
            });
            continue;
          }

          if (!outbound.trim()) {
            await recordAndMark(repoPath, task, {
              nextFireMs,
              nowMs: now,
              consumeSlot: true,
              kind: "skipped",
              message: SCHEDULED_TASK_SKIP_PROMPT_EMPTY,
            });
            continue;
          }

          if (cancelled() || isGlobalAutomationPaused() || isRepositoryAutomationPaused(repoPath)) return;
          const wfId = task.workflowId?.trim() ?? "";
          let workerSessionId: string | null = null;
          try {
            if (wfId) {
              const wf = workflowTemplates.find((t) => t.id === wfId);
              if (!wf) {
                await recordAndMark(repoPath, task, {
                  nextFireMs,
                  nowMs: now,
                  consumeSlot: true,
                  kind: "skipped",
                  message: SCHEDULED_TASK_SKIP_WORKFLOW,
                });
                continue;
              }
              workerSessionId = await createSession(
                repoPath,
                buildScheduledTaskSessionName(repo.name, task.title, "工作流"),
                { skipActivate: true, connectionKind: "streaming" },
              );
              const ok = await executeWithDispatch(workerSessionId, outbound, {
                targetType: "team",
                targetWorkflowId: wf.id,
                targetWorkflowName: wf.name.trim(),
              });
              if (ok === false) {
                void closeSession(workerSessionId);
                await recordAndMark(repoPath, task, {
                  nextFireMs,
                  nowMs: now,
                  consumeSlot: false,
                  kind: "retrying",
                  message: SCHEDULED_TASK_RETRY_DISPATCH,
                  durationMs: Math.max(0, Date.now() - startedAt),
                });
                continue;
              }
              await recordAndMark(repoPath, task, {
                nextFireMs,
                nowMs: now,
                consumeSlot: true,
                kind: "ok",
                message: "已派发，执行结果请查看对应会话或工作流",
                sessionId: workerSessionId,
                durationMs: Math.max(0, Date.now() - startedAt),
              });
              continue;
            }

            workerSessionId = await createSession(
              repoPath,
              buildScheduledTaskSessionName(repo.name, task.title),
              scheduledTaskSessionOptions(task),
            );
            const ok = executeSession(workerSessionId, outbound);
            if (ok === false) {
              void closeSession(workerSessionId);
              await recordAndMark(repoPath, task, {
                nextFireMs,
                nowMs: now,
                consumeSlot: false,
                kind: "retrying",
                message: SCHEDULED_TASK_RETRY_BUSY,
                durationMs: Math.max(0, Date.now() - startedAt),
              });
              continue;
            }
            await recordAndMark(repoPath, task, {
              nextFireMs,
              nowMs: now,
              consumeSlot: true,
              kind: "ok",
              message: "已派发，执行结果请查看对应会话或工作流",
              sessionId: workerSessionId,
              durationMs: Math.max(0, Date.now() - startedAt),
            });
          } catch (e) {
            if (workerSessionId) void closeSession(workerSessionId);
            const msg = e instanceof Error ? e.message : String(e);
            await recordAndMark(repoPath, task, {
              nextFireMs,
              nowMs: now,
              consumeSlot: true,
              kind: "failed",
              message: `执行失败：${msg}`,
              durationMs: Math.max(0, Date.now() - startedAt),
            });
          }
        } catch (error) {
          // 单个任务的存储/执行异常不应阻止其它目录继续调度。
          console.error("[scheduled-task] 调度失败", repoPath, task.id, error);
        }
      }
    }
  } finally {
    if (anyUpdated && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("wise:scheduled-tasks-changed"));
    }
  }
}

export interface ManualRunDirectoryScheduledTaskResult {
  ok: boolean;
  kind: ScheduledTaskLastKind;
  message: string;
  sessionId?: string | null;
}

/**
 * 手动立即执行（试运行）单条目录定时任务：
 * 与定时轮询共用同一提示词组装 / 团队派发 / Shell 脚本执行链路，
 * 但不消耗 Cron 定时槽（`consumeSlot: false`），避免跳过下一次正常计划触发。
 */
export async function runDirectoryScheduledTaskNow(input: {
  repositoryPath: string;
  repositoryName: string;
  task: import("../types").RepositoryScheduledClaudeTask;
  workflowTemplates: WorkflowTemplateItem[];
  createSession: Params["createSessionRef"]["current"];
  executeSession: Params["executeSessionRef"]["current"];
  executeWithDispatch: Params["executeWithDispatchRef"]["current"];
  closeSession: Params["closeSessionRef"]["current"];
}): Promise<ManualRunDirectoryScheduledTaskResult> {
  const {
    repositoryPath,
    repositoryName,
    task,
    workflowTemplates,
    createSession,
    executeSession,
    executeWithDispatch,
    closeSession,
  } = input;
  const repoPath = repositoryPath.trim();
  const startedAt = Date.now();
  const now = startedAt;
  const executionKind = resolveScheduledTaskExecutionKind(task);

  const finish = async (
    kind: ScheduledTaskLastKind,
    msg: string,
    sessionId?: string | null,
  ): Promise<ManualRunDirectoryScheduledTaskResult> => {
    try {
      await recordScheduledTaskResult(repoPath, task, {
        nowMs: now,
        consumeSlot: false,
        kind,
        message: msg,
        sessionId,
        durationMs: Math.max(0, Date.now() - startedAt),
        trigger: "manual",
      });
    } catch {
      /* 写回最近结果失败不影响即时反馈 */
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("wise:scheduled-tasks-changed"));
    }
    return { ok: kind === "ok", kind, message: msg, sessionId };
  };

  if (executionKind === "script") {
    const built = buildScheduledTaskScriptCommand(task);
    if (!built.ok) {
      return finish("skipped", `${built.reason}，已跳过`);
    }
    try {
      const result = await runShellCommand(repoPath, built.command);
      const ok = result.exit_code === 0;
      const detail = [
        ok
          ? built.mode === "file"
            ? `脚本文件执行成功（${built.scriptFilePath}）`
            : "脚本执行成功"
          : `脚本退出码 ${result.exit_code}`,
        result.stderr.trim() ? `stderr: ${truncateMessage(result.stderr)}` : "",
        !ok && result.stdout.trim() ? `stdout: ${truncateMessage(result.stdout)}` : "",
      ]
        .filter(Boolean)
        .join("；");
      return finish(ok ? "ok" : "failed", detail);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return finish("failed", `脚本执行失败：${msg}`);
    }
  }


  const md = task.contentMarkdown.trim();
  if (!md) {
    return finish("skipped", SCHEDULED_TASK_SKIP_EMPTY);
  }

  let outbound: string;
  try {
    outbound = await buildClaudeOutgoingPrompt({
      prompt: [{ type: "text", text: md, start: 0, end: md.length }],
      contextItems: [],
      images: [],
      repositoryPath: repoPath,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return finish("failed", `组装提示失败：${msg}`);
  }

  if (!outbound.trim()) {
    return finish("skipped", SCHEDULED_TASK_SKIP_PROMPT_EMPTY);
  }

  const wfId = task.workflowId?.trim() ?? "";
  let workerSessionId: string | null = null;
  try {
    if (wfId) {
      const wf = workflowTemplates.find((t) => t.id === wfId);
      if (!wf) {
        return finish("skipped", SCHEDULED_TASK_SKIP_WORKFLOW);
      }
      workerSessionId = await createSession(
        repoPath,
        buildScheduledTaskSessionName(repositoryName, task.title, "手动·工作流"),
        { skipActivate: true, connectionKind: "streaming" },
      );
      const ok = await executeWithDispatch(workerSessionId, outbound, {
        targetType: "team",
        targetWorkflowId: wf.id,
        targetWorkflowName: wf.name.trim(),
      });
      if (ok === false) {
        void closeSession(workerSessionId);
        return finish("retrying", SCHEDULED_TASK_RETRY_DISPATCH);
      }
      return finish("ok", "已手动派发到团队工作流", workerSessionId);
    }

    workerSessionId = await createSession(
      repoPath,
      buildScheduledTaskSessionName(repositoryName, task.title, "手动"),
      scheduledTaskSessionOptions(task),
    );
    const ok = executeSession(workerSessionId, outbound);
    if (ok === false) {
      void closeSession(workerSessionId);
      return finish("retrying", SCHEDULED_TASK_RETRY_BUSY);
    }
    return finish("ok", "已手动派发到独立会话", workerSessionId);
  } catch (e) {
    if (workerSessionId) void closeSession(workerSessionId);
    const msg = e instanceof Error ? e.message : String(e);
    return finish("failed", `执行失败：${msg}`);
  }
}

/**
 * 按侧栏仓库列表轮询：到达 cron 下一档时执行仓库定时任务（AI 提示词 / Shell 脚本）。
 * AI：默认新建独立会话；若配置了 workflowId 则按团队工作流派发。
 * 忙时 / 暂停不消耗 Cron 槽，空闲或恢复后补跑一档。
 */
export function useScheduledClaudeTaskRunner({
  repositoriesRef,
  workflowTemplatesRef,
  createSessionRef,
  executeSessionRef,
  executeWithDispatchRef,
  closeSessionRef,
}: Params): void {
  const inFlightRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    if (!isCurrentPrimaryMainWorkspaceWindowSync()) return;
    let stopPoll: (() => void) | null = null;
    const tick = async () => {
      if (cancelled || inFlightRef.current) return;
      inFlightRef.current = true;
      try {
        await runScheduledTaskTick({ repositoriesRef, workflowTemplatesRef, createSessionRef, executeSessionRef, executeWithDispatchRef, closeSessionRef }, () => cancelled);
      } finally {
        inFlightRef.current = false;
      }
    };

    void hydrateAutomationPause().then(() => {
      if (cancelled) return;
      stopPoll = startAdaptiveInterval(tick, TICK_MS, TICK_MS_HIDDEN, { runWhenHidden: true, ignoreInteractionRelief: true });
      if (cancelled) {
        stopPoll();
        stopPoll = null;
        return;
      }
      void tick().catch(error => console.error("[scheduled-task] 首次调度失败", error));
    }).catch(error => console.error("[scheduled-task] 初始化失败", error));
    return () => {
      cancelled = true;
      stopPoll?.();
    };
  }, [
    closeSessionRef,
    createSessionRef,
    executeSessionRef,
    executeWithDispatchRef,
    repositoriesRef,
    workflowTemplatesRef,
  ]);
}
