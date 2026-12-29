import { useEffect, useRef } from "react";
import { message } from "antd";
import { requestGitShortcutAction, type GitShortcutAction } from "../constants/gitUiEvents";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { runGitShortcutAction } from "../services/gitShortcutAction";
import { beginGitOperationActivity, endGitOperationActivity } from "../stores/gitOperationActivityStore";
import { isKeyShortcutCaptureListening } from "../utils/keyShortcutCaptureLock";

export interface GitShortcutTarget {
  repositoryPath: string;
  repositoryName?: string;
  executionEngine?: SessionExecutionEngine;
  model?: string;
}

export type GitShortcutActionRunner = (
  action: GitShortcutAction,
  target: GitShortcutTarget,
) => void | Promise<void>;

export function matchGitActionShortcut(event: KeyboardEvent): GitShortcutAction | null {
  if (event.isComposing || event.repeat || event.altKey || !event.shiftKey || event.metaKey === event.ctrlKey) return null;
  if (event.code === "KeyC" || event.key.toLowerCase() === "c") return "commit";
  if (event.code === "KeyP" || event.key.toLowerCase() === "p") return "push";
  if (event.code === "KeyU" || event.key.toLowerCase() === "u") return "pull";
  if (event.code === "KeyR" || event.key.toLowerCase() === "r") return "review";
  return null;
}

/** 捕获阶段处理，输入框、富文本编辑器的 stopPropagation 不会吞掉 Git 命令。 */
export function bindGitActionShortcuts(
  resolveTarget: (event: KeyboardEvent) => GitShortcutTarget | null,
  run: (action: GitShortcutAction, target: GitShortcutTarget) => void,
): () => void {
  const handle = (event: KeyboardEvent) => {
    const action = matchGitActionShortcut(event);
    if (!action || isKeyShortcutCaptureListening()) return;
    const element = event.target instanceof Element ? event.target : null;
    if (
      element?.closest(".ant-modal, .ant-modal-root, .ant-popconfirm") ||
      (element?.closest('[role="dialog"], .ant-popover') && !element.closest(".app-topbar-git-popover"))
    ) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    const target = resolveTarget(event);
    if (!target?.repositoryPath.trim()) {
      message.warning("请先选择要操作的 Git 仓库");
      return;
    }
    run(action, target);
  };
  window.addEventListener("keydown", handle, true);
  return () => window.removeEventListener("keydown", handle, true);
}

export function useGitActionShortcuts(
  resolveTarget: (event: KeyboardEvent) => GitShortcutTarget | null,
  runAction?: GitShortcutActionRunner,
): void {
  const resolveRef = useRef(resolveTarget);
  resolveRef.current = resolveTarget;
  // 始终通过 ref 持有最新执行器（含默认 runGitShortcutAction），避免 HMR 保留 useEffect([]) 旧闭包。
  const runActionRef = useRef<GitShortcutActionRunner>(runAction ?? runGitShortcutAction);
  runActionRef.current = runAction ?? runGitShortcutAction;
  const runningPaths = useRef(new Set<string>());
  useEffect(() => bindGitActionShortcuts(event => resolveRef.current(event), (action, target) => {
    const path = target.repositoryPath.trim();
    if (runningPaths.current.has(path)) return;
    if (action !== "review" && requestGitShortcutAction({ path, action })) return;
    runningPaths.current.add(path);
    // 快捷键触发即同步上报活动态，确保顶栏 Git 徽标即时展示处理态。
    const trackActivity = action !== "review";
    if (trackActivity) beginGitOperationActivity(path);
    const nextTarget = { ...target, repositoryPath: path };
    const task = Promise.resolve().then(() => runActionRef.current(action, nextTarget));
    void task.catch(error => message.error(`Git 操作失败：${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        if (trackActivity) endGitOperationActivity(path);
        runningPaths.current.delete(path);
      });
  }), []);
}
