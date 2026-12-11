import { Fragment, createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type MouseEvent, type ReactNode } from "react";
import { message } from "antd";
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";
import { ChatAudioRepositoryContext, MarkdownAudio, localAudioPath, remoteAudioUrl } from "./MarkdownAudio";
import { RepositoryFileEditorOpenFileContext } from "../RepositoryFileEditorOpenFileContext";
import { MarkdownImageCard, localImagePath } from "./MarkdownImage";
import { MarkdownMermaidBlock, MarkdownMermaidFileCard, localMermaidPath } from "./MarkdownMermaid";
import { MarkdownVideoCard, localNonInlineVideoPath, localVideoPath, remoteVideoUrl } from "./MarkdownVideo";
import { openChatMessagePath } from "./chatMessageFileOpen";
import { useChatRepositoryPath } from "./chatRepositoryContext";
import { ExplorerTreeFileIcon } from "../GitPanel/explorerTreeChrome";
import remarkGfm from "remark-gfm";
import { attachExternalLinkDelegation, isSafeExternalHref, openExternalUrl } from "../../services/openExternal";
import type { ProbedProjectPathKind } from "../../services/projectRelativeFiles";
import { plainTextToLinkedHtml } from "../../utils/autolinkUrl";
import {
  extractChatPathTokens,
  extractUniqueProbePathsFromMarkdown,
  parseFileHrefPathToken,
  parseInlineCodePathToken,
  readCachedResolvedChatPaths,
  resolveExistingChatPaths,
  type ChatPathToken,
} from "../../utils/chatMessagePathCandidates";
import { highlightMarkdownCode, formatMarkdownCodeLanguageLabel } from "../../utils/markdownCodeHighlight";
import { isProseFenceLanguage, planFencedBlockDisplay, prepareMarkdownForDisplay } from "../../utils/markdownRenderPipeline";
import { splitMarkdownIntoStableBlocks } from "../../utils/markdownStableBlocks";
import "./markdownCodeHighlight.css";

interface MarkdownResolvedPathsContextValue {
  repositoryPath: string | null;
  resolvedPaths: ReadonlyMap<string, ProbedProjectPathKind>;
}

const EMPTY_RESOLVED_PATHS: ReadonlyMap<string, ProbedProjectPathKind> = new Map();

const MarkdownResolvedPathsContext = createContext<MarkdownResolvedPathsContextValue>({
  repositoryPath: null,
  resolvedPaths: EMPTY_RESOLVED_PATHS,
});

function hasNonEmptyTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return false;
  return Boolean(window.getSelection()?.toString());
}

function formatFileOpenTitle(probePath: string, line: number | null, endLine: number | null): string {
  if (line != null && endLine != null && endLine > line) {
    return `打开文件：${probePath}（第 ${line}-${endLine} 行）`;
  }
  if (line != null) {
    return `打开文件：${probePath}（第 ${line} 行）`;
  }
  return `打开文件：${probePath}`;
}

