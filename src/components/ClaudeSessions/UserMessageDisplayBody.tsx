import { PictureOutlined } from "@ant-design/icons";
import { Image } from "antd";
import { memo, useMemo, useState } from "react";
import type { ClaudeMessage } from "../../types";
import { userMessagePlainTextForDisplay } from "../../utils/claudeChatMessageDisplay";
import { stripAppliedDefaultInstructionFromDisplayText } from "../../utils/composerDefaultInstruction";
import { isImageFilePath } from "../../utils/repositoryFilePreview";
import { extractImportantUserInputForDisplay } from "../../utils/userMessageImportantInput";
import { splitUserMessageAtRefs } from "../../utils/userMessageAtRefs";
import { useChatImageUrl } from "./MarkdownImage";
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

/** 用户消息里的图片附件：缩略图直接点开灯箱预览，避免只显示「N 个附件」而无法查看图片。 */
const UserMessageImageAttachment = memo(function UserMessageImageAttachment({ path }: { path: string }) {
  const current = useChatImageUrl(path);
  const filename = attachmentFileName(path);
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

function UserMessageAttachments({ paths }: { paths: string[] }) {
  const imagePaths = paths.filter(isImageFilePath);
  const filePaths = paths.filter((path) => !isImageFilePath(path));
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
  const visibleText = showFullInput ? fullText : display.compactText;
  const defaultInstructionApplied = msg.defaultInstructionApplied?.trim() || "";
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
