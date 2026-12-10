import { DownloadOutlined, ExportOutlined, VideoCameraOutlined } from "@ant-design/icons";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { memo, useContext, useEffect, useState } from "react";
import { openExternalUrl } from "../../services/openExternal";
import { openInFinder } from "../../services/repository";
import { expandHomeRelativePath, isHomeRelativePath } from "../../utils/homeRelativePath";
import { base64ToArrayBuffer } from "../../utils/repositoryPreviewBinary";
import { isInlineVideoFilePath, isVideoFilePath, mediaMimeType } from "../../utils/repositoryFilePreview";
import { VideoPlayer } from "../MediaPlayer";
import { ChatAudioRepositoryContext, localMediaPath, remoteMediaUrl } from "./MarkdownAudio";
import "./MarkdownVideo.css";

export function localVideoPath(src: string | undefined): string | null {
  return localMediaPath(src, isInlineVideoFilePath);
}

export function localNonInlineVideoPath(src: string | undefined): string | null {
  return localMediaPath(src, (p) => isVideoFilePath(p) && !isInlineVideoFilePath(p));
}

export function remoteVideoUrl(src: string | undefined): string | null {
  return remoteMediaUrl(src, isInlineVideoFilePath, "video/");
}

function filenameFromVideoRef(ref: string, fallback: string): string {
  if (/^data:/i.test(ref)) return fallback;
  try {
    if (/^https?:\/\//i.test(ref)) {
      const pathname = decodeURIComponent(new URL(ref).pathname);
      return pathname.split("/").pop() || fallback;
    }
  } catch {
    /* ignore */
  }
  return ref.split(/[\\/]/).pop() || fallback;
}

function resolveLocalVideoSystemPath(repositoryPath: string | null, path: string): string | null {
  const trimmed = path.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) return trimmed;
  if (repositoryPath && !isHomeRelativePath(trimmed)) {
    const base = repositoryPath.replace(/[/\\]+$/, "");
    const rel = trimmed.replace(/^[/\\]+/, "");
    return `${base}/${rel}`;
  }
  return null;
}

/** 会话内生成的视频卡片：支持仓库/Wise 本地视频与远程视频链接，提供内联播放、下载与外部打开。 */
export const MarkdownVideoCard = memo(function MarkdownVideoCard({
  path,
  remoteUrl,
  label,
  nonInline,
}: {
  path?: string;
  remoteUrl?: string;
  label?: string;
  nonInline?: boolean;
}) {
  const repositoryPath = useContext(ChatAudioRepositoryContext);
  const sourceKey = remoteUrl || path || "";
  const isNonInline = Boolean(nonInline || (path && !isInlineVideoFilePath(path) && isVideoFilePath(path)));
  const [state, setState] = useState<{ key: string; url?: string; error?: string }>({
    key: sourceKey,
    url: remoteUrl || undefined,
  });

  useEffect(() => {
    if (isNonInline) {
      setState({ key: sourceKey, error: "当前视频格式暂不支持会话内联播放" });
      return;
    }
    if (remoteUrl) {
      setState({ key: remoteUrl, url: remoteUrl });
      return;
    }
    if (!path) {
      setState({ key: "", error: "视频路径为空" });
      return;
    }
    let active = true;
    let blobUrl: string | undefined;
    setState({ key: path });
    if (!isTauri()) {
      setState({ key: path, error: "当前运行环境不支持读取本地视频" });
      return;
    }
    void invoke<string>("read_chat_video_base64", { projectPath: repositoryPath || null, videoPath: path })
      .then((base64) => {
        if (!active) return;
        blobUrl = URL.createObjectURL(new Blob([base64ToArrayBuffer(base64)], { type: mediaMimeType(path) }));
        setState({ key: path, url: blobUrl });
      })
      .catch((e) => {
        if (active) setState({ key: path, error: e instanceof Error ? e.message : String(e) });
      });
    return () => { active = false; if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [isNonInline, path, remoteUrl, repositoryPath, sourceKey]);

  const filename = filenameFromVideoRef(sourceKey, label || "视频");
  const trimmedLabel = label?.trim();
  const caption = trimmedLabel && trimmedLabel !== sourceKey ? trimmedLabel : filename;
  const current = state.key === sourceKey ? state : { key: sourceKey, url: remoteUrl || undefined };
  const isHttpRemote = Boolean(remoteUrl && /^https?:\/\//i.test(remoteUrl));

  const openLocalInSystemApp = () => {
    if (!path) return;
    if (isHomeRelativePath(path)) {
      void expandHomeRelativePath(path).then((abs) => openInFinder(abs)).catch(() => {});
      return;
    }
    const target = resolveLocalVideoSystemPath(repositoryPath, path);
    if (target) void openInFinder(target).catch(() => {});
  };

  const canOpenLocally = Boolean(
    path && isTauri() && (isHomeRelativePath(path) || resolveLocalVideoSystemPath(repositoryPath, path)),
  );

  return (
    <span className="app-markdown-video" role="figure" aria-label={caption}>
      <span className="app-markdown-video__head">
        <span className="app-markdown-video__title" title={filename}>
          <VideoCameraOutlined aria-hidden />
          <span className="app-markdown-video__name">{caption}</span>
        </span>
        <span className="app-markdown-video__actions">
          {isHttpRemote && remoteUrl ? (
            <a
              className="app-markdown-video__download"
              href={remoteUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="在浏览器中打开视频"
              aria-label={`打开 ${filename}`}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                void openExternalUrl(remoteUrl);
              }}
            >
              <ExportOutlined aria-hidden />
            </a>
          ) : current.url ? (
            <a
              className="app-markdown-video__download"
              href={current.url}
              download={filename}
              title="下载视频"
              aria-label={`下载 ${filename}`}
            >
              <DownloadOutlined aria-hidden />
            </a>
          ) : null}
        </span>
      </span>
      <span className="app-markdown-video__body">
        {current.url && !current.error ? (
          <VideoPlayer
            src={current.url}
            title={caption}
            fileName={filename}
            variant="compact"
            onOpenDefaultApp={canOpenLocally ? openLocalInSystemApp : undefined}
            onError={() =>
              setState({
                key: sourceKey,
                error: isHttpRemote ? "视频无法直接播放，可点击右上角在浏览器中打开" : "视频编码不受当前播放器支持",
              })
            }
          />
        ) : (
          <span className="app-markdown-video__status" role="status">
            <span>{current.error ? `无法加载视频：${current.error}` : "正在加载视频…"}</span>
            {current.error && canOpenLocally ? (
              <button
                type="button"
                className="app-markdown-video__open-btn"
                onClick={openLocalInSystemApp}
              >
                用系统默认应用打开
              </button>
            ) : null}
          </span>
        )}
      </span>
    </span>
  );
});