function fileBasenameForIcon(probePath: string): string {
  const normalized = probePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function renderResolvedFileButton(
  token: ChatPathToken,
  repositoryPath: string | null,
  key: string,
  extraClassName?: string,
): ReactNode {
  const actionTitle = formatFileOpenTitle(token.probePath, token.line, token.endLine);
  return (
    <button
      key={key}
      type="button"
      className={`app-markdown-path-link app-markdown-path-chip${extraClassName ? ` ${extraClassName}` : ""}`}
      data-path-kind="file"
      data-path-target={token.probePath}
      title={actionTitle}
      onClick={(event: MouseEvent<HTMLButtonElement>) => {
        if (hasNonEmptyTextSelection()) return;
        event.preventDefault();
        event.stopPropagation();
        openChatMessagePath(event, repositoryPath, token.probePath, {
          isDirectory: false,
          line: token.line,
          endLine: token.endLine,
        });
      }}
    >
      <ExplorerTreeFileIcon
        fileName={fileBasenameForIcon(token.probePath)}
        className="app-markdown-path-chip__icon"
      />
      <span className="app-markdown-path-chip__label">{token.displayText}</span>
    </button>
  );
}

function linkifyPlainTextWithResolvedPaths(
  text: string,
  resolvedPaths: ReadonlyMap<string, ProbedProjectPathKind>,
  repositoryPath: string | null,
): ReactNode {
  if (resolvedPaths.size === 0 || !text) return text;
  const tokens = extractChatPathTokens(text);
  if (tokens.length === 0) return text;

  let nodes: ReactNode[] | null = null;
  let cursor = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const kind = resolvedPaths.get(token.probePath);
    if (kind !== "file") continue;

    if (!nodes) nodes = [];
    if (token.start > cursor) {
      nodes.push(text.slice(cursor, token.start));
    }
    nodes.push(
      renderResolvedFileButton(
        token,
        repositoryPath,
        `path-${token.start}-${i}`,
      ),
    );
    cursor = token.end;
  }

  if (!nodes) return text;
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

function linkifyChildrenWithResolvedPaths(
  children: ReactNode,
  resolvedPaths: ReadonlyMap<string, ProbedProjectPathKind>,
  repositoryPath: string | null,
): ReactNode {
  if (resolvedPaths.size === 0 || children == null || typeof children === "boolean") {
    return children;
  }
  if (typeof children === "string") {
    return linkifyPlainTextWithResolvedPaths(children, resolvedPaths, repositoryPath);
  }
  if (Array.isArray(children)) {
    let changed = false;
    const mapped = children.map((child, idx) => {
      const next = linkifyChildrenWithResolvedPaths(child, resolvedPaths, repositoryPath);
      if (next !== child) changed = true;
      return typeof next === "object" && next !== null && Array.isArray(next) ? (
        <Fragment key={`pf-${idx}`}>{next}</Fragment>
      ) : (
        next
      );
    });
    return changed ? mapped : children;
  }
  return children;
}

function useLinkifiedChildren(children: ReactNode): ReactNode {
  const { repositoryPath, resolvedPaths } = useContext(MarkdownResolvedPathsContext);
  return linkifyChildrenWithResolvedPaths(children, resolvedPaths, repositoryPath);
}

const MAX_NESTED_MARKDOWN_DEPTH = 4;

function CopyIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <path d="M6.25 6.25V2.92h10.83v10.83h-3.33M13.75 6.25v10.83H2.92V6.25h10.83z" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square">
      <path d="M5 12l3.38 2.79L15 5.83" />
    </svg>
  );
}

function extractFenceLanguage(className?: string): string {
  if (!className) return "";
  const match = /\blanguage-([^\s]+)/.exec(className);
  return match?.[1]?.trim() ?? "";
}

function flattenCodeChildren(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.map((child) => flattenCodeChildren(child)).join("");
  if (children && typeof children === "object" && "props" in children) {
    const props = (children as { props?: { children?: ReactNode } }).props;
    return flattenCodeChildren(props?.children ?? "");
  }
  return String(children ?? "");
}

const MarkdownCopyButton = memo(function MarkdownCopyButton({
  text,
  variant,
}: {
  text: string;
  variant?: "floating" | "head";
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(() => {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => message.error("复制失败"));
  }, [text]);

  return (
    <button
      type="button"
      className={`app-markdown-copy-btn${variant === "head" ? " app-markdown-copy-btn--head" : ""}`}
      aria-label={copied ? "已复制" : "复制代码"}
      title={copied ? "已复制" : "复制代码"}
      data-copied={copied ? "true" : undefined}
      onClick={handleCopy}
    >
      <span className="copy-icon"><CopyIcon /></span>
      <span className="check-icon"><CheckIcon /></span>
    </button>
  );
});

