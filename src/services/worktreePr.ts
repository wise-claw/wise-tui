import { invoke } from "@tauri-apps/api/core";
import { isTauriIpcAlive } from "../utils/tauriEnv";
import {
  executeWorktreeInboxTask,
  inspectWorktreeInboxDiff,
  parseWorktreeAutoHistory,
  triggerReadyDagDependents,
  type WorktreeAutoEvent,
  type WorktreeInboxDiffPreview,
  type WorktreeInboxTask,
} from "./worktreeInbox";
import {
  commentGithubIssueForWorktree,
  getWorktreeTriggerRule,
  parseGithubIssueSourceRef,
} from "./worktreeTriggers";

export interface GhCliStatus {
  available: boolean;
  authenticated: boolean;
  defaultBaseBranch: string;
  remoteUrl: string | null;
  message: string;
}

export interface PrCiCheckItem {
  name: string;
  state: string;
  conclusion: string | null;
  detailsUrl: string | null;
}

export interface PrReviewCommentItem {
  id: string;
  author: string;
  body: string;
  path: string | null;
  line: number | null;
  createdAt: string | null;
  kind: "review" | "review_comment" | "issue_comment" | string;
}

export interface WorktreePrSyncSnapshot {
  prNumber: number;
  prUrl: string;
  prState: "open" | "draft" | "merged" | "closed";
  prBaseBranch: string;
  ciStatus: "unknown" | "pending" | "passing" | "failing";
  ciChecks: PrCiCheckItem[];
  reviewStatus: "none" | "pending" | "approved" | "changes_requested" | "commented";
  reviewComments: PrReviewCommentItem[];
  feedbackDigest: string;
  hasActionableFeedback: boolean;
}

export interface WorktreePrCreateResult {
  task: WorktreeInboxTask;
  prNumber: number;
  prUrl: string;
  prState: string;
  pushedBranch: string;
}

export interface WorktreePrSyncResult {
  task: WorktreeInboxTask;
  snapshot: WorktreePrSyncSnapshot;
  cleanedWorktree: boolean;
}

export interface SyncAndAutoFixPrResult {
  sync: WorktreePrSyncResult;
  triggeredFix: boolean;
  pushedFix: boolean;
  message: string;
}

interface PrWatcherEntry {
  timer: ReturnType<typeof setInterval>;
  latestTask: WorktreeInboxTask;
  inFlight: boolean;
  onSync?: (res: SyncAndAutoFixPrResult) => void;
}

const activePrFixLocks = new Set<string>();
const watcherTimers = new Map<string, PrWatcherEntry>();

export function parsePrCiChecks(raw: string | null | undefined): PrCiCheckItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PrCiCheckItem[]) : [];
  } catch {
    return [];
  }
}

export async function checkWorktreeGhStatus(repositoryPath: string): Promise<GhCliStatus> {
  if (!isTauriIpcAlive() || !repositoryPath.trim()) {
    return {
      available: false,
      authenticated: false,
      defaultBaseBranch: "main",
      remoteUrl: null,
      message: "非桌面运行时环境，无法检查 GitHub CLI",
    };
  }
  return invoke<GhCliStatus>("worktree_inbox_check_gh_status", { repositoryPath });
}

