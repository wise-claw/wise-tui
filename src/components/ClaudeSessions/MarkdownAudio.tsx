import { AudioOutlined } from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { createContext, memo, useContext, useEffect, useState } from "react";
import { base64ToArrayBuffer } from "../../utils/repositoryPreviewBinary";
import { isAudioFilePath, mediaMimeType } from "../../utils/repositoryFilePreview";
import "./MarkdownAudio.css";

/** A null context means this Markdown is not in a repository-backed chat. */
export const ChatAudioRepositoryContext = createContext<string | null>(null);

export function localMediaPath(src: string | undefined, isMatch: (path: string) => boolean): string | null {
  if (!src) return null;
  let path = src;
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

export function localAudioPath(src: string | undefined): string | null {
  return localMediaPath(src, isAudioFilePath);
}

export const MarkdownAudio = memo(function MarkdownAudio({ path, label }: { path: string; label?: string }) {
  const repositoryPath = useContext(ChatAudioRepositoryContext);
  const [state, setState] = useState<{ path: string; url?: string; error?: boolean }>({ path });
  useEffect(() => {
    let active = true;
    let blobUrl: string | undefined;
    setState({ path });
    void invoke<string>("read_chat_audio_base64", { projectPath: repositoryPath || null, audioPath: path })
      .then((base64) => {
        if (!active) return;
        blobUrl = URL.createObjectURL(new Blob([base64ToArrayBuffer(base64)], { type: mediaMimeType(path) }));
        setState({ path, url: blobUrl });
      })
      .catch(() => { if (active) setState({ path, error: true }); });
    return () => { active = false; if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [path, repositoryPath]);
  const filename = path.split(/[\\/]/).pop() || label || "音频";
  const current = state.path === path ? state : { path };
  return (
    <span className="app-markdown-audio" aria-label={label || filename}>
      <span className="app-markdown-audio__heading"><AudioOutlined aria-hidden /><span className="app-markdown-audio__name" title={filename}>{filename}</span></span>
      {current.url ? <audio controls preload="metadata" src={current.url} aria-label={`播放 ${filename}`} /> : (
        <span className="app-markdown-audio__status">{current.error ? "无法加载音频，请检查文件是否存在及访问范围。" : "正在加载音频…"}</span>
      )}
    </span>
  );
});
