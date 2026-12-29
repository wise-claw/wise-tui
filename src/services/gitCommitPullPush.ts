import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { normalizeSessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { ClaudeSession, GitStatusResponse, GitStatusSummaryResponse } from "../types";
import {
  gitCommit,
  gitPull,
  gitPush,
  gitStageAll,
  gitStatus,
} from "./git";
import { generateGitCommitMessageByAi } from "./gitCommitMessageAi";
import type { executeSessionEngineAndWait } from "./sessionEngineInvocation";

export function hasWorkingTreeChanges(status: GitStatusResponse): boolean {
  return status.staged.length > 0 || status.unstaged.length > 0;
}

export function hasUnpushedCommits(status: GitStatusResponse): boolean {
  return (status.ahead ?? 0) > 0;
}

/** 当前分支是否已配置 upstream（无上游时 ahead/behind 不可用，pull 也会失败）。 */
export function hasUpstreamTracking(status: Pick<GitStatusResponse, "upstream">): boolean {
  return Boolean(status.upstream?.trim());
}

/** 排除 detached HEAD（后端格式为 `(abc1234)`）与占位名。 */
export function isNamedLocalBranch(branch: string | null | undefined): boolean {
  const name = branch?.trim() ?? "";
  if (!name || name === "-" || name === "(detached)") return false;
  if (name.startsWith("(") && name.endsWith(")")) return false;
  return true;
}

/**
 * 本地已有分支名、但尚未关联远程跟踪分支：需要 `git push -u` 发布。
 * 常见于本机 `checkout -b` 新建分支后首次推送。
 */
export function needsPublishBranch(
  status: Pick<GitStatusResponse, "upstream" | "branch">,
): boolean {
  return isNamedLocalBranch(status.branch) && !hasUpstreamTracking(status);
}

export function needsGitSyncWork(status: GitStatusResponse): boolean {
  return hasWorkingTreeChanges(status) || hasUnpushedCommits(status) || needsPublishBranch(status);
}

export function needsGitSyncWorkFromSummary(summary: GitStatusSummaryResponse): boolean {
  return (
    summary.stagedCount > 0
    || summary.unstagedCount > 0
    || (summary.ahead ?? 0) > 0
    || needsPublishBranch(summary)
  );
}

export type GitCommitPullPushOutcome =
  | "committed_and_pushed"
  | "pushed_only"
  | "published"
  | "noop";

/** 推送成功后的用户可见文案；noop 返回 null。 */
export function gitCommitPullPushSuccessMessage(
  outcome: GitCommitPullPushOutcome,
): string | null {
  switch (outcome) {
    case "committed_and_pushed":
      return "已提交并推送";
    case "pushed_only":
      return "已推送待同步提交";
    case "published":
      return "已同步分支到远端";
    case "noop":
      return null;
  }
}

export function gitCommitPullPushNoopMessage(): string {
  return "当前没有可提交的改动，也没有待推送或待同步的分支";
}

/** git pull/merge 冲突在错误信息中的典型标记（大小写不敏感）。 */
const GIT_MERGE_CONFLICT_MARKERS = [
  "conflict (",
  "merge conflict",
  "fix conflicts",
  "fix the conflicts",
  "automatic merge failed",
  "automatic cherry-pick failed",
];

/** 判定一次 git 提交/拉取/推送错误是否源于合并冲突（需人工解决，不应派发 AI 改代码）。 */
export function isGitMergeConflictError(errMsg: string): boolean {
  const lower = errMsg.toLowerCase();
  return GIT_MERGE_CONFLICT_MARKERS.some((marker) => lower.includes(marker));
}

const MAX_COMPACT_GIT_ERROR_CHARS = 72;

function truncateCompactText(text: string, maxChars = MAX_COMPACT_GIT_ERROR_CHARS): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * 将冗长的 git push 原始报错精简为适合 Toast 展示的一行短文案。
 */
export function formatGitPushError(errMsg: string): string {
  const cleaned = errMsg
    .replace(/^(?:(?:推送失败|提交推送失败|工作区提交推送失败)\s*[:：]\s*)+/i, "")
    .replace(/^(?:push|pull)\s+failed(?:\s+with\s+exit\s+code\s+[\w\s]+)?\s*[:：]?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "未知错误";

  const lower = cleaned.toLowerCase();

  // GitHub GH001 超大文件提示（提取文件名与大小）
  if (
    lower.includes("gh001")
    || lower.includes("large files detected")
    || lower.includes("exceeds github's file size limit")
  ) {
    const fileMatch = cleaned.match(/File\s+(\S+)\s+is\s+([\d.]+\s*[KMG]?B)/i);
    if (fileMatch) {
      return `文件过大（${fileMatch[1]}，${fileMatch[2]}），建议改用 Git LFS`;
    }
    return "存在超大文件，建议改用 Git LFS";
  }

  if (
    lower.includes("non-fast-forward")
    || lower.includes("fetch first")
    || lower.includes("updates were rejected")
  ) {
    return "远端有新提交，请先拉取后重试";
  }

  if (lower.includes("pre-receive hook declined") || lower.includes("push declined")) {
    return "远端钩子拒绝了本次推送";
  }

  if (
    lower.includes("authentication failed")
    || lower.includes("permission denied")
    || lower.includes("could not read username")
    || lower.includes("repository not found")
  ) {
    return "认证失败或无推送权限";
  }

  if (
    lower.includes("could not resolve host")
    || lower.includes("connection refused")
    || lower.includes("timed out")
    || lower.includes("failed to connect")
    || lower.includes("unable to access")
  ) {
    return "网络连接异常，请稍后重试";
  }

  if (lower.includes("[remote rejected]") || lower.includes("[rejected]")) {
    const reasonMatch = cleaned.match(/\[(?:remote\s+)?rejected\][^(\n]*\(([^)]+)\)/i);
    if (reasonMatch?.[1]) {
      return truncateCompactText(`远端拒绝推送（${reasonMatch[1].trim()}）`);
    }
    return "远端拒绝推送，请检查分支规则或权限";
  }

  // 通用兜底：去掉 remote:/error:/fatal:/warning: 前缀和 URL，取核心短句
  const candidateLines = errMsg
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^(?:(?:推送失败|提交推送失败)\s*[:：]\s*)+/i, "")
        .replace(/^(?:push|pull)\s+failed\s*[:：]\s*/i, "")
        .replace(/^(?:remote:\s*)?(?:warning|error|fatal|hint):\s*/i, "")
        .replace(/https?:\/\/\S+/gi, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((line) => line && !/^To\s+\S+$/i.test(line) && !/^[0-9a-f]+\.\.[0-9a-f]+/i.test(line));

  const preferredLine =
    candidateLines.find((line) => !/^See\s+for\s+more\s+information/i.test(line))
    ?? candidateLines[0]
    ?? cleaned.replace(/https?:\/\/\S+/gi, "").trim();

  return truncateCompactText(preferredLine || "未知错误");
}

export async function commitPullPushRepository(
  path: string,
  message: string,
  hooks?: { onPhase?: (phase: string) => void },
): Promise<GitCommitPullPushOutcome> {
  hooks?.onPhase?.("读取变更");
  const status = await gitStatus(path);
  const hasChanges = hasWorkingTreeChanges(status);
  const hasAhead = hasUnpushedCommits(status);
  const publishBranch = needsPublishBranch(status);
  if (!hasChanges && !hasAhead && !publishBranch) {
    return "noop";
  }

  if (hasChanges) {
    const trimmed = message.trim();
    if (!trimmed) {
      throw new Error("提交信息不能为空");
    }
    if (status.unstaged.length > 0) {
      hooks?.onPhase?.("暂存改动");
      await gitStageAll(path);
    }
    hooks?.onPhase?.("提交");
    await gitCommit(path, trimmed);
  }

  // 新本地分支尚无 upstream 时 `git pull` 会失败；此时无可拉取内容，直接进入 push -u。
  if (hasUpstreamTracking(status)) {
    hooks?.onPhase?.("拉取");
    await gitPull(path);
  }
  hooks?.onPhase?.("推送");
  await gitPush(path);
  if (hasChanges) return "committed_and_pushed";
  if (publishBranch && !hasAhead) return "published";
  return "pushed_only";
}

export interface AiCommitPullPushHooks {
  onPhase?: (phase: string) => void;
  /**
   * 当前仓库选中的执行引擎（不再使用或回退到全局默认执行环境）。
   * 不支持 oneshot 或失败时改用规则生成（不阻断推送）。
   */
  executionEngine?: SessionExecutionEngine | null;
  /** 当前仓库活跃会话选中的模型（可选）。 */
  model?: string | null;
  /** 测试可注入会话列表；默认读取当前活跃会话快照。 */
  getSessions?: () => readonly ClaudeSession[];
  /** 测试可注入按引擎读取默认模型；默认读取 Composer 模型偏好。 */
  getEngineDefaultModel?: (engine: SessionExecutionEngine) => string | null;
  /** 测试可注入；默认 `executeSessionEngineAndWait`。 */
  invokeEngine?: typeof executeSessionEngineAndWait;
  /** AI 失败、改用规则提交信息时通知调用方。 */
  onAiFallback?: (detail: { executionEngine: SessionExecutionEngine; reason: string }) => void;
}

/**
 * 一体化推送：AI 生成提交信息（仅使用当前仓库执行环境与模型；失败回退规则生成）
 * → 暂存 → 提交 → 拉取 → 推送。
 *
 * @returns 与 {@link commitPullPushRepository} 相同的结局：committed_and_pushed / pushed_only / noop
 */
export async function aiCommitPullPushRepository(
  path: string,
  hooks?: AiCommitPullPushHooks,
): Promise<GitCommitPullPushOutcome> {
  const onPhase = hooks?.onPhase;

  onPhase?.("读取变更");
  const status = await gitStatus(path);
  const changedFiles = [...status.staged, ...status.unstaged];
  let commitMessage = "";

  if (changedFiles.length > 0) {
    onPhase?.("AI 润色");
    const generated = await generateGitCommitMessageByAi({
      repositoryPath: path,
      status,
      repositoryEngine: hooks?.executionEngine,
      model: hooks?.model,
      getSessions: hooks?.getSessions,
      getEngineDefaultModel: hooks?.getEngineDefaultModel,
      invokeEngine: hooks?.invokeEngine,
    });
    commitMessage = generated.message;
    if (generated.aiFailed) {
      hooks?.onAiFallback?.({
        executionEngine:
          generated.engineUsed ?? normalizeSessionExecutionEngine(hooks?.executionEngine),
        reason: generated.failureReason ?? "执行环境调用失败",
      });
    }
  }

  return commitPullPushRepository(path, commitMessage, { onPhase });
}
