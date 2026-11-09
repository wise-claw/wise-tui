import { DownloadOutlined, VideoCameraOutlined } from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { memo, useContext, useEffect, useState } from "react";
import { base64ToArrayBuffer } from "../../utils/repositoryPreviewBinary";
import { isInlineVideoFilePath, mediaMimeType } from "../../utils/repositoryFilePreview";
import { ChatAudioRepositoryContext, localMediaPath } from "./MarkdownAudio";
import "./MarkdownVideo.css";

export function localVideoPath(src: string | undefined): string | null {
  return localMediaPath(src, isInlineVideoFilePath);
}

/** 会话内生成的视频卡片：安全读取仓库/Wise 目录内的视频，支持内联播放与下载。 */
export const MarkdownVideoCard = memo(function MarkdownVideoCard({ path, label }: { path: string; label?: string }) {
  const repositoryPath = useContext(ChatAudioRepositoryContext);
  const [state, setState] = useState<{ path: string; url?: string; error?: string }>({ path });
  useEffect(() => {
    let active = true;
    let blobUrl: string | undefined;
    setState({ path });
    void invoke<string>("read_chat_video_base64", { projectPath: repositoryPath || null, videoPath: path })
      .then((base64) => {
        if (!active) return;
        blobUrl = URL.createObjectURL(new Blob([base64ToArrayBuffer(base64)], { type: mediaMimeType(path) }));
        setState({ path, url: blobUrl });
      })
      .catch((e) => { if (active) setState({ path, error: e instanceof Error ? e.message : String(e) }); });
    return () => { active = false; if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [path, repositoryPath]);
  const filename = path.split(/[\\/]/).pop() || label || "视频";
  const caption = label?.trim() || filename;
  const current = state.path === path ? state : { path };
  return (
    <figure className="app-markdown-video" aria-label={caption}>
      <div className="app-markdown-video__head">
        <span className="app-markdown-video__title" title={filename}>
          <VideoCameraOutlined aria-hidden />
          <span className="app-markdown-video__name">{caption}</span>
        </span>
        {current.url ? (
          <a className="app-markdown-video__download" href={current.url} download={filename} title="下载视频" aria-label={`下载 ${filename}`}>
            <DownloadOutlined aria-hidden />
          </a>
        ) : null}
      </div>
      <div className="app-markdown-video__body">
        {current.url ? (
          <video controls preload="metadata" src={current.url} aria-label={`播放 ${filename}`} />
        ) : (
          <span className="app-markdown-video__status" role="status">
            {current.error ? `无法加载视频：${current.error}` : "正在加载视频…"}
          </span>
        )}
      </div>
    </figure>
  );
});