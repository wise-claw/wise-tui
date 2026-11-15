/**
 * 仓库 .md 文件的「展示适配」。
 *
 * 会话消息里 Markdown 是模型刚生成的文本，仓库文件里却是别人写好的文档方言：
 * MkDocs / Material、Pandoc、Docusaurus 都会用标准 CommonMark 之外的扩展语法。
 * 直接丢给 react-markdown 会出现截图里那类问题：YAML frontmatter 被当成正文、
 * `{.cta}` 属性裸显、`<div markdown>` 只剩空壳、章节占位注释变成一片空白。
 *
 * 这里只做「源码 → 展示源码 / 容器树」的预处理，不触碰解析器和会话消息管线：
 * - 剥离文件开头的 YAML / TOML frontmatter（并顺手读出 title / description）；
 * - pandoc / MkDocs attr_list：`[下载](url){.cta}` 转成可加样式的 CTA 包装，
 *   标题 / 强调后的 `{#id}` `{key=value}` 等属性块直接丢弃；
 * - md_in_html 容器：`<div class="hero" markdown>…</div>` 解析成容器节点，
 *   容器内的 Markdown 仍由 MarkdownBody 解析，嵌套容器（hero > cta-row）也能还原；
 * - 构建占位注释（站点构建时注入章节卡片）给出低调提示，避免标题下莫名空白。
 */

export interface RepositoryMarkdownFrontMatter {
  title?: string;
  description?: string;
}

export type AdaptedMarkdownNode =
  | { kind: "markdown"; source: string }
  | { kind: "container"; className: string; children: AdaptedMarkdownNode[] };

export interface AdaptedRepositoryMarkdown {
  frontMatter: RepositoryMarkdownFrontMatter;
  nodes: AdaptedMarkdownNode[];
}

const MAX_CONTAINER_DEPTH = 8;
const FRONT_MATTER_FIELD_RE = /^\s*([\w.-]+)\s*[:=]\s*(.+?)\s*$/;
const FENCE_LINE_RE = /^\s{0,3}(`{3,}|~{3,})/;
const HTML_CONTAINER_OPEN_RE = /^\s{0,3}<([a-z][a-z0-9-]*)\b([^>]*)>\s*$/i;
const HTML_CONTAINER_CLOSE_RE = /^\s{0,3}<\/([a-z][a-z0-9-]*)\s*>\s*$/i;
const CLASS_ATTR_RE = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const MARKDOWN_ATTR_RE = /(?:^|\s)markdown(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=\s|$)/i;
const LINK_ATTR_RE = /([ \t]*\p{Extended_Pictographic}?[ \t]*)?(\[[^\]\n]*\]\([^)\n]*\))\{([^{}\n]*)\}/gu;
const TRAILING_ATTR_RE = /\{(?:[.#][^{}\n]*|[A-Za-z][\w-]*=[^{}\n]*)\}[ \t]*$/;
const STANDALONE_ATTR_RE = /^\s*\{(?:[.#][^{}\n]*|[A-Za-z][\w-]*=[^{}\n]*)\}\s*$/;
const BUILD_PLACEHOLDER_RE = /^\s*<!--\s*([^>]*?)\s*-->\s*$/;
const BUILD_PLACEHOLDER_KEYWORD_RE = /(?:index|cards?|toc|placeholder|inject|generated)/i;
const CTA_CLASS_RE = /^(?:cta|button|btn|pill|badge)s?$/i;

/** 去掉开头 frontmatter；只有区域里存在 `key: value` 才认，避免误吃正文里的 `---` 分隔线。 */
function stripFrontMatter(source: string): { body: string; frontMatter: RepositoryMarkdownFrontMatter } {
  const lines = source.split("\n");
  const opener = lines[0]?.trim() ?? "";
  if (opener !== "---" && opener !== "+++") return { body: source, frontMatter: {} };

  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === opener || (opener === "---" && trimmed === "...")) {
      end = i;
      break;
    }
  }
  if (end < 1) return { body: source, frontMatter: {} };

  const fields = lines.slice(1, end);
  if (!fields.some((line) => FRONT_MATTER_FIELD_RE.test(line))) {
    return { body: source, frontMatter: {} };
  }

  const frontMatter: RepositoryMarkdownFrontMatter = {};
  for (const line of fields) {
    const match = FRONT_MATTER_FIELD_RE.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const value = match[2]!.replace(/^["']|["']$/g, "").trim();
    if (!value) continue;
    if (key === "title") frontMatter.title = value;
    else if (key === "description") frontMatter.description = value;
  }
  return { body: lines.slice(end + 1).join("\n"), frontMatter };
}

/** MkDocs md_in_html 的 `markdown` 属性（可无值，也可写成 markdown="1"/"block"）。 */
function hasMarkdownAttribute(attrs: string): boolean {
  return MARKDOWN_ATTR_RE.test(attrs);
}

function readContainerClasses(attrs: string): string[] {
  const match = CLASS_ATTR_RE.exec(attrs);
  const raw = match?.[1] ?? match?.[2] ?? "";
  return raw.split(/\s+/).filter(Boolean);
}

function containerClassName(classes: string[]): string {
  const variants = classes.map((name) => `app-md-container--${name.replace(/[^a-z0-9_-]/gi, "-")}`);
  return ["app-md-container", ...variants].join(" ");
}

/** 标签是否成对、按序闭合；不配对时放弃容器树，退回纯 Markdown（内容绝不能被吞）。 */
function areContainersBalanced(lines: string[]): boolean {
  const stack: string[] = [];
  for (const line of lines) {
    const open = HTML_CONTAINER_OPEN_RE.exec(line);
    if (open && hasMarkdownAttribute(open[2] ?? "")) {
      stack.push(open[1]!.toLowerCase());
      continue;
    }
    const close = HTML_CONTAINER_CLOSE_RE.exec(line);
    if (close && stack.length > 0) {
      if (stack[stack.length - 1] !== close[1]!.toLowerCase()) return false;
      stack.pop();
    }
  }
  return stack.length === 0;
}

function adaptInlineLine(line: string): string {
  if (STANDALONE_ATTR_RE.test(line)) return "";
  if (/^\s*`[^`]+`\s*$/.test(line)) return line; // 整行行内 code 不当属性块处理

  let adapted = line.replace(
    LINK_ATTR_RE,
    (_full: string, prefix: string | undefined, link: string, attrs: string) => {
      const classes = (attrs.match(/\.([A-Za-z0-9_-]+)/g) ?? []).map((token) => token.slice(1));
      // CTA / 按钮类属性转成可加样式的包装（连同前置图标）；id、target 之类属性
      // 没有展示意义，直接丢掉属性、保留链接本身。
      return classes.some((name) => CTA_CLASS_RE.test(name))
        ? `<span class="app-md-cta">${prefix ?? ""}${link}</span>`
        : `${prefix ?? ""}${link}`;
    },
  );
  adapted = adapted.replace(TRAILING_ATTR_RE, "");

  const placeholder = BUILD_PLACEHOLDER_RE.exec(adapted);
  if (placeholder?.[1] && BUILD_PLACEHOLDER_KEYWORD_RE.test(placeholder[1])) {
    return '> <span class="app-md-note">ℹ️ 此处内容由构建脚本注入，本地预览不展示。</span>';
  }
  return adapted;
}

