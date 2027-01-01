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
import { isRepositoryDocumentPreviewPath } from "../../utils/repositoryDocumentPreview";
import { isRepositoryBinaryPreviewPath } from "../../utils/repositoryFilePreview";
import { relativePathInRepository } from "../../utils/toolFileEditPreview";

const EXTERNAL_IN_APP_TEXT_EXT_RE =
  /\.(?:md|mdx|markdown|txt|log|json|jsonc|jsonl|ya?ml|toml|xml|ini|cfg|conf|env|properties|ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|zsh|bash|fish|sql|css|scss|less|html?|svg|vue|svelte|graphql|proto|diff|patch|csv)$/i;

const EXTERNAL_IN_APP_KNOWN_NAMES = new Set([
  "Dockerfile",
  "Makefile",
  "LICENSE",
  "README",
  "CHANGELOG",
]);

/**
 * 将任意仓库外绝对文件路径拆分为 `{ rootPath: 父目录, relativePath: 文件名 }`，
 * 供会话文件列表在应用内置编辑器/预览面板内直接打开（不再调用系统外部应用）。
 */
export function splitExternalAbsoluteFilePath(
  absolutePath: string,
): { rootPath: string; relativePath: string } | null {
  const trimmed = absolutePath.trim().replace(/[/\\]+$/, "");
  if (!trimmed || trimmed === "/") return null;
  const normalized = trimmed.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash < 0 || lastSlash === normalized.length - 1) return null;
  const fileName = normalized.slice(lastSlash + 1);
  if (!fileName || fileName === "." || fileName === "..") return null;
  const rootPath = lastSlash === 0 ? "/" : trimmed.slice(0, lastSlash);
  return { rootPath, relativePath: fileName };
}

/**
 * 将仓库外绝对路径拆分为 `{ rootPath: 父目录, relativePath: 文件名 }`，
 * 仅对白名单内可安全预览的文本/代码/Markdown/图片/PDF/HTML 文件生效；目录或二进制安装包返回 null。
 */
export function splitExternalPreviewableAbsolutePath(
  absolutePath: string,
): { rootPath: string; relativePath: string } | null {
  const split = splitExternalAbsoluteFilePath(absolutePath);
  if (!split) return null;
  const fileName = split.relativePath;
  if (
    !EXTERNAL_IN_APP_TEXT_EXT_RE.test(fileName) &&
    !EXTERNAL_IN_APP_KNOWN_NAMES.has(fileName) &&
    !isRepositoryDocumentPreviewPath(fileName) &&
    !isRepositoryBinaryPreviewPath(fileName)
  ) {
    return null;
  }
  return split;
}

export type ChatMessageFileOpenAction =
  | { kind: "editor"; repositoryPath: string; relativePath: string }
  | { kind: "external"; absolutePath: string }
  | { kind: "home"; homePath: string }
  | { kind: "unresolved"; filePath: string };

/**
 * 消息文件行点击路由：home 相对路径先展开 → 仓库内 → 编辑器；仓库外绝对路径 → 应用内只读打开；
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

export interface OpenChatMessageFileFromRowOptions {
  /** 可选跳转起始行号（1-based）。 */
  line?: number | null;
  /** 可选跳转结束行号（1-based）。 */
  endLine?: number | null;
  /** 传入时直接以 Diff 视图打开（如 `unstaged`）。 */
  fromGitChanges?: "staged" | "unstaged";
}

function captureChatScrollAnchorForFileOpen(event: MouseEvent<HTMLElement>): void {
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
}

function openContainingDirectoryInFinder(absolutePath: string, messagePrefix: string): void {
  const parentDir = splitExternalAbsoluteFilePath(absolutePath)?.rootPath ?? absolutePath;
  void openInFinder(parentDir).then(
    () => message.info(`${messagePrefix}：${parentDir}`),
    (error) => message.error(`目录打不开：${parentDir}（${toUiErrorMessage(error)}）`),
  );
}

function openExternalFileInAppOrFallback(
  absolutePath: string,
  options?: { line?: number | null; endLine?: number | null },
): void {
  const split = splitExternalPreviewableAbsolutePath(absolutePath);
  if (split) {
    const targetLine = options?.line ?? null;
    const targetEndLine = options?.endLine ?? null;
    dispatchOpenRepositoryFile({
      repositoryPath: split.rootPath,
      relativePath: split.relativePath,
      ...(targetLine != null ? { line: targetLine, focusNonce: Date.now() } : {}),
      ...(targetEndLine != null ? { endLine: targetEndLine } : {}),
      externalReadOnly: true,
      isDirectory: false,
    });
    return;
  }
  openContainingDirectoryInFinder(
    absolutePath,
    `当前格式暂不支持内部预览，已打开所在目录`,
  );
}

