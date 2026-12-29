import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { message } from "antd";
import type { GitStatusResponse } from "../types";
import {
  getGitOperationActivitySnapshot,
  resetGitOperationActivityStoreForTests,
} from "../stores/gitOperationActivityStore";
import { runGitShortcutAction } from "./gitShortcutAction";

const globals = globalThis as unknown as Record<string, unknown>;
const previousWindow = globals.window;
beforeEach(() => { globals.window = { dispatchEvent: mock(() => true) }; });
afterEach(() => { globals.window = previousWindow; resetGitOperationActivityStoreForTests(); });
const target = { repositoryPath: "/repo", repositoryName: "当前仓库", executionEngine: "codex-rpc" as const };

function harness(statusPatch: Partial<GitStatusResponse> = {}) {
  const status = { branch: "main", upstream: "origin/main", ahead: 0, behind: 0,
    staged: [], unstaged: [{ path: "new.ts", status: "M" }], ...statusPatch } as GitStatusResponse;
  const deps = {
    gitStatus: mock(async () => status),
    gitStageAll: mock(async () => {}),
    gitCommit: mock(async () => "sha"),
    gitPull: mock(async () => {}),
    generateGitCommitMessageByAi: mock(async () => ({ message: "feat: 快捷键", aiFailed: false })),
    commitPullPushRepository: mock(async () => "committed_and_pushed" as const),
    evaluatePrePushCodeReview: mock(async () => ({ action: "continue" as string })),
    maybeAutoCodeReviewAfterCommit: mock(async () => false),
    promptGitCommitMessage: mock(async () => "feat: 手动信息" as string | null),
    reportGitPushOutcome: mock(() => {}), reportGitPushError: mock(() => {}),
    openCodeReviewDrawer: mock(() => {}), refreshGitRepositoryStats: mock(() => {}),
    refreshGitRepositoryExplorerStatus: mock(() => {}),
    message: { loading: mock(() => {}), info: mock(() => {}), success: mock(() => {}),
      error: mock(() => {}), destroy: mock(() => {}) } as unknown as typeof message,
    confirm: mock(() => { throw new Error("unexpected confirmation"); }),
  };
  return { deps, overrides: deps as unknown as NonNullable<Parameters<typeof runGitShortcutAction>[2]> };
}

test("面板未挂载时可 AI 生成信息并提交，未暂存时先暂存，不触发推送", async () => {
  const { deps, overrides } = harness();
  const targetWithModel = { ...target, model: "gpt-5.4-codex" };
  await runGitShortcutAction("commit", targetWithModel, overrides);
  expect(deps.generateGitCommitMessageByAi).toHaveBeenCalledWith(expect.objectContaining({
    repositoryPath: "/repo",
    repositoryEngine: "codex-rpc",
    model: "gpt-5.4-codex",
  }));
  expect(deps.gitStageAll).toHaveBeenCalledWith("/repo");
  expect(deps.gitCommit).toHaveBeenCalledWith("/repo", "feat: 快捷键");
  expect(deps.commitPullPushRepository).not.toHaveBeenCalled();
  expect(deps.maybeAutoCodeReviewAfterCommit).toHaveBeenCalledWith(target);
  expect(deps.refreshGitRepositoryStats).toHaveBeenCalledWith("/repo");
});

test("审查快捷键只打开当前仓库的审查，不读取状态或提交推送", async () => {
  const { deps, overrides } = harness();
  await runGitShortcutAction("review", target, overrides);
  expect(deps.openCodeReviewDrawer).toHaveBeenCalledWith(expect.objectContaining({ repositoryPath: "/repo", repositoryName: "当前仓库", autoStart: false }));
  expect(deps.gitStatus).not.toHaveBeenCalled();
  expect(deps.gitCommit).not.toHaveBeenCalled();
  expect(deps.commitPullPushRepository).not.toHaveBeenCalled();
});

test("已有暂存文件时保留暂存范围，AI 失败可以取消而不提交", async () => {
  const { deps, overrides } = harness({ staged: [{ path: "staged.ts", status: "M" }] as GitStatusResponse["staged"] });
  await runGitShortcutAction("commit", target, overrides);
  expect(deps.gitStageAll).not.toHaveBeenCalled();
  expect(deps.gitCommit).toHaveBeenCalledTimes(1);
  deps.gitCommit.mockClear();
  deps.generateGitCommitMessageByAi.mockImplementation(async () => ({ message: "chore: 兜底", aiFailed: true }));
  deps.promptGitCommitMessage.mockImplementation(async () => null);
  await runGitShortcutAction("commit", target, overrides);
  expect(deps.promptGitCommitMessage).toHaveBeenCalledWith(expect.objectContaining({ okText: "提交" }));
  expect(deps.gitCommit).not.toHaveBeenCalled();
});

