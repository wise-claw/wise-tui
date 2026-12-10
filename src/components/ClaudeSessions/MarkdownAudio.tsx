import { AudioOutlined, DownloadOutlined, ExportOutlined } from "@ant-design/icons";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { createContext, memo, useContext, useEffect, useState } from "react";
import { openExternalUrl } from "../../services/openExternal";
import { base64ToArrayBuffer } from "../../utils/repositoryPreviewBinary";
import { isAudioFilePath, mediaMimeType } from "../../utils/repositoryFilePreview";
import { AudioPlayer } from "../MediaPlayer";
import "./MarkdownAudio.css";

/** A null context means this Markdown is not in a repository-backed chat. */
export const ChatAudioRepositoryContext = createContext<string | null>(null);

export function localMediaPath(src: string | undefined, isMatch: (path: string) => boolean): string | null {
  if (!src) return null;
  let path = src.trim();
  if (!path) return null;
  if (/^file:/i.test(path)) {
    try {
      const url = new URL(path);
      if (url.hostname && url.hostname !== "localhost") return null;
      path = decodeURIComponent(url.pathname);
      if (/^\/[a-z]:\//i.test(path)) path = path.slice(1);
    } catch { return null; }
  } else {
    if (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return null;
    if (path.startsWith("//") || /[?#]/.test(path)) return null;
    try { path = decodeURIComponent(path); } catch { return null; }
  }
  return isMatch(path) ? path : null;
}

export function remoteMediaUrl(
  src: string | undefined,
  isMatch: (path: string) => boolean,
  dataMimePrefix?: string,
): string | null {
  if (!src) return null;
  const trimmed = src.trim();
  if (!trimmed) return null;
  if (dataMimePrefix && trimmed.toLowerCase().startsWith(`data:${dataMimePrefix}`)) {
    return trimmed;
  }
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    const decodedPath = decodeURIComponent(url.pathname);
    return isMatch(decodedPath) ? url.toString() : null;
  } catch {
    return null;
  }
}

export function localAudioPath(src: string | undefined): string | null {
  return localMediaPath(src, isAudioFilePath);
}

export function remoteAudioUrl(src: string | undefined): string | null {
  return remoteMediaUrl(src, isAudioFilePath, "audio/");
}

function filenameFromMediaRef(ref: string, fallback: string): string {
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

export const MarkdownAudio = memo(function MarkdownAudio({
  path,
  remoteUrl,
  label,
}: {
  path?: string;
  remoteUrl?: string;
  label?: string;
}) {
  const repositoryPath = useContext(ChatAudioRepositoryContext);
  const sourceKey = remoteUrl || path || "";
  const [state, setState] = useState<{ key: string; url?: string; error?: string }>({
    key: sourceKey,
    url: remoteUrl || undefined,
  });

  useEffect(() => {
    if (remoteUrl) {
      setState({ key: remoteUrl, url: remoteUrl });
      return;
    }
    if (!path) {
      setState({ key: "", error: "音频路径为空" });
      return;
    }
    let active = true;
    let blobUrl: string | undefined;
    setState({ key: path });
    if (!isTauri()) {
      setState({ key: path, error: "当前运行环境不支持读取本地音频" });
      return;
    }
    void invoke<string>("read_chat_audio_base64", { projectPath: repositoryPath || null, audioPath: path })
      .then((base64) => {
        if (!active) return;
        blobUrl = URL.createObjectURL(new Blob([base64ToArrayBuffer(base64)], { type: mediaMimeType(path) }));
        setState({ key: path, url: blobUrl });
      })
      .catch((error) => {
        if (active) {
          setState({ key: path, error: error instanceof Error ? error.message : String(error) });
        }
      });
    return () => { active = false; if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [path, remoteUrl, repositoryPath]);

  const filename = filenameFromMediaRef(sourceKey, label || "音频");
  const trimmedLabel = label?.trim();
  const caption = trimmedLabel && trimmedLabel !== sourceKey ? trimmedLabel : filename;
  const current = state.key === sourceKey ? state : { key: sourceKey, url: remoteUrl || undefined };
  const isHttpRemote = Boolean(remoteUrl && /^https?:\/\//i.test(remoteUrl));

  return (
    <span className="app-markdown-audio" role="figure" aria-label={caption}>
      <span className="app-markdown-audio__head">
        <span className="app-markdown-audio__heading" title={filename}>
          <AudioOutlined aria-hidden />
          <span className="app-markdown-audio__name">{caption}</span>
        </span>
        {isHttpRemote && remoteUrl ? (
          <a
            className="app-markdown-audio__action"
            href={remoteUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="在浏览器中打开音频"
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
            className="app-markdown-audio__action"
            href={current.url}
            download={filename}
            title="下载音频"
            aria-label={`下载 ${filename}`}
          >
            <DownloadOutlined aria-hidden />
          </a>
        ) : null}
      </span>
      {current.url && !current.error ? (
        <AudioPlayer
          src={current.url}
          title={caption}
          fileName={filename}
          variant="compact"
          onError={() =>
            setState({
              key: sourceKey,
              error: isHttpRemote ? "音频加载失败，可点击右上角在浏览器中打开" : "音频格式不受支持或文件损坏",
            })
          }
        />
      ) : (
        <span className="app-markdown-audio__status" role="status">
          {current.error ? `无法加载音频：${current.error}` : "正在加载音频…"}
        </span>
      )}
    </span>
  );
});