/** 普通 <img> + 加载失败占位；仓库文档预览复用同一套失败表现，点击可在右侧图片标签页查看。 */
export const MarkdownImage = memo(function MarkdownImage({
  src,
  alt = "",
  // react-markdown 会给每个自定义组件注入 `node`（hast 节点）。若不剥离会随
  // `{...props}` 落到 DOM 上，渲染出非法属性 `node="[object Object]"`。
  node: _node,
  onClick,
  style,
  ...props
}: ComponentPropsWithoutRef<"img"> & { node?: unknown }) {
  const openRepositoryFile = useContext(RepositoryFileEditorOpenFileContext);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const sourceKey = src ?? "";

  if (failedSrc === sourceKey) {
    return (
      <span
        className="app-markdown-image-unavailable"
        role="img"
        aria-label={alt || "图片无法显示"}
        title={alt ? `图片无法显示：${alt}` : "图片无法显示"}
      >
        图片无法显示
      </span>
    );
  }

  const canOpenRight = Boolean(openRepositoryFile && sourceKey);
  const handleClick: ComponentPropsWithoutRef<"img">["onClick"] = (event) => {
    onClick?.(event);
    if (event.defaultPrevented || !canOpenRight) return;
    const rawName = sourceKey.startsWith("data:")
      ? alt.trim() || "图片"
      : (sourceKey.split(/[?#]/)[0]?.split(/[\\/]/).pop() || alt.trim() || "图片");
    const tabKey = sourceKey.startsWith("data:")
      ? `wise-image-inline://${rawName}#${sourceKey.length}-${sourceKey.slice(-16)}`
      : `wise-image-url://${sourceKey}`;
    openRepositoryFile?.(tabKey, {
      imagePreview: { src: sourceKey, title: alt.trim() || rawName, direct: true },
    });
  };

  return (
    <img
      src={src}
      alt={alt}
      {...props}
      style={canOpenRight ? { cursor: "zoom-in", ...style } : style}
      onClick={canOpenRight ? handleClick : onClick}
      onError={() => setFailedSrc(sourceKey)}
    />
  );
});

const MarkdownChatImage: NonNullable<Components["img"]> = (props) => {
  const repository = useContext(ChatAudioRepositoryContext);
  const remoteVideo = remoteVideoUrl(props.src);
  if (remoteVideo) return <MarkdownVideoCard remoteUrl={remoteVideo} label={props.alt} />;
  const remoteAudio = remoteAudioUrl(props.src);
  if (remoteAudio) return <MarkdownAudio remoteUrl={remoteAudio} label={props.alt} />;
  if (repository !== null) {
    const imagePath = localImagePath(props.src);
    if (imagePath) return <MarkdownImageCard path={imagePath} label={props.alt} />;
    const videoPath = localVideoPath(props.src);
    if (videoPath) return <MarkdownVideoCard path={videoPath} label={props.alt} />;
    const nonInlineVideo = localNonInlineVideoPath(props.src);
    if (nonInlineVideo) return <MarkdownVideoCard path={nonInlineVideo} label={props.alt} nonInline />;
    const audioPath = localAudioPath(props.src);
    if (audioPath) return <MarkdownAudio path={audioPath} label={props.alt} />;
    const mermaidPath = localMermaidPath(props.src);
    if (mermaidPath) return <MarkdownMermaidFileCard path={mermaidPath} label={props.alt} />;
  }
  return <MarkdownImage {...props} />;
};

const MarkdownChatLink: NonNullable<Components["a"]> = ({ href, children, node: _node, ...props }) => {
  const repository = useContext(ChatAudioRepositoryContext);
  const { repositoryPath, resolvedPaths } = useContext(MarkdownResolvedPathsContext);
  if (repository !== null) {
    const label = flattenCodeChildren(children).trim() || undefined;
    const videoPath = localVideoPath(href);
    if (videoPath) return <MarkdownVideoCard path={videoPath} label={label} />;
    const nonInlineVideo = localNonInlineVideoPath(href);
    if (nonInlineVideo) return <MarkdownVideoCard path={nonInlineVideo} label={label} nonInline />;
    const audioPath = localAudioPath(href);
    if (audioPath) return <MarkdownAudio path={audioPath} label={label} />;
    const mermaidPath = localMermaidPath(href);
    if (mermaidPath) return <MarkdownMermaidFileCard path={mermaidPath} label={label} />;
    const remoteVideo = remoteVideoUrl(href);
    if (remoteVideo) return <MarkdownVideoCard remoteUrl={remoteVideo} label={label} />;
    const remoteAudio = remoteAudioUrl(href);
    if (remoteAudio) return <MarkdownAudio remoteUrl={remoteAudio} label={label} />;

    if (href && !isSafeExternalHref(href) && !href.startsWith("#") && !/^wise:/i.test(href)) {
      let decodedHref = href;
      try {
        decodedHref = decodeURIComponent(href);
      } catch {
        // 保留原样
      }
      const isFileScheme = /^file:\/\//i.test(href);
      const token =
        parseFileHrefPathToken(href) ??
        parseInlineCodePathToken(decodedHref) ??
        parseInlineCodePathToken(href);
      const localKind = token ? resolvedPaths.get(token.probePath) : undefined;
      if (token && (localKind === "file" || (isFileScheme && localKind !== "dir"))) {
        return (
          <a
            {...props}
            href={href}
            className="app-markdown-link app-markdown-path-link app-markdown-path-chip"
            data-path-kind="file"
            data-path-target={token.probePath}
            title={formatFileOpenTitle(token.probePath, token.line, token.endLine)}
            onClick={(event) => {
              if (hasNonEmptyTextSelection()) return;
              event.preventDefault();
              event.stopPropagation();
              openChatMessagePath(event, repositoryPath, token.probePath, {
                isDirectory: false,
                line: token.line,
                endLine: token.endLine,
              });
            }}
          >
            <ExplorerTreeFileIcon
              fileName={fileBasenameForIcon(token.probePath)}
              className="app-markdown-path-chip__icon"
            />
            <span className="app-markdown-path-chip__label">{children}</span>
          </a>
        );
      }
    }
  }
  return (
    <a {...props} href={href} className="app-markdown-link" target="_blank" rel="noopener noreferrer"
      onClick={(event) => {
        if (!href || !isSafeExternalHref(href)) return;
        event.preventDefault();
        event.stopPropagation();
        void openExternalUrl(href);
      }}
    >{children}</a>
  );
};

function shallowPrePropsEqual(
  a: ComponentPropsWithoutRef<"pre">,
  b: ComponentPropsWithoutRef<"pre">,
): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a) as Array<keyof ComponentPropsWithoutRef<"pre">>;
  const bKeys = Object.keys(b) as Array<keyof ComponentPropsWithoutRef<"pre">>;
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    const key = aKeys[i]!;
    if (a[key] !== b[key]) return false;
  }
  return true;
}

