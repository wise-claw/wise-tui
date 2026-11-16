import { useEffect, useMemo, useState, type ComponentPropsWithoutRef } from "react";
import type { Components } from "react-markdown";
import { MarkdownImage } from "./ClaudeSessions/MarkdownElements";
import {
  loadRepositoryMarkdownImage,
  resolveRepositoryMarkdownImage,
} from "../utils/repositoryMarkdownImages";

type MarkdownImageProps = ComponentPropsWithoutRef<"img"> & {
  /** react-markdown 注入的 hast 节点，不能落到 DOM 上。 */
  node?: unknown;
};

interface ImageLoadState {
  key: string | null;
  url?: string;
  error?: boolean;
}

/**
 * 仓库 .md 预览专用 img 组件。
 *
 * 相对路径图片（含 SVG）经后端读取后内联成 data: URL；外链、内联 data:、
 * 锚点与非图片引用沿用会话 Markdown 的普通 img 行为。只有拿到仓库根路径时
 * 才启用，会话画布里的「虚拟文档」没有磁盘对应物，保持原样。
 */
export function createRepositoryMarkdownImageComponent(
  rootPath: string,
  fromRelativePath: string,
): NonNullable<Components["img"]> {
  return function RepositoryMarkdownImage({ src, alt = "", node: _node, ...props }: MarkdownImageProps) {
    const resolved = useMemo(() => {
      const hit = resolveRepositoryMarkdownImage(fromRelativePath, src);
      return hit
        ? { ...hit, key: `${rootPath}\0${hit.relativePath}\0${hit.mime}` }
        : null;
    }, [src]);

    const [state, setState] = useState<ImageLoadState>({ key: resolved?.key ?? null });

    useEffect(() => {
      if (!resolved) {
        setState({ key: null });
        return;
      }
      const { key, relativePath, mime } = resolved;
      let active = true;
      // 首次渲染的初始 state 已带同 key，复用同一对象可跳过一次无意义重渲染。
      setState((prev) => (prev.key === key && !prev.error ? prev : { key }));
      void loadRepositoryMarkdownImage(rootPath, relativePath, mime)
        .then((url) => {
          if (active) setState({ key, url });
        })
        .catch(() => {
          if (active) setState({ key, error: true });
        });
      return () => {
        active = false;
      };
    }, [resolved, rootPath]);

    if (!resolved) return <MarkdownImage src={src} alt={alt} {...props} />;

    if (state.key === resolved.key && state.error) {
      return (
        <span
          className="app-markdown-image-unavailable app-markdown-image-unavailable--path"
          role="img"
          aria-label={`图片无法显示：${resolved.relativePath}`}
          title={`在仓库 ${rootPath} 中未找到或无法读取 ${resolved.relativePath}`}
        >
          图片无法显示：{resolved.relativePath}
        </span>
      );
    }
    if (state.key === resolved.key && state.url) {
      return <MarkdownImage src={state.url} alt={alt} {...props} />;
    }
    return (
      <span className="app-markdown-image-loading" role="status" aria-label={`正在加载图片 ${resolved.relativePath}`}>
        正在加载图片…
      </span>
    );
  };
}