export function buildWorktreePrBody(
  task: WorktreeInboxTask,
  diff?: WorktreeInboxDiffPreview | null,
): string {
  const history = parseWorktreeAutoHistory(task.fallbackHistoryJson);
  const gateLabel =
    task.gatePassed === true
      ? "通过 (M1 Hard Verification Gate)"
      : task.gatePassed === false
        ? "未通过（需关注）"
        : "未配置检查项";

  const lines: string[] = [
    "## 任务目标",
    task.prompt.trim(),
    "",
    "## 交付证据（Wise Worktree 自治闭环）",
    `- 执行分支：\`${task.branchName}\``,
    `- 执行引擎：\`${task.activeEngine && task.activeEngine !== task.engine ? `${task.engine} -> ${task.activeEngine}` : task.engine}\``,
    `- M1 硬验证门闸：${gateLabel}`,
    `- 变更统计：${diff ? `${diff.diffFilesCount} 个文件 (+${diff.diffInsertions} / -${diff.diffDeletions})` : `${task.diffFilesCount} 个文件 (+${task.diffInsertions} / -${task.diffDeletions})`}`,
  ];

  if (task.healAttempts > 0) {
    lines.push(`- M1 自动自愈：${task.healAttempts} 轮`);
  }

  if (diff && diff.changedFiles.length > 0) {
    lines.push("", "### 涉及文件");
    for (const file of diff.changedFiles.slice(0, 20)) {
      lines.push(`- \`${file}\``);
    }
    if (diff.changedFiles.length > 20) {
      lines.push(`- ... 另有 ${diff.changedFiles.length - 20} 个文件`);
    }
  }

  if (task.summary?.trim()) {
    lines.push("", "## Agent 执行摘要", task.summary.trim().slice(0, 1200));
  }

  if (history.length > 0) {
    lines.push("", "## 自治轨迹");
    for (const ev of history.slice(-6)) {
      lines.push(`- [${ev.phase}] (${ev.engine}) ${ev.reason}`);
    }
  }

  return lines.join("\n");
}

export async function createPrForWorktreeTask(params: {
  task: WorktreeInboxTask;
  baseBranch?: string | null;
  draft?: boolean;
  autoFixEnabled?: boolean;
}): Promise<WorktreePrCreateResult> {
  const diff = await inspectWorktreeInboxDiff(params.task.worktreePath).catch(() => null);
  const body = buildWorktreePrBody(params.task, diff);
  const created = await invoke<WorktreePrCreateResult>("worktree_inbox_push_and_create_pr", {
    input: {
      taskId: params.task.id,
      baseBranch: params.baseBranch ?? null,
      title: params.task.title,
      body,
      draft: params.draft ?? false,
      autoFixEnabled: params.autoFixEnabled ?? true,
    },
  });

  // 若该任务来源于 GitHub Issue 自动触发且开启了回写，则在原 Issue 下自动评论 PR 链接
  const issueRef = parseGithubIssueSourceRef(params.task.sourceRef);
  if (issueRef) {
    void getWorktreeTriggerRule(params.task.repositoryPath)
      .then((rule) => {
        if (!rule.commentBackOnPr) return;
        const gateText =
          params.task.gatePassed === true
            ? "M1 硬验证门闸已通过"
            : params.task.gatePassed === false
              ? "M1 硬验证未通过（待关注）"
              : "未配置 M1 门闸";
        return commentGithubIssueForWorktree({
          repositoryPath: params.task.repositoryPath,
          issueNumber: issueRef.issueNumber,
          body: `Wise Worktree 自治闭环已为本 Issue 创建 PR #${created.prNumber}：${created.prUrl}\n\n- 分支：\`${created.pushedBranch}\`\n- 本地验证：${gateText}`,
        });
      })
      .catch(() => {});
  }

  return created;
}

export async function syncWorktreePrStatus(taskId: string): Promise<WorktreePrSyncResult> {
  return invoke<WorktreePrSyncResult>("worktree_inbox_sync_pr_status", { taskId });
}

export async function pushWorktreeTaskBranch(taskId: string): Promise<string> {
  return invoke<string>("worktree_inbox_push_branch", { taskId });
}

export async function setWorktreePrAutoFixEnabled(
  task: WorktreeInboxTask,
  enabled: boolean,
): Promise<WorktreeInboxTask> {
  return invoke<WorktreeInboxTask>("worktree_inbox_update_task", {
    input: {
      taskId: task.id,
      status: task.status,
      prAutoFixEnabled: enabled,
    },
  });
}