const MarkdownFencedCodeBlock = memo(function MarkdownFencedCodeBlock({
  text,
  lang,
  className,
  streaming,
  preProps,
  codeChildren,
  wrapperClassName = "",
}: {
  text: string;
  lang: string;
  className: string;
  streaming: boolean;
  preProps: ComponentPropsWithoutRef<"pre">;
  codeChildren: ReactNode;
  wrapperClassName?: string;
}) {
  const [wrap, setWrap] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const isProseFence = isProseFenceLanguage(lang);
  const highlighted = useMemo(() => {
    if (streaming || !text.trim() || isProseFence) return null;
    return highlightMarkdownCode(text, lang);
  }, [isProseFence, lang, streaming, text]);
  const linkifiedHtml = useMemo(() => {
    if (streaming || !isProseFence || !text.trim()) return null;
    return plainTextToLinkedHtml(text);
  }, [isProseFence, streaming, text]);

  useEffect(() => {
    const el = preRef.current;
    if (!el || streaming || !linkifiedHtml) return;
    return attachExternalLinkDelegation(el);
  }, [linkifiedHtml, streaming]);

  const codeClassName = highlighted?.resolvedLang
    ? `hljs language-${highlighted.resolvedLang}`
    : className || "hljs";
  // 仅用显式 fence 语言作徽标；highlightAuto 的猜测语言不外显，避免误导标签。
  const languageLabel = formatMarkdownCodeLanguageLabel(lang) || "文本";

  return (
    <div
      className={`app-markdown-code${wrap ? " app-markdown-code--wrap" : ""}${
        wrapperClassName ? ` ${wrapperClassName}` : ""
      }`}
    >
      <div className="app-markdown-code__head">
        <span className="app-markdown-code__lang">{languageLabel}</span>
        <div className="app-markdown-code__actions">
          <button
            type="button"
            className="app-markdown-code__head-btn"
            aria-pressed={wrap}
            title={wrap ? "取消自动换行" : "自动换行"}
            onClick={() => setWrap((prev) => !prev)}
          >
            {wrap ? "不换行" : "换行"}
          </button>
          <MarkdownCopyButton text={text} variant="head" />
        </div>
      </div>
      <pre ref={preRef} {...preProps}>
        {linkifiedHtml ? (
          <code
            className={`${className || "hljs"} app-markdown-code--prose-linkified`}
            dangerouslySetInnerHTML={{ __html: linkifiedHtml }}
          />
        ) : highlighted ? (
          <code className={codeClassName} dangerouslySetInnerHTML={{ __html: highlighted.html }} />
        ) : (
          <code className={className}>{codeChildren}</code>
        )}
      </pre>
    </div>
  );
}, (prev, next) =>
  prev.text === next.text &&
  prev.lang === next.lang &&
  prev.className === next.className &&
  prev.streaming === next.streaming &&
  prev.wrapperClassName === next.wrapperClassName &&
  (!prev.streaming || prev.codeChildren === next.codeChildren) &&
  shallowPrePropsEqual(prev.preProps, next.preProps),
);

