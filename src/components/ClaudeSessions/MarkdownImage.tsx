import { DownloadOutlined, PictureOutlined } from "@ant-design/icons";
import { Image } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { memo, useContext, useEffect, useState } from "react";
import { base64ToArrayBuffer } from "../../utils/repositoryPreviewBinary";
import { isImageFilePath, mimeTypeForImagePath } from "../../utils/repositoryFilePreview";
import { ChatAudioRepositoryContext, localMediaPath } from "./MarkdownAudio";
import "./MarkdownImage.css";

export function localImagePath(src: string | undefined): string | null {
  return localMediaPath(src, isImageFilePath);
}

/** 会话内生成的图片卡片：安全读取仓库/Wise 目录内的图片，支持放大预览与下载。 */
export const MarkdownImageCard = memo(function MarkdownImageCard({ path, label }: { path: string; label?: string }) {
  const repositoryPath = useContext(ChatAudioRepositoryContext);
  const [state, setState] = useState<{ path: string; url?: string; error?: boolean }>({ path });
  useEffect(() => {
    let active = true;
    let blobUrl: string | undefined;
    setState({ path });
    void invoke<string>("read_chat_image_base64", { projectPath: repositoryPath || null, imagePath: path })
      .then((base64) => {
        if (!active) return;
        blobUrl = URL.createObjectURL(new Blob([base64ToArrayBuffer(base64)], { type: mimeTypeForImagePath(path) }));
        setState({ path, url: blobUrl });
      })
      .catch(() => { if (active) setState({ path, error: true }); });
    return () => { active = false; if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [path, repositoryPath]);
  const filename = path.split(/[\\/]/).pop() || label || "图片";
  const caption = label?.trim() || filename;
  const current = state.path === path ? state : { path };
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
          <Image
            src={current.url}
            alt={caption}
            rootClassName="app-markdown-image__preview"
            preview={{ mask: <span className="app-markdown-image__mask">点击放大</span> }}
          />
        ) : (
          <span className="app-markdown-image__status" role="status">
            {current.error ? "无法加载图片，请检查文件是否存在及访问范围。" : "正在加载图片…"}
          </span>
        )}
      </div>
    </figure>
  );
});