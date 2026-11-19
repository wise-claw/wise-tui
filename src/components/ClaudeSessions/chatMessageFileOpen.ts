import { message } from "antd";
import type { MouseEvent } from "react";
import { dispatchOpenRepositoryFile } from "../../constants/workflowUiEvents";
import { openInFinder } from "../../services/repository";
import { resolveChatMessageFileForOpen } from "../../services/chatMessageFileResolve";
import {
  getClaudeChatMessageScrollBridge,
  rememberChatScrollBeforeFileOpen,
} from "../../stores/claudeChatMessageScrollBridge";
import { toUiErrorMessage } from "../../utils/appErrorMessage";
import { expandHomeRelativePath, isHomeRelativePath } from "../../utils/homeRelativePath";
import { relativePathInRepository } from "../../utils/toolFileEditPreview";

export type ChatMessageFileOpenAction =
  | { kind: "editor"; repositoryPath: string; relativePath: string }
  | { kind: "external"; absolutePath: string }
  | { kind: "home"; homePath: string }
  | { kind: "unresolved"; filePath: string };

/**
 * 消息文件行点击路由：home 相对路径先展开 → 仓库内 → 编辑器；仓库外绝对路径 → 系统默认应用；
 * 其余 → 提示原因。
 *
 * `~/…` 必须先于仓库相对路径判断：否则会被 `relativePathInRepository` 当成
 * `<repo>/~/…` 这种不存在的仓库内路径，导致「文件打不开」。
 */
export function resolveChatMessageFileOpenAction(
  repositoryPath: string | null | undefined,
  filePath: string,
): ChatMessageFileOpenAction {
  const file = filePath.trim();
  if (isHomeRelativePath(file)) return { kind: "home", homePath: file };

  const repo = (repositoryPath?.trim() ?? "").replace(/[/\\]+$/, "");
  if (repo && file) {
    const relativePath = relativePathInRepository(repo, file);
    if (relativePath) return { kind: "editor", repositoryPath: repo, relativePath };
  }
  if (file.startsWith("/") || /^[A-Za-z]:[/\\]/.test(file)) {
    return { kind: "external", absolutePath: file };
  }
  return { kind: "unresolved", filePath: file };
}

/** 会话消息内文件行（编辑卡 / 变更汇总卡）统一打开入口；打不开时给出可见提示。 */
export function openChatMessageFileFromRow(
  event: MouseEvent<HTMLButtonElement>,
  repositoryPath: string | null | undefined,
  filePath: string,
): void {
  const action = resolveChatMessageFileOpenAction(repositoryPath, filePath);
  if (action.kind === "editor") {
    // 滚动锚点必须在任何异步操作之前同步采集：React 事件在当前 handler 返回后
    // currentTarget 即被置空，等到文件解析完成再读会拿到 null。
    const scrollContainer = event.currentTarget.closest(".app-claude-messages");
    const messageId =
      event.currentTarget.closest("[data-message-id]")?.getAttribute("data-message-id") ?? null;
    if (scrollContainer instanceof HTMLElement) {
      rememberChatScrollBeforeFileOpen({
        scrollTop: scrollContainer.scrollTop,
        messageId,
      });
    }
    getClaudeChatMessageScrollBridge().pauseFollowForMessageNavigation();

    // 记录路径可能已被 AI 在会话里移动（Write → mv）。先探测原路径，
    // 不在了就按文件名找回新位置；解析失败仍按原路径打开，由编辑器给出可见提示。
    void resolveChatMessageFileForOpen(action.repositoryPath, action.relativePath).then(
      (resolved) => {
        if (resolved.moved) {
          message.info(`文件可能已被移动，已打开新位置：${resolved.relativePath}`);
        }
        dispatchOpenRepositoryFile({
          repositoryPath: action.repositoryPath,
          relativePath: resolved.relativePath,
        });
      },
      () => {
        dispatchOpenRepositoryFile({
          repositoryPath: action.repositoryPath,
          relativePath: action.relativePath,
        });
      },
    );
    return;
  }
  if (action.kind === "home") {
    void expandHomeRelativePath(action.homePath).then(
      (absolutePath) => {
        void openInFinder(absolutePath).then(
          () => message.info(`主目录下的文件，已用系统默认应用打开：${absolutePath}`),
          (error) => message.error(`文件打不开：${absolutePath}（${toUiErrorMessage(error)}）`),
        );
      },
      (error) => message.error(`文件打不开：${action.homePath}（${toUiErrorMessage(error)}）`),
    );
    return;
  }
  if (action.kind === "external") {
    void openInFinder(action.absolutePath).then(
      () => message.info(`文件不在当前仓库内，已用系统默认应用打开：${action.absolutePath}`),
      (error) => message.error(`文件打不开：${action.absolutePath}（${toUiErrorMessage(error)}）`),
    );
    return;
  }
  message.warning(`文件打不开：${action.filePath}（会话未关联仓库，无法定位相对路径）`);
}