/**
 * 「**标签：** 正文」式的行内加粗标签（如 `**最新旗舰：**`、`**注意：**`）。
 *
 * 助手回答里这类加粗多数是「标签 + 冒号」的引导语，而不是需要强调的句子。全部按 700/600
 * 字重 + 正文色渲染时整段会显得「又粗又黑」，层级反而消失。这里把它们识别出来交给 CSS
 * 做带色标签（chip），正文回归常规字重，层级由颜色而不是字重承担。
 *
 * 约束：只有「短、单行、以冒号结尾」的加粗才算标签，长句子和普通强调仍走 `<strong>`。
 */
const MARKDOWN_LABEL_PATTERN = /^([^：:\n]{1,18})([：:])$/u;

export function parseMarkdownLabel(text: string): { body: string; colon: string } | null {
  const match = MARKDOWN_LABEL_PATTERN.exec(text.trim());
  if (!match) return null;
  return { body: match[1] ?? "", colon: match[2] ?? "：" };
}

/** 标签配色档位：按文本哈希取，保证同一标签在重渲染 / 不同消息里颜色稳定。 */
const MARKDOWN_LABEL_TONE_COUNT = 4;

export function markdownLabelTone(text: string): number {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  }
  return hash % MARKDOWN_LABEL_TONE_COUNT;
}

/** 标签 chip：主体 + 弱化冒号。`text` 必须是「主体 + 冒号」的完整标签文本。 */
function MarkdownLabelChip({ text, children }: { text: string; children?: ReactNode }) {
  const label = parseMarkdownLabel(text);
  const tone = markdownLabelTone(text);
  // children 自带冒号（带内部标记的标签），不能再补一次。
  if (children !== undefined) {
    return (
      <span className="app-markdown-label" data-tone={tone}>
        {children}
      </span>
    );
  }
  return (
    <span className="app-markdown-label" data-tone={tone}>
      {label?.body ?? text}
      {label ? <span className="app-markdown-label__colon">{label.colon}</span> : null}
    </span>
  );
}

function MarkdownStrong({ children, node: _node }: ComponentPropsWithoutRef<"strong"> & { node?: unknown }) {
  const text = flattenCodeChildren(children);
  const linkedChildren = useLinkifiedChildren(children);
  if (!parseMarkdownLabel(text)) return <strong>{linkedChildren}</strong>;
  // 带内部标记（如 **注意 *重要*：**）时保留子节点，仅外包一层 chip。
  if (typeof children === "string") return <MarkdownLabelChip text={children} />;
  return <MarkdownLabelChip text={text}>{linkedChildren}</MarkdownLabelChip>;
}

