import { ApartmentOutlined, AudioOutlined, PictureOutlined, VideoCameraOutlined } from "@ant-design/icons";
import { Image } from "antd";
import { memo, useContext, useMemo, useState, type MouseEvent } from "react";
import type { ClaudeMessage } from "../../types";
import { userMessagePlainTextForDisplay } from "../../utils/claudeChatMessageDisplay";
import { stripAppliedDefaultInstructionFromDisplayText } from "../../utils/composerDefaultInstruction";
import {
  isAudioFilePath,
  isImageFilePath,
  isMermaidFilePath,
  isVideoFilePath,
} from "../../utils/repositoryFilePreview";
import { extractImportantUserInputForDisplay } from "../../utils/userMessageImportantInput";
import { splitUserMessageAtRefs } from "../../utils/userMessageAtRefs";
import { RepositoryFileEditorOpenFileContext } from "../RepositoryFileEditorOpenFileContext";
import { ChatAudioRepositoryContext, MarkdownAudio } from "./MarkdownAudio";
import { openChatMessagePath, resolveChatMessageFileOpenAction } from "./chatMessageFileOpen";
import { useChatImageUrl } from "./MarkdownImage";
import { MarkdownMermaidFileCard } from "./MarkdownMermaid";
import { MarkdownVideoCard } from "./MarkdownVideo";
import { UserMessageCollapsibleBody } from "./UserMessageCollapsibleBody";

interface Props {
  msg: ClaudeMessage;
  /** 保留与调用方签名一致；用户消息按纯文本展示，不走 Markdown / 流式渲染管线。 */
  streaming?: boolean;
}

function userMessageDisplayKey(msg: ClaudeMessage): string {
  const parts = msg.parts;
  if (parts?.length) {
    return parts
      .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\u0000");
  }
  return msg.content ?? "";
}

/**
 * 用户消息正文：按原文纯文本展示，避免 lint 日志等被 Markdown 误解析。
 * `@文件/目录` 引用与行首斜杠命令按 Composer 语义加高亮，让它们从正文里凸显出来。
 */
function UserMessagePlainText({ text }: { text: string }) {
  const compactText = useMemo(
    () => text.replace(/\r\n?/g, "\n").replace(/\n[\t ]*(?:\n[\t ]*)+/g, "\n"),
    [text],
  );
  const tokens = useMemo(() => splitUserMessageAtRefs(compactText), [compactText]);
  if (!text) return null;
  if (tokens.length === 1 && tokens[0]!.type === "text") {
    return <div className="app-claude-user-message-plain">{compactText}</div>;
  }
  return (
    <div className="app-claude-user-message-plain">
      {tokens.map((token, index) => {
        if (token.type === "at") {
          return (
            <span
              key={index}
              className="app-claude-user-message-at-ref"
              title={token.value}
            >
              {token.value}
            </span>
          );
        }
        if (token.type === "slash") {
          return (
            <span key={index} className="app-claude-user-message-slash-command">
              {token.value}
            </span>
          );
        }
        return <span key={index}>{token.value}</span>;
      })}
    </div>
  );
}

function attachmentFileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/** 用户消息里的图片附件：优先在右侧面板以图片标签页查看（与浏览器一致），无面板上下文时回退灯箱预览。 */
const UserMessageImageAttachment = memo(function UserMessageImageAttachment({ path }: { path: string }) {
  const repositoryPath = useContext(ChatAudioRepositoryContext);
  const openRepositoryFile = useContext(RepositoryFileEditorOpenFileContext);
  const current = useChatImageUrl(path);
  const filename = attachmentFileName(path);

  const handleOpenInRightPanel = (event: MouseEvent<HTMLElement>) => {
    if (!openRepositoryFile) return;
    event.preventDefault();
    event.stopPropagation();
    const action = resolveChatMessageFileOpenAction(repositoryPath, path);
    if (action.kind !== "unresolved") {
      openChatMessagePath(event, repositoryPath, path);
      return;
    }
    if (current.url) {
      openRepositoryFile(path, {
        imagePreview: { src: current.url, title: filename, direct: true },
      });
    }
  };

  if (!current.url) {
    return (
      <div
        className="app-claude-user-message-image-attachment app-claude-user-message-image-attachment--pending"
        title={current.error ? `无法预览 ${filename}` : `正在加载 ${filename}`}
        aria-label={current.error ? `无法预览 ${filename}` : `正在加载 ${filename}`}
      >
        <PictureOutlined aria-hidden />
      </div>
    );
  }
  if (openRepositoryFile) {
    return (
      <div
        className="app-claude-user-message-image-attachment"
        title={`在右侧查看 ${filename}`}
        role="button"
        tabIndex={0}
        aria-label={`在右侧查看图片 ${filename}`}
        onClick={handleOpenInRightPanel}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            handleOpenInRightPanel(event as unknown as MouseEvent<HTMLElement>);
          }
        }}
      >
        <img
          src={current.url}
          alt={filename}
          width={20}
          height={20}
          style={{ objectFit: "cover", display: "block" }}
        />
      </div>
    );
  }
  return (
    <div
      className="app-claude-user-message-image-attachment"
      title={`点击预览 ${filename}`}
      role="button"
      aria-label={`预览图片 ${filename}`}
    >
      <Image
        src={current.url}
        alt={filename}
        width={20}
        height={20}
        style={{ objectFit: "cover", display: "block" }}
        preview={{ mask: <span className="app-claude-user-message-image-attachment__mask">预览</span> }}
      />
    </div>
  );
});

