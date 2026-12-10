import { useCallback, useEffect, useMemo, useRef, useState, memo, type MutableRefObject } from "react";
import { useDiffModeExpandedDirs } from "./useDiffModeExpandedDirs";
import {
  WISE_GIT_SHORTCUT_ACTION,
  GIT_COMMIT_SHORTCUT_LABEL,
  GIT_PULL_SHORTCUT_LABEL,
  GIT_PUSH_SHORTCUT_LABEL,
  GIT_REVIEW_SHORTCUT_LABEL,
  type GitShortcutActionDetail,
} from "../../constants/gitUiEvents";
import { HoverHint } from "../shared/HoverHint";
import { Button, Input, Modal, message, notification, Popconfirm, Space, Typography } from "antd";
import {
  ApartmentOutlined,
  ArrowDownOutlined,
  AuditOutlined,
  BranchesOutlined,
  CheckOutlined,
  CloudUploadOutlined,
  HistoryOutlined,
  MinusOutlined,
  PlusOutlined,
  UnorderedListOutlined,
  VerticalAlignBottomOutlined,
  VerticalAlignTopOutlined,
} from "@ant-design/icons";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import { cancelClaudeInvocation } from "../../services/claude";
import { needsPublishBranch } from "../../services/gitCommitPullPush";
import { generateGitCommitMessageByAi } from "../../services/gitCommitMessageAi";
import { gitLog } from "../../services/git";
import type { GitFileStatus, GitStatusResponse } from "../../types";
import { normalizeConventionalCommitMessage } from "../../utils/conventionalCommitMessage";
import { openCodeReviewDrawer } from "../../constants/workflowUiEvents";
import {
  buildCodeReviewToastContent,
  evaluatePrePushCodeReview,
} from "../../services/codeReview";
import { loadCodeReviewSettings } from "../../services/codeReview/codeReviewSettings";
import { useScrollEndClass } from "../../hooks/useScrollEndClass";
import { useGitChangesSelection } from "../../hooks/useGitChangesSelection";
import { LEFT_SIDEBAR_SCROLLING_CLASS } from "../../constants/leftSidebarScrollPerformance";
import { buildFileTree } from "./fileTree";
import { FileRow } from "./FileRow";
import { FileTreeView } from "./FileTreeView";
import { GitFileListSection } from "./GitFileListSection";
import { GitBranchSwitcher } from "./GitBranchSwitcher";
import { promptGitCommitMessage, resolvePushMessageAfterAi, type GitCommitDraftHandle } from "./promptGitCommitMessage";
import { beginGitOperationActivity, endGitOperationActivity } from "../../stores/gitOperationActivityStore";
import { repositoryPathsMatch } from "../../utils/repositoryMainSessionBinding";
import { RevertIcon } from "./RevertIcon";
import type { FileTreeNode, GitPanelOpenFileOptions, UnstagedViewMode } from "./types";
import {
  commitMessageArrowShortcut,
  loadCommitMessageHistory,
  navigateCommitMessageHistory,
  recordCommitMessage,
  seedCommitMessageHistory,
} from "./commitMessageHistory";

const { TextArea } = Input;
const { Text } = Typography;

function collectTreeDirPaths(files: GitFileStatus[]): string[] {
  const dirs: string[] = [];
  function collect(node: FileTreeNode) {
    if (node.isDir) {
      dirs.push(node.path);
      node.children?.forEach(collect);
    }
  }
  buildFileTree(files).forEach(collect);
  return dirs;
}

interface DiffModeProps {
  repositoryPath: string;
  /** 当前仓库选中的执行引擎；AI 生成提交信息时作为默认执行环境失败后的回退。 */
  executionEngine?: SessionExecutionEngine;
  status: GitStatusResponse;
  loading: Record<string, boolean>;
  errors: Record<string, string>;
  onStage: (path: string) => void;
  onUnstage: (path: string) => void;
  onDiscard: (path: string) => void | Promise<void>;
  onStageAll: () => void;
  onUnstageAll: () => void;
  onDiscardAll: () => void | Promise<void>;
  onCommit: (msg: string) => void;
  onCommitAndPush: (msg: string) => void;
  onPull?: () => void;
  /** 顶栏推送复用当前输入框草稿；未填写时弹窗手填。 */
  commitDraftHandleRef?: MutableRefObject<GitCommitDraftHandle | null>;
  onOpenFile?: (path: string, options?: GitPanelOpenFileOptions) => void;
  onBranchChanged?: () => void;
  onOpenHistory?: () => void;
  onOpenBranchCompare?: (opts?: { baseRef?: string; headRef?: string }) => void;
  /** 用户主动关闭某个 error banner；key 与 errors 字典的键一致（如 "commit"）。 */
  onDismissError?: (key: string) => void;
}