test("仅有待推送提交时不生成新提交信息，仍经过配置的推送前审查", async () => {
  const { deps, overrides } = harness({ staged: [], unstaged: [], ahead: 2 });
  await runGitShortcutAction("push", target, overrides);
  expect(deps.generateGitCommitMessageByAi).not.toHaveBeenCalled();
  expect(deps.evaluatePrePushCodeReview).toHaveBeenCalledWith(expect.objectContaining({ hasUncommittedChanges: false }));
  expect(deps.commitPullPushRepository).toHaveBeenCalledWith("/repo", "");
});

test("推送前审查阻止时不会提交或推送，异常时会释放活动态并报告错误", async () => {
  const { deps, overrides } = harness();
  deps.evaluatePrePushCodeReview.mockImplementation(async () => ({ action: "abort", reason: "需修复高危问题" }));
  await runGitShortcutAction("push", target, overrides);
  expect(deps.commitPullPushRepository).not.toHaveBeenCalled();
  expect(deps.message.error).toHaveBeenCalledWith("需修复高危问题");
  deps.evaluatePrePushCodeReview.mockImplementation(async () => { throw new Error("审查失败"); });
  await runGitShortcutAction("push", target, overrides);
  expect(deps.reportGitPushError).toHaveBeenCalledWith("审查失败");
  expect(getGitOperationActivitySnapshot("/repo")).toBe(false);
  expect(deps.message.loading).not.toHaveBeenCalled();
});

test("干净且已同步的仓库不会调用 AI、提交或推送", async () => {
  const { deps, overrides } = harness({ staged: [], unstaged: [] });
  await runGitShortcutAction("commit", target, overrides);
  await runGitShortcutAction("push", target, overrides);
  expect(deps.generateGitCommitMessageByAi).not.toHaveBeenCalled();
  expect(deps.gitCommit).not.toHaveBeenCalled();
  expect(deps.commitPullPushRepository).not.toHaveBeenCalled();
});

test("拉取只调用 git pull，不生成信息、暂存、提交或推送", async () => {
  const { deps, overrides } = harness({ behind: 3 });
  await runGitShortcutAction("pull", target, overrides);
  expect(deps.gitPull).toHaveBeenCalledWith("/repo");
  expect(deps.generateGitCommitMessageByAi).not.toHaveBeenCalled();
  expect(deps.gitStageAll).not.toHaveBeenCalled();
  expect(deps.gitCommit).not.toHaveBeenCalled();
  expect(deps.commitPullPushRepository).not.toHaveBeenCalled();
  expect(deps.refreshGitRepositoryStats).toHaveBeenCalledWith("/repo");
});

test("没有上游时不拉取，拉取失败后显示错误并释放活动态", async () => {
  const missing = harness({ upstream: undefined });
  await runGitShortcutAction("pull", target, missing.overrides);
  expect(missing.deps.gitPull).not.toHaveBeenCalled();
  const { deps, overrides } = harness();
  deps.gitPull.mockImplementation(async () => { throw new Error("network offline"); });
  await runGitShortcutAction("pull", target, overrides);
  expect(deps.message.error).toHaveBeenCalledWith("拉取失败：network offline");
  expect(getGitOperationActivitySnapshot("/repo")).toBe(false);
  expect(deps.message.loading).not.toHaveBeenCalled();
});

test("快捷键按下即进入处理态，读取变更阶段徽标可见，结束/失败后释放", async () => {
  const { deps, overrides } = harness();
  let resolveStatus: ((value: GitStatusResponse) => void) | null = null;
  deps.gitStatus.mockImplementationOnce(() => new Promise<GitStatusResponse>((resolve) => { resolveStatus = resolve; }));
  const task = runGitShortcutAction("commit", target, overrides);
  expect(getGitOperationActivitySnapshot("/repo")).toBe(true);
  resolveStatus!({ branch: "main", upstream: "origin/main", ahead: 0, behind: 0,
    staged: [], unstaged: [{ path: "new.ts", status: "M" }] } as GitStatusResponse);
  await task;
  expect(getGitOperationActivitySnapshot("/repo")).toBe(false);

  const failing = harness();
  failing.deps.gitStatus.mockImplementation(async () => { throw new Error("status boom"); });
  await runGitShortcutAction("commit", target, failing.overrides);
  expect(getGitOperationActivitySnapshot("/repo")).toBe(false);
});
