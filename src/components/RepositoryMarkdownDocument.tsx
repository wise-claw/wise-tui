import { memo, useMemo } from "react";
import type { Components } from "react-markdown";
import { MarkdownBody } from "./ClaudeSessions/MarkdownElements";
import { createRepositoryMarkdownLinkComponent } from "./RepositoryMarkdownLink";
import { MARKDOWN_HTML_REHYPE_PLUGINS } from "../utils/rehypeMarkdownHtml";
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
  onNavigateToFile,
  className = "app-markdown app-markdown--file-doc",
}: {
  source: string;
  path: string;
  onNavigateToFile?: (relativePath: string) => void;
  className?: string;
}) {
  const adapted = useMemo(() => adaptRepositoryMarkdownSource(source), [source]);
  const components = useMemo<Components>(
    () => ({
      table: MarkdownTable,
      ...(onNavigateToFile
        ? { a: createRepositoryMarkdownLinkComponent(path, onNavigateToFile) }
        : {}),
    }),
    [path, onNavigateToFile],
  );

  return (
    <article className={className} aria-label={adapted.frontMatter.title ?? `${path} 预览`}>
      <AdaptedNodes nodes={adapted.nodes} components={components} />
    </article>
  );
});