type UserMediaAttachmentItem =
  | { kind: "video"; path: string }
  | { kind: "audio"; path: string }
  | { kind: "mermaid"; path: string };

function UserMessageMediaAttachments({ items }: { items: UserMediaAttachmentItem[] }) {
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const activeItem = items.find((item) => item.path === expandedPath) ?? null;

  return (
    <div className="app-claude-user-message-media-group">
      <div className="app-claude-user-message-media-chips" role="group" aria-label="媒体与流程图附件">
        {items.map((item) => {
          const filename = attachmentFileName(item.path);
          const expanded = expandedPath === item.path;
          const kindLabel = item.kind === "video" ? "视频" : item.kind === "audio" ? "音频" : "流程图";
          const icon =
            item.kind === "video" ? (
              <VideoCameraOutlined aria-hidden />
            ) : item.kind === "audio" ? (
              <AudioOutlined aria-hidden />
            ) : (
              <ApartmentOutlined aria-hidden />
            );
          return (
            <button
              key={item.path}
              type="button"
              className={`app-claude-user-message-media-chip${expanded ? " app-claude-user-message-media-chip--active" : ""}`}
              aria-expanded={expanded}
              aria-label={`${expanded ? "收起" : "预览"}${kindLabel} ${filename}`}
              title={`${expanded ? "收起" : "点击预览"}${kindLabel}：${filename}`}
              onClick={() => setExpandedPath((prev) => (prev === item.path ? null : item.path))}
            >
              {icon}
              <span className="app-claude-user-message-media-chip__name">{filename}</span>
            </button>
          );
        })}
      </div>
      {activeItem ? (
        <div className="app-claude-user-message-media-preview">
          {activeItem.kind === "video" ? (
            <MarkdownVideoCard path={activeItem.path} />
          ) : activeItem.kind === "audio" ? (
            <MarkdownAudio path={activeItem.path} />
          ) : (
            <MarkdownMermaidFileCard path={activeItem.path} />
          )}
        </div>
      ) : null}
    </div>
  );
}

function UserMessageAttachments({ paths }: { paths: string[] }) {
  const imagePaths: string[] = [];
  const mediaItems: UserMediaAttachmentItem[] = [];
  const filePaths: string[] = [];

  for (const path of paths) {
    if (isImageFilePath(path)) {
      imagePaths.push(path);
    } else if (isVideoFilePath(path)) {
      mediaItems.push({ kind: "video", path });
    } else if (isAudioFilePath(path)) {
      mediaItems.push({ kind: "audio", path });
    } else if (isMermaidFilePath(path)) {
      mediaItems.push({ kind: "mermaid", path });
    } else {
      filePaths.push(path);
    }
  }

  return (
    <>
      {imagePaths.length > 0 ? (
        <Image.PreviewGroup>
          <div
            className="app-claude-user-message-image-attachments"
            role="group"
            aria-label={`${imagePaths.length} 张图片附件`}
          >
            {imagePaths.map((path) => (
              <UserMessageImageAttachment key={path} path={path} />
            ))}
          </div>
        </Image.PreviewGroup>
      ) : null}
      {mediaItems.length > 0 ? <UserMessageMediaAttachments items={mediaItems} /> : null}
      {filePaths.length > 0 ? (
        <div className="app-claude-user-message-attachments" title={filePaths.join("\n")}>
          {filePaths.length} 个附件
        </div>
      ) : null}
    </>
  );
}

/** 用户消息列表展示：默认仅重要输入（Cursor 风格），可展开完整原文。 */
export const UserMessageDisplayBody = memo(function UserMessageDisplayBody({ msg }: Props) {
  const sourceKey = useMemo(() => userMessageDisplayKey(msg), [msg]);
  const fullText = useMemo(() => userMessagePlainTextForDisplay(msg), [sourceKey]);
  const display = useMemo(() => extractImportantUserInputForDisplay(fullText), [fullText]);
  const [showFullInput, setShowFullInput] = useState(false);
  const defaultInstructionApplied = msg.defaultInstructionApplied?.trim() || "";
  const visibleText = showFullInput
    ? fullText
    : display.compactText ||
      (!defaultInstructionApplied && display.attachmentPaths.length === 0 ? fullText : "");
  const bodyText =
    defaultInstructionApplied && !showFullInput
      ? stripAppliedDefaultInstructionFromDisplayText(visibleText, defaultInstructionApplied)
      : visibleText;

  return (
    <div className="app-claude-user-message-display">
      <UserMessageCollapsibleBody collapsible={!showFullInput}>
        <div className="app-message-part app-message-part--text">
          {defaultInstructionApplied && !showFullInput ? (
            <div className="app-claude-user-message-inline-row">
              <span
                className="app-claude-user-message-default-instruction"
                title={`已自动前缀：${defaultInstructionApplied}`}
              >
                {defaultInstructionApplied}
              </span>
              <UserMessagePlainText text={bodyText} />
            </div>
          ) : (
            <UserMessagePlainText text={visibleText} />
          )}
        </div>
      </UserMessageCollapsibleBody>
      {display.attachmentPaths.length > 0 || display.hasStrippedContext ? (
        <div className="app-claude-user-message-meta-row">
          {display.attachmentPaths.length > 0 ? (
            <UserMessageAttachments paths={display.attachmentPaths} />
          ) : null}
          {display.hasStrippedContext ? (
            <button
              type="button"
              className="app-claude-user-message-collapsible__toggle"
              onClick={() => setShowFullInput((prev) => !prev)}
              title="包含被精简的规则 / 上下文等原始输入"
            >
              {showFullInput ? "收起原始输入" : "显示原始输入"}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