function DiffModeInner({
  repositoryPath,
  executionEngine,
  status,
  loading,
  errors,
  onStage,
  onUnstage,
  onDiscard,
  onStageAll,
  onUnstageAll,
  onDiscardAll,
  onCommit,
  onCommitAndPush,
  onPull,
  commitDraftHandleRef,
  onOpenFile,
  onBranchChanged,
  onOpenHistory,
  onOpenBranchCompare,
  onDismissError,
}: DiffModeProps) {
  const { stagedPath, unstagedPath } = useGitChangesSelection(repositoryPath);
  const [commitMsg, setCommitMsg] = useState("");
  const [unstagedViewMode, setUnstagedViewMode] = useState<UnstagedViewMode>("tree");
  const [stagedCollapsed, setStagedCollapsed] = useState(false);
  const [aiSummaryLoading, setAiSummaryLoadingState] = useState(false);
  const [pushPreparing, setPushPreparingState] = useState(false);
  // AI 生成 / 推送准备阶段同步上报操作活动：快捷键按下或弹层关闭后，顶栏徽标立即/持续显示处理态。
  const aiSummaryActivityPathRef = useRef<string | null>(null);
  const pushPreparingActivityPathRef = useRef<string | null>(null);
  const setAiSummaryLoading = useCallback(
    (loading: boolean) => {
      if (loading && aiSummaryActivityPathRef.current === null) {
        aiSummaryActivityPathRef.current = repositoryPath;
        beginGitOperationActivity(repositoryPath);
      } else if (!loading && aiSummaryActivityPathRef.current !== null) {
        endGitOperationActivity(aiSummaryActivityPathRef.current);
        aiSummaryActivityPathRef.current = null;
      }
      setAiSummaryLoadingState(loading);
    },
    [repositoryPath],
  );
  const setPushPreparing = useCallback(
    (preparing: boolean) => {
      if (preparing && pushPreparingActivityPathRef.current === null) {
        pushPreparingActivityPathRef.current = repositoryPath;
        beginGitOperationActivity(repositoryPath);
      } else if (!preparing && pushPreparingActivityPathRef.current !== null) {
        endGitOperationActivity(pushPreparingActivityPathRef.current);
        pushPreparingActivityPathRef.current = null;
      }
      setPushPreparingState(preparing);
    },
    [repositoryPath],
  );
  const diffRootRef = useRef<HTMLDivElement | null>(null);
  const [commitHistory, setCommitHistory] = useState<string[]>([]);
  const commitMsgRef = useRef(commitMsg);
  const hasChangesRef = useRef(false);
  const commitSubmitLockRef = useRef(false);
  const aiInvocationKeyRef = useRef<string | null>(null);
  const aiGenerationCancelledRef = useRef(false);
  const commitHistoryRef = useRef<string[]>([]);
  const commitHistoryIndexRef = useRef(-1);
  const commitHistoryDraftRef = useRef("");
  const commitHistoryLoadGenerationRef = useRef(0);
  const repositoryPathRef = useRef(repositoryPath);
  commitMsgRef.current = commitMsg;
  commitHistoryRef.current = commitHistory;
  repositoryPathRef.current = repositoryPath;

  const resetCommitHistoryNavigation = useCallback(() => {
    commitHistoryIndexRef.current = -1;
    commitHistoryDraftRef.current = "";
  }, []);

  useEffect(() => {
    let cancelled = false;
    const generation = ++commitHistoryLoadGenerationRef.current;
    resetCommitHistoryNavigation();
    commitHistoryRef.current = [];
    setCommitHistory([]);
    void (async () => {
      let history = await loadCommitMessageHistory(repositoryPath);
      if (cancelled || generation !== commitHistoryLoadGenerationRef.current) return;
      if (history.length === 0) {
        try {
          const log = await gitLog(repositoryPath, 20);
          history = await seedCommitMessageHistory(
            repositoryPath,
            log.entries.map((entry) => entry.summary),
          );
        } catch {
          history = [];
        }
      }
      if (cancelled || generation !== commitHistoryLoadGenerationRef.current) return;
      commitHistoryRef.current = history;
      setCommitHistory(history);
    })();
    return () => {
      cancelled = true;
    };
  }, [repositoryPath, resetCommitHistoryNavigation]);

  const recordCommitMessageForRepository = useCallback(
    (message: string) => {
      const generation = ++commitHistoryLoadGenerationRef.current;
      void recordCommitMessage(repositoryPath, message).then((history) => {
        if (generation !== commitHistoryLoadGenerationRef.current || repositoryPathRef.current !== repositoryPath) return;
        commitHistoryRef.current = history;
        setCommitHistory(history);
      });
      resetCommitHistoryNavigation();
    },
    [repositoryPath, resetCommitHistoryNavigation],
  );

  useEffect(() => {
    if (!commitDraftHandleRef) return;
    commitDraftHandleRef.current = {
      getMessage: () => commitMsgRef.current,
      clear: () => setCommitMsg(""),
    };
    return () => {
      commitDraftHandleRef.current = null;
    };
  }, [commitDraftHandleRef]);

  const hasStaged = status.staged.length > 0;
  const hasUnstaged = status.unstaged.length > 0;
  const hasChanges = hasStaged || hasUnstaged;
  const diffScrollRef = useRef<HTMLDivElement | null>(null);
  useScrollEndClass(diffScrollRef, LEFT_SIDEBAR_SCROLLING_CLASS, 180, {
    relieveSidePanelPriority: true,
  });
  const ahead = status.ahead ?? 0;
  const behind = status.behind ?? 0;
  hasChangesRef.current = hasChanges;
  const needsPublish = needsPublishBranch(status);

  const handleOpenCodeReview = useCallback(() => {
    void loadCodeReviewSettings(repositoryPath)
      .then((settings) => {
        openCodeReviewDrawer({
          repositoryPath,
          executionEngine,
          autoStart: false,
          initialScope: settings.defaultScope,
        });
      })
      .catch(() => {
        openCodeReviewDrawer({
          repositoryPath,
          executionEngine,
          autoStart: false,
          initialScope: "branch",
        });
      });
  }, [executionEngine, repositoryPath]);

  const canCommit = commitMsg.trim().length > 0 && hasChanges && !loading.commit && !loading.commitAndPush;
  const canPush =
    (hasChanges || ahead > 0 || needsPublish) &&
    !loading.commit &&
    !loading.commitAndPush &&
    !aiSummaryLoading &&
    !pushPreparing;

  useEffect(() => {
    if (!loading.commit && !loading.commitAndPush) {
      commitSubmitLockRef.current = false;
    }
  }, [loading.commit, loading.commitAndPush]);

  const renderStagedRow = useCallback(
    (file: GitFileStatus) => (
      <FileRow file={file} section="staged" selected={stagedPath === file.path} onUnstage={onUnstage} onOpenFile={onOpenFile} />
    ),
    [onUnstage, onOpenFile, stagedPath],
  );

  const renderUnstagedRow = useCallback(
    (file: GitFileStatus) => (
      <FileRow
        file={file}
        section="unstaged"
        selected={unstagedPath === file.path}
        onStage={onStage}
        onDiscard={onDiscard}
        onOpenFile={onOpenFile}
      />
    ),
    [onDiscard, onOpenFile, onStage, unstagedPath],
  );

  const useTreeView = unstagedViewMode === "tree";

  const stagedTreeDirPaths = useMemo(() => {
    if (!useTreeView) return [];
    return collectTreeDirPaths(status.staged);
  }, [status.staged, useTreeView]);

  const unstagedTreeDirPaths = useMemo(() => {
    if (!useTreeView) return [];
    return collectTreeDirPaths(status.unstaged);
  }, [status.unstaged, useTreeView]);

  const stagedExpand = useDiffModeExpandedDirs(repositoryPath, stagedTreeDirPaths, "staged");
  const unstagedExpand = useDiffModeExpandedDirs(repositoryPath, unstagedTreeDirPaths, "unstaged");

  const handleToggleStagedTree = useCallback(() => {
    if (stagedExpand.isTreeAllExpanded) {
      stagedExpand.collapseAll();
    } else {
      stagedExpand.expandAll(stagedTreeDirPaths);
    }
  }, [
    stagedExpand.isTreeAllExpanded,
    stagedExpand.collapseAll,
    stagedExpand.expandAll,
    stagedTreeDirPaths,
  ]);

  const handleToggleUnstagedTree = useCallback(() => {
    if (unstagedExpand.isTreeAllExpanded) {
      unstagedExpand.collapseAll();
    } else {
      unstagedExpand.expandAll(unstagedTreeDirPaths);
    }
  }, [
    unstagedExpand.isTreeAllExpanded,
    unstagedExpand.collapseAll,
    unstagedExpand.expandAll,
    unstagedTreeDirPaths,
  ]);

  const generateCommitMessageByAi = useCallback(async (): Promise<{
    message: string;
    aiFailed: boolean;
    failureReason?: string;
  }> => {
    return generateGitCommitMessageByAi({
      repositoryPath,
      status,
      repositoryEngine: executionEngine,
      onInvocationKey: (invocationKey) => {
        aiInvocationKeyRef.current = invocationKey;
      },
      isCancelled: () => aiGenerationCancelledRef.current,
    });
  }, [executionEngine, repositoryPath, status]);

  const handleGenerateCommitByAi = useCallback(async () => {
    if (aiSummaryLoading) return;
    aiGenerationCancelledRef.current = false;
    aiInvocationKeyRef.current = null;
    setAiSummaryLoading(true);
    try {
      const generated = await generateCommitMessageByAi();
      if (aiGenerationCancelledRef.current) return;
      resetCommitHistoryNavigation();
      setCommitMsg(generated.message);
      if (generated.aiFailed) {
        message.warning(`AI 生成失败，已填充默认提交信息：${generated.failureReason ?? "未知原因"}`);
      }
    } finally {
      if (!aiGenerationCancelledRef.current) {
        setAiSummaryLoading(false);
      }
      aiInvocationKeyRef.current = null;
    }
  }, [aiSummaryLoading, generateCommitMessageByAi, resetCommitHistoryNavigation, setAiSummaryLoading]);

  const cancelPushPreparation = useCallback(() => {
    aiGenerationCancelledRef.current = true;
    const invocationKey = aiInvocationKeyRef.current;
    if (invocationKey) {
      void cancelClaudeInvocation(invocationKey).catch(() => {});
    }
    aiInvocationKeyRef.current = null;
    commitSubmitLockRef.current = false;
    setAiSummaryLoading(false);
    setPushPreparing(false);
  }, [setAiSummaryLoading, setPushPreparing]);

  /** 在 TextArea blur 之前于 pointerdown 触发，避免「第一次点击只失焦不提交」。 */
  const submitCommit = useCallback(() => {
    if (loading.commit || loading.commitAndPush || commitSubmitLockRef.current) return;
    const rawMsg = commitMsgRef.current.trim();
    if (!rawMsg || !hasChangesRef.current) return;
    const trimmed = normalizeConventionalCommitMessage(rawMsg);
    commitSubmitLockRef.current = true;
    recordCommitMessageForRepository(trimmed);
    onCommit(trimmed);
    setCommitMsg("");
  }, [loading.commit, loading.commitAndPush, onCommit, recordCommitMessageForRepository]);

  const submitCommitAndPush = useCallback(async () => {
    if (loading.commit || loading.commitAndPush || commitSubmitLockRef.current || pushPreparing || aiSummaryLoading) {
      return;
    }
    const publishOnly = !hasChangesRef.current && needsPublishBranch(status) && ahead <= 0;
    if (!hasChangesRef.current && ahead <= 0 && !publishOnly) return;

    commitSubmitLockRef.current = true;

    // 仅发布本地分支到远端：无需提交信息 / AI 润色。
    if (publishOnly) {
      onCommitAndPush("");
      return;
    }

    const rawMsg = commitMsgRef.current.trim();
    let trimmed = rawMsg ? normalizeConventionalCommitMessage(rawMsg) : "";
    try {
      if (!trimmed && hasChangesRef.current) {
        aiGenerationCancelledRef.current = false;
        aiInvocationKeyRef.current = null;
        setPushPreparing(true);
        setAiSummaryLoading(true);
        let generated: Awaited<ReturnType<typeof generateCommitMessageByAi>>;
        try {
          generated = await generateCommitMessageByAi();
          if (aiGenerationCancelledRef.current) {
            commitSubmitLockRef.current = false;
            return;
          }
        } finally {
          if (!aiGenerationCancelledRef.current) {
            setAiSummaryLoading(false);
            setPushPreparing(false);
          }
          aiInvocationKeyRef.current = null;
        }
        if (aiGenerationCancelledRef.current) {
          commitSubmitLockRef.current = false;
          return;
        }
        const afterAi = resolvePushMessageAfterAi(generated);
        if (afterAi.kind === "push") {
          trimmed = afterAi.message;
          resetCommitHistoryNavigation();
          setCommitMsg(trimmed);
        } else {
          const entered = await promptGitCommitMessage({
            initialValue: afterAi.initialValue,
            hint: generated.failureReason
              ? `AI 未能生成提交信息（${generated.failureReason}），请确认或修改后推送。`
              : "AI 未能生成提交信息，请确认或修改后推送。",
          });
          if (!entered) {
            commitSubmitLockRef.current = false;
            return;
          }
          trimmed = entered;
          resetCommitHistoryNavigation();
          setCommitMsg(trimmed);
        }
      }
      if (!trimmed && hasChangesRef.current) {
        message.warning("请先填写或生成提交信息");
        commitSubmitLockRef.current = false;
        return;
      }

      setPushPreparing(true);
      try {
        const decision = await evaluatePrePushCodeReview({
          repositoryPath,
          hasUncommittedChanges: hasChangesRef.current,
          executionEngine,
          onInvocationKey: (key) => {
            aiInvocationKeyRef.current = key;
          },
        });
        if (aiGenerationCancelledRef.current) {
          commitSubmitLockRef.current = false;
          return;
        }
        if (decision.action === "abort") {
          message.error(decision.reason);
          if (decision.run) {
            openCodeReviewDrawer({
              repositoryPath,
              executionEngine,
              autoStart: false,
              initialScope: hasChangesRef.current ? "uncommitted" : "branch",
              seededRun: decision.run,
            });
          }
          commitSubmitLockRef.current = false;
          return;
        }
        if (decision.action === "confirm") {
          const confirmed = await new Promise<boolean>((resolve) => {
            Modal.confirm({
              title: "推送前审查发现高危问题",
              content: decision.reason,
              okText: "仍要推送",
              cancelText: "查看详情",
              onOk: () => resolve(true),
              onCancel: () => resolve(false),
            });
          });
          if (!confirmed) {
            openCodeReviewDrawer({
              repositoryPath,
              executionEngine,
              autoStart: false,
              initialScope: hasChangesRef.current ? "uncommitted" : "branch",
              seededRun: decision.run,
            });
            commitSubmitLockRef.current = false;
            return;
          }
        }
        if (decision.action === "continue" && decision.run) {
          const toast = buildCodeReviewToastContent(decision.run, { context: "pre-push" });
          if (toast.actionable) {
            const seededRun = decision.run;
            const notificationKey = `code-review-pre-push-${seededRun.id}`;
            notification.open({
              key: notificationKey,
              type: toast.level,
              message: toast.title,
              description: toast.description,
              duration: 6,
              btn: (
                <Button
                  size="small"
                  type="primary"
                  onClick={() => {
                    notification.destroy(notificationKey);
                    openCodeReviewDrawer({
                      repositoryPath,
                      executionEngine,
                      autoStart: false,
                      initialScope: hasChangesRef.current ? "uncommitted" : "branch",
                      seededRun,
                    });
                  }}
                >
                  查看详情
                </Button>
              ),
            });
          }
        }
      } finally {
        if (!aiGenerationCancelledRef.current) {
          setPushPreparing(false);
        }
        aiInvocationKeyRef.current = null;
      }

      recordCommitMessageForRepository(trimmed);
      onCommitAndPush(trimmed);
      setCommitMsg("");
    } catch {
      commitSubmitLockRef.current = false;
      setPushPreparing(false);
    }
  }, [
    ahead,
    aiSummaryLoading,
    executionEngine,
    generateCommitMessageByAi,
    loading.commit,
    loading.commitAndPush,
    onCommitAndPush,
    pushPreparing,
    repositoryPath,
    recordCommitMessageForRepository,
    resetCommitHistoryNavigation,
    setAiSummaryLoading,
    setPushPreparing,
    status,
  ]);

  useEffect(() => {
    const handle = (event: Event) => {
      const request = event as CustomEvent<GitShortcutActionDetail>;
      if (request.defaultPrevented || !repositoryPathsMatch(request.detail.path, repositoryPath)) return;
      if (request.detail.action === "review") return;
      // 保活隐藏态（如左栏切走或折叠的 Git 面板）不抢占快捷键，交由 runGitShortcutAction 统一拉取最新状态并展示进度/处理态。
      if (diffRootRef.current?.closest("[hidden], .app-repo-panel-collapsible--collapsed")) return;
      if (request.detail.action === "pull" && !onPull) return;
      if (commitSubmitLockRef.current || aiSummaryLoading || pushPreparing || loading.commit || loading.commitAndPush || loading.push || loading.pull) {
        request.preventDefault();
        return;
      }
      if (request.detail.action === "commit" && !commitMsgRef.current.trim()) return;
      request.preventDefault();
      if (request.detail.action === "pull") {
        if (needsPublishBranch(status)) message.info("当前分支尚未配置上游，请先推送并关联远端分支");
        else onPull?.();
      } else if (request.detail.action === "push") void submitCommitAndPush();
      else submitCommit();
    };
    window.addEventListener(WISE_GIT_SHORTCUT_ACTION, handle);
    return () => window.removeEventListener(WISE_GIT_SHORTCUT_ACTION, handle);
  }, [aiSummaryLoading, loading.commit, loading.commitAndPush, loading.pull, loading.push, onPull, pushPreparing, repositoryPath, status, submitCommit, submitCommitAndPush]);

  return (
    <div ref={diffRootRef} className="git-diff-mode" data-git-repository-path={repositoryPath}>
      {errors.commit && (
        <div className="git-error-banner">
          <Text type="danger" style={{ fontSize: 12 }}>{errors.commit}</Text>
          <Button
            title="关闭错误提示"
            type="text"
            size="small"
            aria-label="关闭错误提示"
            icon={<span style={{ fontSize: 14 }}>&times;</span>}
            onClick={() => onDismissError?.("commit")}
          />
        </div>
      )}

      {status.branch && (hasChanges || commitMsg.trim().length > 0 || needsPublish || ahead > 0) ? (
        <div className="git-diff-mode__head">
          {hasChanges || commitMsg.trim().length > 0 ? (
          <div className="git-commit-section">
            <form
              className="git-commit-card"
              onSubmit={(event) => {
                event.preventDefault();
                submitCommit();
              }}
            >
              <TextArea
                title="提交信息：空内容时 ↑/↓ 回显历史；⌘Enter / Ctrl+Enter 提交；⌘⇧Enter / Ctrl+Shift+Enter 提交并推送"
                className="git-commit-card__input"
                variant="borderless"
                placeholder={
                  hasChanges
                    ? "提交信息（⌘Enter）…"
                    : needsPublish
                      ? "本地分支尚未同步到远端，可直接同步"
                      : ahead > 0
                        ? `工作区干净，有 ${ahead} 个提交待推送`
                        : "暂无本地变更"
                }
                value={commitMsg}
                onChange={(e) => {
                  resetCommitHistoryNavigation();
                  setCommitMsg(e.target.value);
                }}
                onKeyDown={(event) => {
                  const direction = commitMessageArrowShortcut(event.nativeEvent);
                  const navigatingHistory = commitHistoryIndexRef.current !== -1;
                  const canNavigateHistory =
                    direction === "up"
                      ? navigatingHistory || commitMsgRef.current.trim().length === 0
                      : direction === "down" && navigatingHistory;
                  if (direction && canNavigateHistory) {
                    const result = navigateCommitMessageHistory(
                      direction,
                      commitMsgRef.current,
                      commitHistoryIndexRef.current,
                      commitHistoryRef.current,
                      commitHistoryDraftRef.current,
                    );
                    if (result.index !== commitHistoryIndexRef.current) {
                      event.preventDefault();
                      if (result.savedDraft != null) commitHistoryDraftRef.current = result.savedDraft;
                      commitHistoryIndexRef.current = result.index;
                      setCommitMsg(result.message);
                    }
                  }
                  if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
                  event.preventDefault();
                  if (event.shiftKey) {
                    void submitCommitAndPush();
                    return;
                  }
                  submitCommit();
                }}
              rows={1}
              autoSize={{ minRows: 1, maxRows: 2 }}
            />
            <div className="git-commit-card__footer">
              <Button
                type="text"
                size="small"
                className="git-ai-summary-btn"
                title="根据当前变更 AI 生成提交信息"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void handleGenerateCommitByAi()}
                loading={aiSummaryLoading && !pushPreparing}
                disabled={aiSummaryLoading || loading.commitAndPush || !hasChanges}
              >
                AI 生成
              </Button>
              <Button
                htmlType="button"
                type="text"
                size="small"
                className="git-commit-btn"
                title={`提交（${GIT_COMMIT_SHORTCUT_LABEL}；提交信息框内 ⌘Enter / Ctrl+Enter）`}
                disabled={!canCommit || loading.commit}
                icon={<CheckOutlined />}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.preventDefault();
                  submitCommit();
                }}
              >
                {loading.commit ? "提交中..." : "提交"}
              </Button>
              <div className="git-commit-card__push-group">
                <Button
                  htmlType="button"
                  type="text"
                  size="small"
                  className="git-push-btn"
                  title={
                    needsPublish && !hasChanges && ahead <= 0
                      ? `将本地分支同步（发布）到远端（${GIT_PUSH_SHORTCUT_LABEL}）`
                      : `AI 生成提交信息并提交、拉取、推送；失败时可手填（${GIT_PUSH_SHORTCUT_LABEL}）`
                  }
                  disabled={!canPush}
                  icon={<CloudUploadOutlined />}
                  onMouseDown={(event) => event.preventDefault()}
                  onPointerDown={(event) => {
                    if (event.button !== 0 || !canPush) return;
                    event.preventDefault();
                    void submitCommitAndPush();
                  }}
                >
                  {loading.commitAndPush
                    ? "推送中..."
                    : pushPreparing
                      ? "生成中..."
                      : needsPublish && !hasChanges && ahead <= 0
                        ? "同步到远端"
                        : "推送"}
                </Button>
                {pushPreparing ? (
                  <Button
                    htmlType="button"
                    type="text"
                    size="small"
                    className="git-push-cancel-btn"
                    title="取消 AI 生成"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={cancelPushPreparation}
                  >
                    取消
                  </Button>
                ) : null}
              </div>
            </div>
          </form>
          </div>
          ) : null}

          <div className={`git-push-section${!hasChanges && !commitMsg.trim() ? " git-push-section--clean" : ""}`}>
            <div className="git-change-summary" aria-label={`变更合计，新增 ${status.additions} 行，删除 ${status.deletions} 行`}>
              <span className="git-change-summary__label">变更</span>
              <span className="git-file-add">+{status.additions}</span>
              <span className="git-change-summary__divider" aria-hidden />
              <span className="git-file-del">-{status.deletions}</span>
            </div>
            <div className="git-push-section__actions">
              <GitBranchSwitcher
                repositoryPath={repositoryPath}
                branchHint={status.branch}
                onBranchChanged={onBranchChanged}
                onCompareWithBranch={onOpenBranchCompare}
              />
              {hasChanges ? (
                <span className="git-view-toggle">
                  <Button
                    title="树状视图"
                    type={unstagedViewMode === "tree" ? "primary" : "text"}
                    size="small"
                    icon={<ApartmentOutlined />}
                    onClick={() => setUnstagedViewMode("tree")}
                    style={{ width: 20, height: 18, padding: 0, fontSize: 11 }}
                    aria-label="树状视图"
                  />
                  <Button
                    title="列表视图"
                    type={unstagedViewMode === "list" ? "primary" : "text"}
                    size="small"
                    icon={<UnorderedListOutlined />}
                    onClick={() => setUnstagedViewMode("list")}
                    style={{ width: 20, height: 18, padding: 0, fontSize: 11 }}
                    aria-label="列表视图"
                  />
                </span>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {!hasChanges && status.branch ? (
        needsPublish ? (
          <div className="git-diff-mode__clean-card git-diff-mode__clean-card--publish" role="status">
            <div className="git-diff-mode__clean-card-head">
              <span className="git-diff-mode__clean-card-status">
                <span className="git-diff-mode__clean-icon-badge git-diff-mode__clean-icon-badge--publish" aria-hidden>
                  <CloudUploadOutlined className="git-diff-mode__empty-icon git-diff-mode__empty-icon--publish" />
                </span>
                <span>本地分支未同步</span>
              </span>
              <span
                className="git-diff-mode__publish-pill"
                title={
                  ahead > 0
                    ? `本地领先远端 ${ahead} 个提交，尚未关联远端分支`
                    : `本地分支 ${status.branch} 尚未关联远端分支`
                }
              >
                {ahead > 0 ? `待推送 ${ahead}` : "新分支"}
              </span>
            </div>
            <div className="git-diff-mode__clean-card-desc" title={`本地分支「${status.branch}」尚未同步到远端`}>
              分支 <code className="git-diff-mode__clean-card-branch">{status.branch}</code> 尚未关联远端上游
            </div>
            <div className="git-diff-mode__clean-card-actions">
              <Button
                htmlType="button"
                type="text"
                size="small"
                className="git-diff-mode__clean-push-btn"
                title={`将本地分支 ${status.branch} 推送并关联到远端（${GIT_PUSH_SHORTCUT_LABEL}）`}
                disabled={!canPush}
                loading={loading.commitAndPush || pushPreparing}
                icon={<CloudUploadOutlined />}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void submitCommitAndPush()}
              >
                {loading.commitAndPush ? "同步中..." : pushPreparing ? "检查中..." : "同步到远端"}
              </Button>
              {pushPreparing ? (
                <Button
                  htmlType="button"
                  type="text"
                  size="small"
                  className="git-push-cancel-btn"
                  onClick={cancelPushPreparation}
                >
                  取消
                </Button>
              ) : onOpenHistory ? (
                <Button
                  htmlType="button"
                  type="text"
                  size="small"
                  className="git-diff-mode__clean-history-btn"
                  icon={<HistoryOutlined />}
                  onClick={onOpenHistory}
                >
                  提交历史
                </Button>
              ) : null}
            </div>
          </div>
        ) : ahead > 0 ? (
          <div className="git-diff-mode__clean-card git-diff-mode__clean-card--ahead" role="status">
            <div className="git-diff-mode__clean-card-head">
              <span className="git-diff-mode__clean-card-status">
                <span className="git-diff-mode__clean-icon-badge" aria-hidden>
                  <CheckOutlined className="git-diff-mode__empty-icon" />
                </span>
                <span>工作区干净</span>
              </span>
              <span className="git-diff-mode__ahead-pill" title={`本地领先远端 ${ahead} 个提交`}>
                待推送 {ahead}
              </span>
            </div>
            <div className="git-diff-mode__clean-card-actions">
              <Button
                htmlType="button"
                type="text"
                size="small"
                className="git-diff-mode__clean-push-btn"
                title={`将本地 ${ahead} 个待推送提交推送至远端（${GIT_PUSH_SHORTCUT_LABEL}）`}
                disabled={!canPush}
                loading={loading.commitAndPush || pushPreparing}
                icon={<CloudUploadOutlined />}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void submitCommitAndPush()}
              >
                {loading.commitAndPush ? "推送中..." : pushPreparing ? "检查中..." : `立即推送`}
              </Button>
              {pushPreparing ? (
                <Button
                  htmlType="button"
                  type="text"
                  size="small"
                  className="git-push-cancel-btn"
                  onClick={cancelPushPreparation}
                >
                  取消
                </Button>
              ) : onOpenHistory ? (
                <Button
                  htmlType="button"
                  type="text"
                  size="small"
                  className="git-diff-mode__clean-history-btn"
                  icon={<HistoryOutlined />}
                  onClick={onOpenHistory}
                >
                  提交历史
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="git-diff-mode__empty git-diff-mode__empty--hero" role="status">
            <div className="git-diff-mode__empty-brand" aria-hidden>
              <svg
                className="git-diff-mode__empty-brand-svg"
                viewBox="0 0 28 28"
                width="22"
                height="22"
                fill="none"
              >
                <circle cx="8.5" cy="7.5" r="2.5" stroke="currentColor" strokeWidth="1.9" />
                <circle cx="8.5" cy="20.5" r="2.5" stroke="currentColor" strokeWidth="1.9" />
                <path
                  d="M8.5 10V18"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                />
                <path
                  d="M19.5 10V11.5C19.5 13.7091 17.7091 15.5 15.5 15.5H8.5"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <circle
                  cx="19.5"
                  cy="7.5"
                  r="4.2"
                  fill="var(--ant-color-success, #52c41a)"
                />
                <path
                  d="M17.6 7.55L18.95 8.9L21.5 6.35"
                  stroke="#ffffff"
                  strokeWidth="1.65"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <div className="git-diff-mode__empty-header">
              <div className="git-diff-mode__empty-heading">工作区干净</div>
              {behind > 0 ? (
                <div className="git-diff-mode__empty-subtitle git-diff-mode__empty-subtitle--behind">
                  <span className="git-diff-mode__behind-pill" title={`远端有 ${behind} 个新提交可拉取`}>
                    落后 {behind}
                  </span>
                  <span>远端有新提交可拉取</span>
                </div>
              ) : null}
            </div>
            <div className="git-diff-mode__empty-branch-pill">
              <GitBranchSwitcher
                repositoryPath={repositoryPath}
                branchHint={status.branch}
                onBranchChanged={onBranchChanged}
                onCompareWithBranch={onOpenBranchCompare}
              />
            </div>
            <div className="git-diff-mode__quick-actions">
              {onPull ? (
                <Button
                  htmlType="button"
                  type="text"
                  size="small"
                  className={`git-diff-mode__quick-btn git-diff-mode__quick-btn--pull${behind > 0 ? " git-diff-mode__quick-btn--primary" : ""}`}
                  title={behind > 0 ? `拉取远端 ${behind} 个新提交（${GIT_PULL_SHORTCUT_LABEL}）` : `拉取远程更新（${GIT_PULL_SHORTCUT_LABEL}）`}
                  loading={loading.pull}
                  disabled={loading.pull || loading.push || loading.fetch}
                  icon={<ArrowDownOutlined />}
                  onClick={onPull}
                >
                  {loading.pull ? "拉取中" : behind > 0 ? `拉取 ${behind}` : "拉取"}
                </Button>
              ) : null}
              {onOpenHistory ? (
                <Button
                  htmlType="button"
                  type="text"
                  size="small"
                  className="git-diff-mode__quick-btn git-diff-mode__quick-btn--history"
                  title="查看提交历史"
                  icon={<HistoryOutlined />}
                  onClick={onOpenHistory}
                >
                  历史
                </Button>
              ) : null}
              {onOpenBranchCompare ? (
                <Button
                  htmlType="button"
                  type="text"
                  size="small"
                  className="git-diff-mode__quick-btn git-diff-mode__quick-btn--compare"
                  title="对比两个分支的代码变更"
                  icon={<BranchesOutlined />}
                  onClick={() => onOpenBranchCompare()}
                >
                  对比
                </Button>
              ) : null}
              <Button
                htmlType="button"
                type="text"
                size="small"
                className="git-diff-mode__quick-btn git-diff-mode__quick-btn--review"
                title={`代码评审（${GIT_REVIEW_SHORTCUT_LABEL}）`}
                icon={<AuditOutlined />}
                onClick={handleOpenCodeReview}
              >
                评审
              </Button>
            </div>
          </div>
        )
      ) : null}

      {hasChanges ? (
        <div className="git-diff-mode-scroll" ref={diffScrollRef}>
      {hasStaged && (
        <div className={`git-section git-section--staged${stagedCollapsed ? " git-section--collapsed" : ""}`}>
          <div className="git-section-header">
            <button
              title={stagedCollapsed ? "展开已暂存" : "收起已暂存"}
              type="button"
              className="git-section-header__title"
              onClick={() => setStagedCollapsed((prev) => !prev)}
              aria-expanded={!stagedCollapsed}
              aria-label={stagedCollapsed ? "展开已暂存" : "收起已暂存"}
            >
              <span>已暂存</span>
              <span className="git-section-header__count">{status.staged.length}</span>
              <span className={`git-section-header__chevron${stagedCollapsed ? "" : " git-section-header__chevron--expanded"}`} aria-hidden>
                <span className="codicon codicon-chevron-right" />
              </span>
            </button>
            <Space size={4} className="git-section-header-actions-space">
              {useTreeView && (
                <HoverHint title={stagedExpand.isTreeAllExpanded ? "收起目录树" : "展开目录树"} placement="top">
                  <Button
                    type="text"
                    size="small"
                    className="git-section-action-btn"
                    icon={stagedExpand.isTreeAllExpanded ? <VerticalAlignBottomOutlined /> : <VerticalAlignTopOutlined />}
                    onClick={handleToggleStagedTree}
                  />
                </HoverHint>
              )}
              <HoverHint title="全部取消暂存" placement="topRight">
                <Button
                  type="text"
                  size="small"
                  className="git-section-action-btn"
                  icon={<MinusOutlined />}
                  onClick={onUnstageAll}
                  disabled={loading.unstageAll || loading.stageAll}
                />
              </HoverHint>
            </Space>
          </div>
          {!stagedCollapsed ? (
            useTreeView ? (
              <FileTreeView
                files={status.staged}
                section="staged"
                selectedPath={stagedPath}
                expandedDirs={stagedExpand.expandedDirs}
                onToggleDir={stagedExpand.toggleDir}
                onToggleDirRecursive={stagedExpand.toggleDirRecursive}
                onUnstage={onUnstage}
                onOpenFile={onOpenFile}
              />
            ) : (
              <GitFileListSection files={status.staged} renderRow={renderStagedRow} />
            )
          ) : null}
        </div>
      )}

      {hasUnstaged && (
        <div className="git-section git-section--unstaged">
          <div className="git-section-header">
            <div className="git-section-header__title">
              <span>更改</span>
              <span className="git-section-header__count">{status.unstaged.length}</span>
            </div>
            <Space size={4} className="git-section-header-actions-space">
              {useTreeView && (
                <HoverHint title={unstagedExpand.isTreeAllExpanded ? "收起目录树" : "展开目录树"} placement="top">
                  <Button
                    type="text"
                    size="small"
                    className="git-section-action-btn"
                    icon={unstagedExpand.isTreeAllExpanded ? <VerticalAlignBottomOutlined /> : <VerticalAlignTopOutlined />}
                    onClick={handleToggleUnstagedTree}
                  />
                </HoverHint>
              )}
              <HoverHint title="全部暂存" placement="top">
                <Button
                  type="text"
                  size="small"
                  className="git-section-action-btn"
                  icon={<PlusOutlined />}
                  onClick={onStageAll}
                  disabled={loading.stageAll || loading.unstageAll || loading.discardAll}
                />
              </HoverHint>
              <Popconfirm
                classNames={{ root: "app-git-discard-popconfirm" }}
                title="确认放弃全部更改？"
                description="未暂存修改将永久丢失。"
                okText="全部放弃"
                cancelText="取消"
                okButtonProps={{ danger: true, size: "small" }}
                cancelButtonProps={{ size: "small" }}
                placement="bottomRight"
                getPopupContainer={() => document.body}
                styles={{ container: { width: 228, maxWidth: "min(228px, 78vw)" } }}
                disabled={loading.stageAll || loading.unstageAll || loading.discardAll}
                onConfirm={onDiscardAll}
              >
                <HoverHint title="放弃全部更改" placement="topRight">
                  <Button
                    type="text"
                    size="small"
                    className="git-section-action-btn"
                    icon={<RevertIcon />}
                    disabled={loading.stageAll || loading.unstageAll || loading.discardAll}
                  />
                </HoverHint>
              </Popconfirm>
            </Space>
          </div>
          {useTreeView ? (
            <FileTreeView
              files={status.unstaged}
              section="unstaged"
              selectedPath={unstagedPath}
              expandedDirs={unstagedExpand.expandedDirs}
              onToggleDir={unstagedExpand.toggleDir}
              onToggleDirRecursive={unstagedExpand.toggleDirRecursive}
              onStage={onStage}
              onDiscard={onDiscard}
              onOpenFile={onOpenFile}
            />
          ) : (
            <GitFileListSection files={status.unstaged} renderRow={renderUnstagedRow} />
          )}
        </div>
      )}
        </div>
      ) : null}

    </div>
  );
}

export const DiffMode = memo(DiffModeInner);
