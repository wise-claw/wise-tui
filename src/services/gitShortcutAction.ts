import { Modal, message } from "antd";
import type { GitShortcutAction } from "../constants/gitUiEvents";
import { WISE_GIT_REPOSITORY_STATUS_REFRESH } from "../constants/gitUiEvents";
import { openCodeReviewDrawer, type OpenCodeReviewDetail } from "../constants/workflowUiEvents";
import type { GitShortcutTarget } from "../hooks/useGitActionShortcuts";
import { gitCommit, gitPull, gitStageAll, gitStatus } from "./git";
import { generateGitCommitMessageByAi } from "./gitCommitMessageAi";
import { commitPullPushRepository, hasUpstreamTracking, hasWorkingTreeChanges, needsGitSyncWork } from "./gitCommitPullPush";
import { evaluatePrePushCodeReview, maybeAutoCodeReviewAfterCommit } from "./codeReview";
import { promptGitCommitMessage, reportGitPushError, reportGitPushOutcome } from "../components/GitPanel/promptGitCommitMessage";
import { refreshGitRepositoryStats } from "../stores/gitRepositoryStatsStore";
import { refreshGitRepositoryExplorerStatus } from "../stores/gitRepositoryExplorerStatusStore";
import { beginGitOperationActivity, endGitOperationActivity } from "../stores/gitOperationActivityStore";
import { loadCodeReviewSettings } from "./codeReview/codeReviewSettings";
import { wiseHudExit, wiseHudOpenCodeReview } from "./wiseHud";

const dependencies = {
  gitStatus, gitStageAll, gitCommit, gitPull, generateGitCommitMessageByAi, commitPullPushRepository,
  evaluatePrePushCodeReview, maybeAutoCodeReviewAfterCommit, promptGitCommitMessage,
  reportGitPushOutcome, reportGitPushError, openCodeReviewDrawer,
  refreshGitRepositoryStats, refreshGitRepositoryExplorerStatus,
  message, confirm: Modal.confirm,
};

/** Git 面板未挂载时仍可操作当前仓库，沿用 AI 提交信息及配置的推送前审查。 */
export async function runGitShortcutAction(action: GitShortcutAction, target: GitShortcutTarget, overrides: Partial<typeof dependencies> = {}): Promise<void> {
  const { gitStatus, gitStageAll, gitCommit, gitPull, generateGitCommitMessageByAi, commitPullPushRepository,
    evaluatePrePushCodeReview, maybeAutoCodeReviewAfterCommit, promptGitCommitMessage,
    reportGitPushOutcome, reportGitPushError, openCodeReviewDrawer,
    refreshGitRepositoryStats, refreshGitRepositoryExplorerStatus, message, confirm } = { ...dependencies, ...overrides };
  const { repositoryPath, repositoryName, executionEngine } = target;
  if (action === "review") {
    const settings = await loadCodeReviewSettings(repositoryPath);
    openCodeReviewDrawer({ repositoryPath, repositoryName, executionEngine, autoStart: false, initialScope: settings.defaultScope });
    return;
  }
  const key = `git-shortcut:${repositoryPath}`;
  const progress = (phase: string) => message.loading({ key, content: `${repositoryName || repositoryPath}：${phase}`, duration: 0 });
  // 快捷键按下即进入处理态（顶栏徽标），不等 status/AI 等前置阶段结束。
  beginGitOperationActivity(repositoryPath);
  progress("读取变更");
  try {
    const status = await gitStatus(repositoryPath);
    if (action === "pull") {
      if (!hasUpstreamTracking(status)) {
        message.info("当前分支尚未配置上游，请先推送并关联远端分支");
        return;
      }
      progress("拉取");
      await gitPull(repositoryPath);
      message.success("已拉取远程更新");
      return;
    }
    const hasChanges = hasWorkingTreeChanges(status);
    if (action === "commit" ? !hasChanges : !needsGitSyncWork(status)) {
      message.info(action === "commit" ? "没有可提交的改动" : "当前没有需要推送的内容");
      return;
    }
    let commitMessage = "";
    if (hasChanges) {
      progress("AI 生成提交信息");
      const generated = await generateGitCommitMessageByAi({ repositoryPath, status, repositoryEngine: executionEngine });
      commitMessage = generated.message.trim();
      if (generated.aiFailed || !commitMessage) {
        const entered = await promptGitCommitMessage({
          initialValue: commitMessage,
          okText: action === "commit" ? "提交" : "提交并推送",
          hint: "AI 未能生成提交信息，请确认或修改后继续。",
        });
        if (!entered) return;
        commitMessage = entered;
      }
    }
    if (action === "push") {
      progress("推送前审查");
      const decision = await evaluatePrePushCodeReview({ repositoryPath, executionEngine, hasUncommittedChanges: hasChanges });
      if (decision.action !== "continue") {
        const confirmed = decision.action === "confirm" && await new Promise<boolean>(resolve => {
          confirm({ title: "推送前审查发现高危问题", content: decision.reason,
            okText: "仍要推送", cancelText: "查看详情", maskClosable: true,
            onOk: () => resolve(true), onCancel: () => resolve(false) });
        });
        if (!confirmed) {
          if (decision.action === "abort") message.error(decision.reason);
          if (decision.run) openCodeReviewDrawer({ repositoryPath, executionEngine, autoStart: false,
            initialScope: hasChanges ? "uncommitted" : "branch", seededRun: decision.run });
          return;
        }
      }
      reportGitPushOutcome(await commitPullPushRepository(repositoryPath, commitMessage, { onPhase: progress }));
    } else {
      progress("提交");
      // 与面板保持一致：已有暂存内容时只提交暂存区，否则暂存当前改动。
      const latest = await gitStatus(repositoryPath);
      if (latest.staged.length === 0) {
        if (latest.unstaged.length === 0) { message.info("没有可提交的改动"); return; }
        await gitStageAll(repositoryPath);
      }
      await gitCommit(repositoryPath, commitMessage);
      message.success("已提交");
      void maybeAutoCodeReviewAfterCommit({ repositoryPath, repositoryName, executionEngine });
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (action === "push") reportGitPushError(detail);
    else message.error(`${action === "pull" ? "拉取" : "提交"}失败：${detail}`);
  } finally {
    endGitOperationActivity(repositoryPath);
    message.destroy(key);
    refreshGitRepositoryStats(repositoryPath);
    refreshGitRepositoryExplorerStatus(repositoryPath);
    window.dispatchEvent(new CustomEvent(WISE_GIT_REPOSITORY_STATUS_REFRESH, { detail: { path: repositoryPath } }));
  }
}

/**
 * HUD 内直接执行提交 / 推送 / 拉取，反馈留在浮窗；
 * 审查抽屉只在主窗口挂载，因此先退出 HUD 再转发打开请求。
 */
export async function runHudGitShortcutAction(
  action: GitShortcutAction,
  target: GitShortcutTarget,
): Promise<void> {
  const openReview = (detail: OpenCodeReviewDetail) => {
    void wiseHudExit()
      .then(() => wiseHudOpenCodeReview(detail))
      .catch((error) => {
        message.error(`打开代码审查失败：${error instanceof Error ? error.message : String(error)}`);
      });
  };
  return runGitShortcutAction(action, target, {
    openCodeReviewDrawer: openReview,
    maybeAutoCodeReviewAfterCommit: (input) => maybeAutoCodeReviewAfterCommit(input, openReview),
  });
}
