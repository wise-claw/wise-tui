import { ApartmentOutlined } from "@ant-design/icons";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { memo, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cleanupMermaidBlock, renderMermaidInContainer } from "../../utils/mermaidRender";
import { isMermaidFilePath } from "../../utils/repositoryFilePreview";
import { ChatAudioRepositoryContext, localMediaPath } from "./MarkdownAudio";
import "./MarkdownMermaid.css";

function readDocumentMermaidTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "light";
  if (document.documentElement.getAttribute("data-theme") === "dark") return "dark";
  if (document.documentElement.classList.contains("dark")) return "dark";
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function useMermaidThemeKey(): "dark" | "light" {
  const [theme, setTheme] = useState<"dark" | "light">(() => readDocumentMermaidTheme());

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => {
      const next = readDocumentMermaidTheme();
      setTheme((prev) => (prev === next ? prev : next));
    };
    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(sync)
        : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });
    const mql = typeof window !== "undefined" ? window.matchMedia?.("(prefers-color-scheme: dark)") : null;
    mql?.addEventListener?.("change", sync);
    return () => {
      observer?.disconnect();
      mql?.removeEventListener?.("change", sync);
    };
  }, []);

  return theme;
}

export function localMermaidPath(src: string | undefined): string | null {
  return localMediaPath(src, isMermaidFilePath);
}

/** Mermaid 流程图渲染块：托管独立 DOM 节点避免 React 协调冲突，支持主题切换与源码变更重渲。 */
export const MarkdownMermaidBlock = memo(function MarkdownMermaidBlock({
  source,
  streaming = false,
  inline = false,
  copyButton,
}: {
  source: string;
  streaming?: boolean;
  inline?: boolean;
  copyButton?: React.ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const themeKey = useMermaidThemeKey();

  useLayoutEffect(() => {
    const block = ref.current;
    if (!block || streaming) return;

    cleanupMermaidBlock(block);
    block.removeAttribute("data-mermaid-rendered");
    block.removeAttribute("data-mermaid-zoom");
    block.classList.remove(
      "app-markdown-mermaid--rendered",
      "app-markdown-mermaid--error",
      "app-markdown-mermaid--source-view",
    );
    block.setAttribute("aria-label", "流程图");

    const doc = block.ownerDocument;
    const status = doc.createElement("div");
    status.className = "app-markdown-mermaid__status";
    status.setAttribute("role", "status");
    status.textContent = "流程图将在可见时渲染…";

    const sourceEl = doc.createElement("pre");
    sourceEl.className = "app-markdown-mermaid__source";
    sourceEl.hidden = true;
    sourceEl.textContent = source;

    block.replaceChildren(status, sourceEl);
    void renderMermaidInContainer(block);

    return () => {
      cleanupMermaidBlock(block);
    };
  }, [source, streaming, themeKey]);

  if (streaming) {
    return (
      <div className="app-markdown-code app-markdown-code--mermaid-pending">
        <pre>
          <code className="language-mermaid">{source}</code>
        </pre>
        {copyButton ?? null}
      </div>
    );
  }

  if (inline) {
    return (
      <span
        ref={ref as React.RefObject<HTMLSpanElement>}
        className="app-markdown-mermaid app-markdown-mermaid--inline-host"
        role="figure"
        aria-label="流程图"
      />
    );
  }

  return (
    <div
      ref={ref as React.RefObject<HTMLDivElement>}
      className="app-markdown-mermaid"
      role="figure"
      aria-label="流程图"
    />
  );
});

/** 会话内 `.mmd` / `.mermaid` 文件卡片：读取仓库或 Wise 目录下的流程图源码并直接渲染。 */
export const MarkdownMermaidFileCard = memo(function MarkdownMermaidFileCard({
  path,
  label,
}: {
  path: string;
  label?: string;
}) {
  const repositoryPath = useContext(ChatAudioRepositoryContext);
  const [state, setState] = useState<{ path: string; source?: string; error?: string }>({ path });

  useEffect(() => {
    let active = true;
    setState({ path });
    if (!isTauri()) {
      setState({ path, error: "当前运行环境不支持读取本地流程图文件" });
      return;
    }
    void invoke<string>("read_chat_mermaid_text", { projectPath: repositoryPath || null, mermaidPath: path })
      .then((text) => {
        if (!active) return;
        const trimmed = text.trim();
        if (!trimmed) {
          setState({ path, error: "流程图文件为空" });
          return;
        }
        setState({ path, source: trimmed });
      })
      .catch((error) => {
        if (active) {
          setState({ path, error: error instanceof Error ? error.message : String(error) });
        }
      });
    return () => {
      active = false;
    };
  }, [path, repositoryPath]);

  const filename = path.split(/[\\/]/).pop() || label || "流程图";
  const trimmedLabel = label?.trim();
  const caption = trimmedLabel && trimmedLabel !== path ? trimmedLabel : filename;
  const current = state.path === path ? state : { path };

  return (
    <span className="app-markdown-mermaid-file" role="figure" aria-label={caption}>
      <span className="app-markdown-mermaid-file__head">
        <span className="app-markdown-mermaid-file__title" title={filename}>
          <ApartmentOutlined aria-hidden />
          <span className="app-markdown-mermaid-file__name">{caption}</span>
        </span>
      </span>
      {current.source ? (
        <MarkdownMermaidBlock source={current.source} inline />
      ) : (
        <span className="app-markdown-mermaid-file__status" role="status">
          {current.error ? `无法加载流程图：${current.error}` : "正在加载流程图…"}
        </span>
      )}
    </span>
  );
});
