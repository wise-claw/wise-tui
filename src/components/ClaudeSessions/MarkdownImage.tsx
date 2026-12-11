import { DownloadOutlined, PictureOutlined } from "@ant-design/icons";
import { Image } from "antd";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { memo, useContext, useEffect, useState, type MouseEvent } from "react";
import { base64ToArrayBuffer } from "../../utils/repositoryPreviewBinary";
import { isImageFilePath, mimeTypeForImagePath } from "../../utils/repositoryFilePreview";
import { RepositoryFileEditorOpenFileContext } from "../RepositoryFileEditorOpenFileContext";
import { ChatAudioRepositoryContext, localMediaPath } from "./MarkdownAudio";
import { openChatMessagePath, resolveChatMessageFileOpenAction } from "./chatMessageFileOpen";
import "./MarkdownImage.css";

export function localImagePath(src: string | undefined): string | null {
  return localMediaPath(src, isImageFilePath);
}

interface ChatImageUrlState {
  path: string;
  url?: string;
  error?: boolean;
}

/** 读取会话图片为可预览的 blob URL；同一条消息内多处展示时复用同一套权限与错误处理。 */
export function useChatImageUrl(path: string): ChatImageUrlState {
  const repositoryPath = useContext(ChatAudioRepositoryContext);
  const [state, setState] = useState<ChatImageUrlState>({ path });
  useEffect(() => {
    let active = true;
    let blobUrl: string | undefined;
    setState({ path });
    if (!isTauri()) {
      setState({ path, error: true });
      return;
    }
    void invoke<string>("read_chat_image_base64", { projectPath: repositoryPath || null, imagePath: path })
      .then((base64) => {
        if (!active) return;
        blobUrl = URL.createObjectURL(new Blob([base64ToArrayBuffer(base64)], { type: mimeTypeForImagePath(path) }));
        setState({ path, url: blobUrl });
      })
      .catch(() => { if (active) setState({ path, error: true }); });
    return () => { active = false; if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [path, repositoryPath]);
  return state.path === path ? state : { path };
}

/** 会话内生成的图片卡片：安全读取仓库/Wise 目录内的图片，点击在右侧面板预览（无面板上下文时回退灯箱）并支持下载。 */
export const MarkdownImageCard = memo(function MarkdownImageCard({ path, label }: { path: string; label?: string }) {
  const repositoryPath = useContext(ChatAudioRepositoryContext);
  const openRepositoryFile = useContext(RepositoryFileEditorOpenFileContext);
  const current = useChatImageUrl(path);
  const filename = path.split(/[\\/]/).pop() || label || "图片";
  const caption = label?.trim() || filename;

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
        imagePreview: { src: current.url, title: caption, direct: true },
      });
    }
  };

  return (
    <figure className="app-markdown-image" aria-label={caption}>
      <div className="app-markdown-image__head">
        <span className="app-markdown-image__title" title={filename}>
          <PictureOutlined aria-hidden />
          <span className="app-markdown-image__name">{caption}</span>
        </span>
        {current.url ? (
          <a className="app-markdown-image__download" href={current.url} download={filename} title="下载图片" aria-label={`下载 ${filename}`}>
            <DownloadOutlined aria-hidden />
          </a>
        ) : null}
      </div>
      <div className="app-markdown-image__body">
        {current.url ? (
          openRepositoryFile ? (
            <button
              type="button"
              className="app-markdown-image__preview app-markdown-image__preview-btn"
              title={`在右侧查看 ${caption}`}
              aria-label={`在右侧查看图片 ${caption}`}
              onClick={handleOpenInRightPanel}
            >
              <img src={current.url} alt={caption} />
            </button>
          ) : (
            <Image
              src={current.url}
              alt={caption}
              rootClassName="app-markdown-image__preview"
              preview={{ mask: <span className="app-markdown-image__mask">点击放大</span> }}
            />
          )
        ) : (
          <span className="app-markdown-image__status" role="status">
            {current.error ? "无法加载图片，请检查文件是否存在及访问范围。" : "正在加载图片…"}
          </span>
        )}
      </div>
    </figure>
  );
});
