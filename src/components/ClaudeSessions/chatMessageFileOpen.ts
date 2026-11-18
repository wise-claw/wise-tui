import { message } from "antd";
import type { MouseEvent } from "react";
import { dispatchOpenRepositoryFile } from "../../constants/workflowUiEvents";
import { openInFinder } from "../../services/repository";
import {
  getClaudeChatMessageScrollBridge,
  rememberChatScrollBeforeFileOpen,
} from "../../stores/claudeChatMessageScrollBridge";
import { toUiErrorMessage } from "../../utils/appErrorMessage";
import { relativePathInRepository } from "../../utils/toolFileEditPreview";

export type ChatMessageFileOpenAction =
  | { kind: "editor"; repositoryPath: string; relativePath: string }
  | { kind: "external"; absolutePath: string }
  | { kind: "unresolved"; filePath: string };

/** 消息文件行点击路由：仓库内 → 编辑器；仓库外绝对路径 → 系统默认应用；其余 → 提示原因。 */
export function resolveChatMessageFileOpenAction(
  repositoryPath: string | null | undefined,
  filePath: string,
): ChatMessageFileOpenAction {
  const file = filePath.trim();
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
    dispatchOpenRepositoryFile({
      repositoryPath: action.repositoryPath,
      relativePath: action.relativePath,
    });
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