interface ContainerFrame {
  tag: string;
  node: Extract<AdaptedMarkdownNode, { kind: "container" }>;
  buffer: string[];
}

export function adaptRepositoryMarkdownSource(source: string): AdaptedRepositoryMarkdown {
  const normalized = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const { body, frontMatter } = stripFrontMatter(normalized);
  const lines = body.split("\n");
  const balanced = areContainersBalanced(lines);

  const roots: AdaptedMarkdownNode[] = [];
  const stack: ContainerFrame[] = [];
  // 顶层也用一个缓冲区，保证连续文本合成一个 MarkdownBody 实例。
  const outerBuffer: string[] = [];

  const currentChildren = (): AdaptedMarkdownNode[] =>
    stack.length > 0 ? stack[stack.length - 1]!.node.children : roots;
  const pushLine = (line: string): void => {
    const frame = stack[stack.length - 1];
    (frame ? frame.buffer : outerBuffer).push(line);
  };
  const flush = (frame?: ContainerFrame): void => {
    const buffer = frame ? frame.buffer : outerBuffer;
    const text = buffer.join("\n");
    buffer.length = 0;
    if (!text.trim()) return;
    const target = frame ? frame.node.children : roots;
    target.push({ kind: "markdown", source: text });
  };

  let fenceMarker: string | null = null;

  for (const line of lines) {
    const fence = FENCE_LINE_RE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      if (!fenceMarker) fenceMarker = marker;
      else if (marker[0] === fenceMarker[0] && marker.length >= fenceMarker.length) fenceMarker = null;
      pushLine(line);
      continue;
    }
    if (fenceMarker) {
      pushLine(line);
      continue;
    }

    const open = HTML_CONTAINER_OPEN_RE.exec(line);
    if (balanced && open && hasMarkdownAttribute(open[2] ?? "") && stack.length < MAX_CONTAINER_DEPTH) {
      flush(stack[stack.length - 1]);
      const classes = readContainerClasses(open[2] ?? "");
      const node: Extract<AdaptedMarkdownNode, { kind: "container" }> = {
        kind: "container",
        className: containerClassName(classes),
        children: [],
      };
      currentChildren().push(node);
      stack.push({ tag: open[1]!.toLowerCase(), node, buffer: [] });
      continue;
    }

    const close = HTML_CONTAINER_CLOSE_RE.exec(line);
    if (balanced && close && stack.length > 0 && stack[stack.length - 1]!.tag === close[1]!.toLowerCase()) {
      const frame = stack.pop()!;
      flush(frame);
      continue;
    }

    pushLine(adaptInlineLine(line));
  }

  // 正常路径下栈已空；若有残留（病态输入）也把缓冲区内容吐出来，绝不丢正文。
  while (stack.length > 0) {
    const frame = stack.pop()!;
    flush(frame);
  }
  flush();

  return { frontMatter, nodes: roots };
}