function MarkdownParagraph({ children, node: _node, ...props }: ComponentPropsWithoutRef<"p"> & { node?: unknown }) {
  return <p {...props}>{useLinkifiedChildren(children)}</p>;
}

function MarkdownListItem({ children, node: _node, ...props }: ComponentPropsWithoutRef<"li"> & { node?: unknown }) {
  return <li {...props}>{useLinkifiedChildren(children)}</li>;
}

function MarkdownTableCell({ children, node: _node, ...props }: ComponentPropsWithoutRef<"td"> & { node?: unknown }) {
  return <td {...props}>{useLinkifiedChildren(children)}</td>;
}

function MarkdownTableHeaderCell({ children, node: _node, ...props }: ComponentPropsWithoutRef<"th"> & { node?: unknown }) {
  return <th {...props}>{useLinkifiedChildren(children)}</th>;
}

function MarkdownBlockquote({ children, node: _node, ...props }: ComponentPropsWithoutRef<"blockquote"> & { node?: unknown }) {
  return <blockquote {...props}>{useLinkifiedChildren(children)}</blockquote>;
}

function MarkdownEmphasis({ children, node: _node, ...props }: ComponentPropsWithoutRef<"em"> & { node?: unknown }) {
  return <em {...props}>{useLinkifiedChildren(children)}</em>;
}

function MarkdownInlineCode({
  className,
  children,
  node,
  ...props
}: ComponentPropsWithoutRef<"code"> & { node?: { position?: { start: { line: number }; end: { line: number } } } }) {
  const { repositoryPath, resolvedPaths } = useContext(MarkdownResolvedPathsContext);
  const isSingleLineInline =
    !className
    && node?.position?.start.line === node?.position?.end.line
    && typeof children === "string";

  if (isSingleLineInline && resolvedPaths.size > 0) {
    const token = parseInlineCodePathToken(children);
    const kind = token ? resolvedPaths.get(token.probePath) : undefined;
    if (token && kind === "file") {
      return (
        <code className={className} {...props}>
          {renderResolvedFileButton(token, repositoryPath, "inline-code-path", "app-markdown-path-link--code")}
        </code>
      );
    }
  }

  // 某些助手把文档元数据写成 `**Type:** Build`。会话的行内代码按正文
  // 排版，这里只解析完整的「加粗标签：值」；普通代码和围栏仍显示原文。
  const inlineLabel = isSingleLineInline
    ? /^\*\*([^*\n]+?:)\*\*(\s+\S[^\n]*)$/u.exec(children)
    : null;
  return (
    <code className={className} {...props}>
      {inlineLabel ? (
        <>
          <MarkdownLabelChip text={inlineLabel[1]} />
          {inlineLabel[2]}
        </>
      ) : (
        children
      )}
    </code>
  );
}