function buildPrFeedbackFixInstruction(snapshot: WorktreePrSyncSnapshot): string {
  const sections: string[] = [
    `远端 PR #${snapshot.prNumber}（${snapshot.prUrl}）收到新的 CI / Review 反馈，请直接在当前隔离 Worktree 内完成修复：`,
  ];

  const failedChecks = snapshot.ciChecks.filter((c) => {
    const concl = (c.conclusion ?? "").toUpperCase();
    const st = c.state.toUpperCase();
    return (
      ["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "CANCELLED", "ERROR"].includes(
        concl,
      ) || ["FAILURE", "ERROR"].includes(st)
    );
  });

  if (failedChecks.length > 0) {
    sections.push(
      "【远端 CI 失败检查项】\n" +
        failedChecks
          .map(
            (c) =>
              `- ${c.name}（status=${c.state}${c.conclusion ? `, conclusion=${c.conclusion}` : ""}${c.detailsUrl ? `, url=${c.detailsUrl}` : ""}）`,
          )
          .join("\n"),
    );
  }

  if (snapshot.reviewComments.length > 0) {
    sections.push(
      "【PR 评审与评论意见】\n" +
        snapshot.reviewComments
          .slice(-10)
          .map((cm) => {
            const loc = cm.path ? ` (${cm.path}${cm.line ? `:${cm.line}` : ""})` : "";
            return `- @${cm.author}${loc}: ${cm.body}`;
          })
          .join("\n"),
    );
  }

  sections.push(
    "请逐条修复上述 CI 失败或评审意见，并确保本地编译、类型检查与测试全部通过，修复完成后会自动推送到原 PR 分支。",
  );

  return sections.join("\n\n");
}

/**
 * 同步远端 PR 状态，并在检测到新的 CI 失败或 Review 评论时：
 * 1. 拉回原隔离 Worktree 执行修复（自动复用 M1 硬验证 + 自愈 + M4 换引擎回退）
 * 2. 修复通过后自动 `git push` 更新原 PR 分支
 * 3. 记录反馈指纹 `prLastFeedbackDigest`，避免对同一轮失败重复触发
 */
export async function syncAndAutoFixWorktreePr(params: {
  task: WorktreeInboxTask;
  forceFix?: boolean;
  maxAutoFixAttempts?: number;
}): Promise<SyncAndAutoFixPrResult> {
  const maxAttempts = params.maxAutoFixAttempts ?? 3;
  const sync = await syncWorktreePrStatus(params.task.id);
  const { task: syncedTask, snapshot } = sync;

  if (snapshot.prState === "merged") {
    stopWorktreePrWatcher(syncedTask.id);
    void triggerReadyDagDependents(syncedTask.id);
    return {
      sync,
      triggeredFix: false,
      pushedFix: false,
      message: `PR #${snapshot.prNumber} 已在远端合入，任务已自动归档并清理 Worktree`,
    };
  }
  if (snapshot.prState === "closed") {
    stopWorktreePrWatcher(syncedTask.id);
    return {
      sync,
      triggeredFix: false,
      pushedFix: false,
      message: `PR #${snapshot.prNumber} 已关闭`,
    };
  }

  const shouldFix =
    snapshot.hasActionableFeedback &&
    (params.forceFix ||
      (syncedTask.prAutoFixEnabled &&
        snapshot.feedbackDigest.length > 0 &&
        snapshot.feedbackDigest !== syncedTask.prLastFeedbackDigest &&
        syncedTask.prAutoFixAttempts < maxAttempts));

  if (!shouldFix) {
    const msg =
      snapshot.ciStatus === "passing" && snapshot.reviewStatus === "approved"
        ? `PR #${snapshot.prNumber} CI 已通过且评审已批准，可随时合入`
        : snapshot.ciStatus === "pending"
          ? `PR #${snapshot.prNumber} 远端 CI 运行中`
          : `已同步 PR #${snapshot.prNumber} 最新状态（CI: ${snapshot.ciStatus} / Review: ${snapshot.reviewStatus}）`;
    return { sync, triggeredFix: false, pushedFix: false, message: msg };
  }

  if (activePrFixLocks.has(syncedTask.id)) {
    return {
      sync,
      triggeredFix: false,
      pushedFix: false,
      message: `PR #${snapshot.prNumber} 正在执行自动修复，请稍候`,
    };
  }

  activePrFixLocks.add(syncedTask.id);
  try {
    const fixInstruction = buildPrFeedbackFixInstruction(snapshot);
    const fixedTask = await executeWorktreeInboxTask(syncedTask, {
      revisionInstruction: fixInstruction,
      autoHeal: true,
      enableEngineFallback: true,
    });

    const nextAttempts = (syncedTask.prAutoFixAttempts ?? 0) + 1;
    const history: WorktreeAutoEvent[] = parseWorktreeAutoHistory(fixedTask.fallbackHistoryJson);

    if (fixedTask.status === "ready_for_review" && fixedTask.gatePassed !== false) {
      await pushWorktreeTaskBranch(fixedTask.id);
      history.push({
        round: nextAttempts,
        phase: "pr_auto_fix",
        engine: fixedTask.activeEngine || fixedTask.engine,
        passed: true,
        reason: `已根据 PR #${snapshot.prNumber} 的 CI/Review 反馈完成第 ${nextAttempts} 轮自动修复、通过 M1 门闸并追加 Push`,
        timestamp: Date.now(),
      });
      await invoke("worktree_inbox_update_task", {
        input: {
          taskId: fixedTask.id,
          status: "ready_for_review",
          prAutoFixAttempts: nextAttempts,
          prLastFeedbackDigest: snapshot.feedbackDigest,
          fallbackHistoryJson: JSON.stringify(history),
        },
      });
      return {
        sync,
        triggeredFix: true,
        pushedFix: true,
        message: `PR #${snapshot.prNumber} 自动修复完成并已追加推送到远端分支`,
      };
    }

    history.push({
      round: nextAttempts,
      phase: "pr_auto_fix",
      engine: fixedTask.activeEngine || fixedTask.engine,
      passed: false,
      reason: `PR #${snapshot.prNumber} 第 ${nextAttempts} 轮自动修复未通过本地 M1 门闸，暂未推送，请人工查看`,
      timestamp: Date.now(),
    });
    await invoke("worktree_inbox_update_task", {
      input: {
        taskId: fixedTask.id,
        status: fixedTask.status,
        prAutoFixAttempts: nextAttempts,
        prLastFeedbackDigest: snapshot.feedbackDigest,
        fallbackHistoryJson: JSON.stringify(history),
      },
    });
    return {
      sync,
      triggeredFix: true,
      pushedFix: false,
      message: `PR #${snapshot.prNumber} 自动修复未通过本地 M1 门闸，已拦截推送等待人工确认`,
    };
  } finally {
    activePrFixLocks.delete(syncedTask.id);
  }
}

