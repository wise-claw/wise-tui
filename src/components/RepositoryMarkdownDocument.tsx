import { memo, useMemo } from "react";
import type { Components, UrlTransform } from "react-markdown";
import { MarkdownBody, defaultMarkdownUrlTransform } from "./ClaudeSessions/MarkdownElements";
import { createRepositoryMarkdownLinkComponent } from "./RepositoryMarkdownLink";
import { createRepositoryMarkdownImageComponent } from "./RepositoryMarkdownImage";
import { MARKDOWN_HTML_REHYPE_PLUGINS } from "../utils/rehypeMarkdownHtml";
import { isInlineImageDataUrl } from "../utils/repositoryMarkdownImages";
import {
  adaptRepositoryMarkdownSource,
  type AdaptedMarkdownNode,
} from "../utils/repositoryMarkdownAdapt";
import "./RepositoryMarkdownDocument.css";

/** hast 里一行最多几格；宽表（≥8 列）交给 CSS 做不折行的横向滚动。 */
interface HastLike {
  tagName?: string;
  children?: HastLike[];
}

function maxTableRowCells(node: HastLike | undefined): number {
  if (!node) return 0;
  if (node.tagName === "tr") {
    return (node.children ?? []).filter((cell) => cell.tagName === "th" || cell.tagName === "td").length;
  }
  let max = 0;
  for (const child of node.children ?? []) max = Math.max(max, maxTableRowCells(child));
  return max;
}

const MarkdownTable: NonNullable<Components["table"]> = ({ children, node, ...props }) => {
  const wide = maxTableRowCells(node as unknown as HastLike) >= 8;
  return (
    <div className={`app-markdown-table-wrap${wide ? " app-markdown-table-wrap--wide" : ""}`}>
      <table {...props}>{children}</table>
    </div>
  );
};

/** 放行文档里内联的位图 data URL（严格限定 image/* + base64），其余沿用默认协议过滤。 */
const repositoryMarkdownUrlTransform: UrlTransform = (url, key, node) =>
  isInlineImageDataUrl(url) ? url : defaultMarkdownUrlTransform(url, key, node);

function AdaptedNodes({
  nodes,
  components,
}: {
  nodes: AdaptedMarkdownNode[];
  components: Components;
}) {
  return (
    <>
      {nodes.map((node, index) =>
        node.kind === "markdown" ? (
          <MarkdownBody
            key={index}
            source={node.source}
            rehypePlugins={MARKDOWN_HTML_REHYPE_PLUGINS}
            components={components}
            urlTransform={repositoryMarkdownUrlTransform}
          />
        ) : (
          <section key={index} className={node.className}>
            <AdaptedNodes nodes={node.children} components={components} />
          </section>
        ),
      )}
    </>
  );
}

/**
 * 仓库 Markdown 的统一文档体：画布预览与文件面板 md 预览共用，
 * 保证 frontmatter / attr_list / md_in_html / 宽表格的适配在两条路径一致。
 */
export const RepositoryMarkdownDocument = memo(function RepositoryMarkdownDocument({
  source,
  path,
  rootPath,
  onNavigateToFile,
  className = "app-markdown app-markdown--file-doc",
}: {
  source: string;
  /** 当前 md 的仓库相对路径，用于解析文档里的相对图片与链接。 */
  path: string;
  /** 仓库绝对路径；提供后才启用本地图片读取（会话画布的虚拟文档没有磁盘对应物）。 */
  rootPath?: string;
  onNavigateToFile?: (relativePath: string) => void;
  className?: string;
}) {
  const adapted = useMemo(() => adaptRepositoryMarkdownSource(source), [source]);
  // 独立的 img 组件引用不随 onNavigateToFile 变化，避免图片被反复卸载重读。
  const imageComponent = useMemo(
    () => (rootPath ? createRepositoryMarkdownImageComponent(rootPath, path) : undefined),
    [rootPath, path],
  );
  const components = useMemo<Components>(
    () => ({
      table: MarkdownTable,
      ...(imageComponent ? { img: imageComponent } : {}),
      ...(onNavigateToFile
        ? { a: createRepositoryMarkdownLinkComponent(path, onNavigateToFile) }
        : {}),
    }),
    [imageComponent, path, onNavigateToFile],
  );

  return (
    <article className={className} aria-label={adapted.frontMatter.title ?? `${path} 预览`}>
      <AdaptedNodes nodes={adapted.nodes} components={components} />
    </article>
  );
});