const REMARK_PLUGINS = [remarkGfm];
/** Markdown 默认 URL 过滤；需要放行额外协议的预览器可在此基础上包装。 */
export const defaultMarkdownUrlTransform: UrlTransform = (url) =>
  (
    localAudioPath(url)
    || localImagePath(url)
    || localVideoPath(url)
    || localNonInlineVideoPath(url)
    || localMermaidPath(url)
    || remoteAudioUrl(url)
    || remoteVideoUrl(url)
    || (/^file:\/\//i.test(url) && Boolean(parseFileHrefPathToken(url)))
  )
    ? url
    : defaultUrlTransform(url);

/** 稳定块单独 memo：流式重建时前缀块源码不变 → 跳过重解析，只有尾块重渲。 */
const MarkdownStableChunk = memo(function MarkdownStableChunk({
  source,
  components,
  rehypePlugins,
  urlTransform,
}: {
  source: string;
  components: Components;
  rehypePlugins?: any[];
  urlTransform?: UrlTransform;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={rehypePlugins}
      components={components}
      urlTransform={urlTransform ?? defaultMarkdownUrlTransform}
    >
      {source}
    </ReactMarkdown>
  );
});

export const MarkdownBody = memo(function MarkdownBody({
  source,
  streaming = false,
  depth = 0,
  components: componentsOverrides,
  rehypePlugins,
  urlTransform,
}: {
  source: string;
  streaming?: boolean;
  depth?: number;
  components?: Partial<Components>;
  rehypePlugins?: any[];
  urlTransform?: UrlTransform;
}) {
  const chatScope = useContext(ChatAudioRepositoryContext);
  const repositoryPath = useChatRepositoryPath();
  const displaySource = useMemo(
    () => (depth === 0 ? source : prepareMarkdownForDisplay(source, { streaming })),
    [depth, source, streaming],
  );
  const shouldProbePaths = depth === 0 && chatScope !== null && !streaming;
  const pathCandidates = useMemo(
    () => (shouldProbePaths ? extractUniqueProbePathsFromMarkdown(displaySource) : []),
    [shouldProbePaths, displaySource],
  );
  const probeKey = useMemo(
    () => (pathCandidates.length > 0 ? `${repositoryPath ?? ""}\0${pathCandidates.join("\n")}` : ""),
    [pathCandidates, repositoryPath],
  );
  const cachedProbe = useMemo(
    () => (pathCandidates.length > 0 ? readCachedResolvedChatPaths(repositoryPath, pathCandidates) : null),
    [pathCandidates, repositoryPath],
  );
  const [asyncProbeResult, setAsyncProbeResult] = useState<{
    key: string;
    map: ReadonlyMap<string, ProbedProjectPathKind>;
  } | null>(null);

  useEffect(() => {
    if (!shouldProbePaths || !probeKey || !cachedProbe || cachedProbe.missing.length === 0) return;
    let cancelled = false;
    void resolveExistingChatPaths(repositoryPath, pathCandidates).then((map) => {
      if (cancelled) return;
      setAsyncProbeResult({ key: probeKey, map });
    });
    return () => {
      cancelled = true;
    };
  }, [cachedProbe, pathCandidates, probeKey, repositoryPath, shouldProbePaths]);

  const resolvedPaths =
    asyncProbeResult && asyncProbeResult.key === probeKey
      ? asyncProbeResult.map
      : (cachedProbe?.resolved ?? EMPTY_RESOLVED_PATHS);

  const resolvedPathsContextValue = useMemo<MarkdownResolvedPathsContextValue>(
    () => ({ repositoryPath, resolvedPaths }),
    [repositoryPath, resolvedPaths],
  );

  const defaultComponents = useMemo(
    () => createMarkdownComponents({ streaming, depth }),
    [streaming, depth],
  );
  const mergedComponents = useMemo(
    () => (componentsOverrides ? { ...defaultComponents, ...componentsOverrides } : defaultComponents),
    [defaultComponents, componentsOverrides],
  );

  const stableChunks = useMemo(
    () => (depth === 0 ? splitMarkdownIntoStableBlocks(displaySource) : null),
    [depth, displaySource],
  );

  if (!displaySource.trim()) return null;

  const content = stableChunks ? (
    <>
      {stableChunks.map((chunk, index) => (
        <Fragment key={index}>
          {/* ReactMarkdown 在顶层块之间输出 "\n"；块接缝补回，DOM 与单块渲染逐字一致。 */}
          {index > 0 ? "\n" : null}
          <MarkdownStableChunk
            source={chunk}
            components={mergedComponents}
            rehypePlugins={rehypePlugins}
            urlTransform={urlTransform}
          />
        </Fragment>
      ))}
    </>
  ) : (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={rehypePlugins}
      components={mergedComponents}
      urlTransform={urlTransform ?? defaultMarkdownUrlTransform}
    >
      {displaySource}
    </ReactMarkdown>
  );

  if (depth === 0) {
    return (
      <MarkdownResolvedPathsContext.Provider value={resolvedPathsContextValue}>
        {content}
      </MarkdownResolvedPathsContext.Provider>
    );
  }

  return content;
});

export function createMarkdownComponents(opts: {
  streaming: boolean;
  depth: number;
}): Components {
  const { streaming, depth } = opts;

  return {
    img: MarkdownChatImage,
    a: MarkdownChatLink,
    p: MarkdownParagraph,
    li: MarkdownListItem,
    td: MarkdownTableCell,
    th: MarkdownTableHeaderCell,
    blockquote: MarkdownBlockquote,
    em: MarkdownEmphasis,
    // 保留原始标题层级：基础 .app-markdown 已有 16/14.5/13.5 的大小阶梯，
    // chat-prose 还会给 h2 加分隔线；此前统一降级为 h3/h4/h5 使 ##/### 几乎与正文同号。
    h1: ({ children }) => <h1 className="app-markdown-h">{children}</h1>,
    h2: ({ children }) => <h2 className="app-markdown-h">{children}</h2>,
    h3: ({ children }) => <h3 className="app-markdown-h">{children}</h3>,
    // 「标签：」式加粗降级为带色 chip，普通强调保持 <strong>（不要两边都加粗加黑）。
    strong: MarkdownStrong,
    pre: ({ children, node: _node, ...props }) => {
      const child = Array.isArray(children) ? children[0] : children;
      let className = "";
      let text = "";
      if (child && typeof child === "object" && "props" in child) {
        const codeProps = (child as { props?: { className?: string; children?: ReactNode } }).props ?? {};
        className = codeProps.className ?? "";
        text = flattenCodeChildren(codeProps.children).replace(/\n$/, "");
      } else {
        text = flattenCodeChildren(children).replace(/\n$/, "");
      }

      if (!text.trim()) {
        return <pre {...props}>{children}</pre>;
      }

      const lang = extractFenceLanguage(className);
      const plan = planFencedBlockDisplay(text, lang);

      if (plan.kind === "mermaid") {
        return (
          <MarkdownMermaidBlock
            source={plan.text}
            streaming={streaming}
            copyButton={<MarkdownCopyButton text={plan.text} />}
          />
        );
      }

      if (plan.kind === "mermaid-plus-markdown" && depth < MAX_NESTED_MARKDOWN_DEPTH) {
        return (
          <div className="app-markdown-mermaid-with-prose">
            <MarkdownMermaidBlock
              source={plan.mermaid}
              streaming={streaming}
              copyButton={<MarkdownCopyButton text={plan.mermaid} />}
            />
            <div className="app-markdown-prose-from-fence">
              <MarkdownBody source={plan.markdown} streaming={false} depth={depth + 1} />
            </div>
          </div>
        );
      }

      if (plan.kind === "markdown" && depth < MAX_NESTED_MARKDOWN_DEPTH) {
        return (
          <div className="app-markdown-prose-from-fence">
            <MarkdownBody source={plan.text} streaming={false} depth={depth + 1} />
          </div>
        );
      }

      if (plan.kind === "markdown-plus-data" && depth < MAX_NESTED_MARKDOWN_DEPTH) {
        const dataLang = plan.lang || "json";
        return (
          <div className="app-markdown-prose-from-fence app-markdown-prose-from-fence--with-data-tail">
            <MarkdownBody source={plan.markdown} streaming={false} depth={depth + 1} />
            <MarkdownFencedCodeBlock
              text={plan.dataLines}
              lang={dataLang}
              className={className || `language-${dataLang}`}
              streaming={false}
              preProps={props}
              codeChildren={plan.dataLines}
              wrapperClassName="app-markdown-code--data-tail"
            />
          </div>
        );
      }

      return (
        <MarkdownFencedCodeBlock
          text={text}
          lang={lang}
          className={className}
          streaming={streaming}
          preProps={props}
          codeChildren={
            child && typeof child === "object" && "props" in child
              ? (child as { props?: { children?: ReactNode } }).props?.children
              : children
          }
        />
      );
    },
    code: MarkdownInlineCode,
    table: ({ children, node: _node, ...props }) => (
      <div className="app-markdown-table-wrap">
        <table {...props}>{children}</table>
      </div>
    ),
  };
}