export function startWorktreePrWatcher(
  task: WorktreeInboxTask,
  onSync?: (res: SyncAndAutoFixPrResult) => void,
  intervalMs = 45_000,
): void {
  const existing = watcherTimers.get(task.id);
  if (existing) {
    // 原地刷新最新任务与回调，避免旧的 React 闭包滞留在定时器中。
    existing.latestTask = task;
    existing.onSync = onSync;
    return;
  }
  const entry: PrWatcherEntry = {
    latestTask: task,
    inFlight: false,
    onSync,
    timer: setInterval(() => {
      if (entry.inFlight) return;
      if (typeof document !== "undefined" && document.hidden) return;
      entry.inFlight = true;
      void syncAndAutoFixWorktreePr({ task: entry.latestTask })
        .then((res) => {
          entry.latestTask = res.sync.task;
          entry.onSync?.(res);
        })
        .catch(() => {})
        .finally(() => {
          entry.inFlight = false;
        });
    }, intervalMs),
  };
  watcherTimers.set(task.id, entry);
}

export function stopWorktreePrWatcher(taskId: string): void {
  const entry = watcherTimers.get(taskId);
  if (entry) {
    clearInterval(entry.timer);
    watcherTimers.delete(taskId);
  }
}

export function pruneWorktreePrWatchers(activeTaskIds: ReadonlySet<string>): void {
  for (const [taskId, entry] of [...watcherTimers.entries()]) {
    if (!activeTaskIds.has(taskId)) {
      clearInterval(entry.timer);
      watcherTimers.delete(taskId);
    }
  }
}

export function stopAllWorktreePrWatchers(): void {
  for (const entry of watcherTimers.values()) {
    clearInterval(entry.timer);
  }
  watcherTimers.clear();
}

export function isWorktreePrWatching(taskId: string): boolean {
  return watcherTimers.has(taskId);
}