/** 会话消息内文件行（编辑卡 / 变更汇总卡）统一打开入口；支持格式在应用内打开，不支持格式打开所在目录。 */
export function openChatMessageFileFromRow(
  event: MouseEvent<HTMLElement>,
  repositoryPath: string | null | undefined,
  filePath: string,
  options?: OpenChatMessageFileFromRowOptions,
): void {
  const action = resolveChatMessageFileOpenAction(repositoryPath, filePath);
  if (action.kind === "editor") {
    captureChatScrollAnchorForFileOpen(event);

    const extraOpenDetail = {
      ...(options?.line != null ? { line: options.line } : {}),
      ...(options?.endLine != null ? { endLine: options.endLine } : {}),
      ...(options?.line != null ? { focusNonce: Date.now() } : {}),
      ...(options?.fromGitChanges ? { fromGitChanges: options.fromGitChanges } : {}),
    };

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
          ...extraOpenDetail,
        });
      },
      () => {
        dispatchOpenRepositoryFile({
          repositoryPath: action.repositoryPath,
          relativePath: action.relativePath,
          ...extraOpenDetail,
        });
      },
    );
    return;
  }
  if (action.kind === "home") {
    captureChatScrollAnchorForFileOpen(event);
    void expandHomeRelativePath(action.homePath).then(
      (absolutePath) => openExternalFileInAppOrFallback(absolutePath, options),
      (error) => message.error(`文件打不开：${action.homePath}（${toUiErrorMessage(error)}）`),
    );
    return;
  }
  if (action.kind === "external") {
    captureChatScrollAnchorForFileOpen(event);
    openExternalFileInAppOrFallback(action.absolutePath, options);
    return;
  }
  message.warning(`文件打不开：${action.filePath}（会话未关联仓库，无法定位相对路径）`);
}

/**
 * 会话消息正文/行内代码/本地链接中已验证存在的路径点击入口：
 * - 仓库内文件：打开编辑器（支持行号跳转）并在文件树定位；
 * - 仓库内目录：打开并定位到文件树目录；
 * - 仓库外 / `~/` 可预览文件：在应用内只读预览；非预览二进制打开所在目录；目录打开自身。
 */
export function openChatMessagePath(
  event: MouseEvent<HTMLElement>,
  repositoryPath: string | null | undefined,
  rawPath: string,
  options?: { isDirectory?: boolean; line?: number | null; endLine?: number | null },
): void {
  const isDirectory = Boolean(options?.isDirectory);
  const cleanedPath =
    rawPath.trim() === "/" ? "/" : rawPath.trim().replace(/[/\\]+$/, "");
  const action = resolveChatMessageFileOpenAction(repositoryPath, cleanedPath);
  const targetLabel = isDirectory ? "目录" : "文件";

  if (action.kind === "editor") {
    captureChatScrollAnchorForFileOpen(event);

    const normalizedRelative = action.relativePath.replace(/[/\\]+$/, "");
    const targetLine = isDirectory ? null : (options?.line ?? null);
    const targetEndLine = isDirectory ? null : (options?.endLine ?? null);
    dispatchOpenRepositoryFile({
      repositoryPath: action.repositoryPath,
      relativePath: normalizedRelative,
      line: targetLine,
      ...(targetEndLine != null ? { endLine: targetEndLine } : {}),
      ...(targetLine != null ? { focusNonce: Date.now() } : {}),
      isDirectory,
    });
    return;
  }

  const openExternalOrFallback = (absolutePath: string) => {
    if (!isDirectory) {
      const split = splitExternalPreviewableAbsolutePath(absolutePath);
      if (split) {
        const targetLine = options?.line ?? null;
        const targetEndLine = options?.endLine ?? null;
        dispatchOpenRepositoryFile({
          repositoryPath: split.rootPath,
          relativePath: split.relativePath,
          line: targetLine,
          ...(targetEndLine != null ? { endLine: targetEndLine } : {}),
          ...(targetLine != null ? { focusNonce: Date.now() } : {}),
          externalReadOnly: true,
          isDirectory: false,
        });
        return;
      }
      openContainingDirectoryInFinder(absolutePath, "当前格式暂不支持内部预览，已打开所在目录");
      return;
    }
    void openInFinder(absolutePath).then(
      () => message.info(`已打开目录：${absolutePath}`),
      (error) => message.error(`目录打不开：${absolutePath}（${toUiErrorMessage(error)}）`),
    );
  };

  if (action.kind === "home") {
    if (!isDirectory) captureChatScrollAnchorForFileOpen(event);
    void expandHomeRelativePath(action.homePath).then(
      (absolutePath) => openExternalOrFallback(absolutePath),
      (error) => message.error(`${targetLabel}打不开：${action.homePath}（${toUiErrorMessage(error)}）`),
    );
    return;
  }

  if (action.kind === "external") {
    if (!isDirectory) captureChatScrollAnchorForFileOpen(event);
    openExternalOrFallback(action.absolutePath);
    return;
  }

  message.warning(`${targetLabel}打不开：${action.filePath}（会话未关联仓库，无法定位相对路径）`);
}
