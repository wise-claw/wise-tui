import { memo, useEffect, useMemo, useRef, useState } from "react";
import { MarkdownBody } from "./MarkdownElements";
import { formatTraceContent, type TraceContentMode } from "../../utils/traceContentFormat";
import { highlightMarkdownCode } from "../../utils/markdownCodeHighlight";
import "./TraceContent.css";

function formatSizeLabel(text: string): string {
  const lines = text ? text.split("\n").length : 0;
  const bytes = text.length;
  const size = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
  return lines > 1 ? `${lines} 行 · ${size}` : size;
}

function CodeContent({
  text,
  language,
  showToolbar = true,
}: {
  text: string;
  language?: string;
  showToolbar?: boolean;
}) {
  const [wrap, setWrap] = useState(true);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const highlighted = useMemo(
    () =>
      language && text.length <= 120_000 && language !== "diff"
        ? highlightMarkdownCode(text, language)
        : null,
    [text, language],
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      // 剪贴板不可用时静默降级
    }
  };

  if (language === "diff") {
    const lines = text.split("\n");
    return (
      <div className="trace-code trace-code--diff">
        <div className="trace-code__label">
          <span>补丁</span>
          <span className="trace-code__actions">
            <span className="trace-code__meta">{formatSizeLabel(text)}</span>
            <button type="button" className="trace-code__btn" onClick={() => void handleCopy()}>
              {copied ? "已复制" : "复制"}
            </button>
          </span>
        </div>
        <pre className={wrap ? "is-wrapped" : "is-nowrap"}>
          <code>
            {lines.map((line, index) => (
              <span
                key={index}
                className={
                  line.startsWith("+") && !line.startsWith("+++")
                    ? "trace-diff-add"
                    : line.startsWith("-") && !line.startsWith("---")
                      ? "trace-diff-remove"
                      : /^(@@|\*\*\*|diff --git)/.test(line)
                        ? "trace-diff-header"
                        : undefined
                }
              >
                {line}
                {index < lines.length - 1 ? "\n" : ""}
              </span>
            ))}
          </code>
        </pre>
      </div>
    );
  }

  const label = language ? (language === "bash" ? "Shell" : language.toUpperCase()) : "TEXT";
  return (
    <div className="trace-code app-markdown-code">
      {showToolbar && (language || text.length > 80) ? (
        <div className="trace-code__label">
          <span>{label}</span>
          <span className="trace-code__actions">
            <span className="trace-code__meta">{formatSizeLabel(text)}</span>
            <button
              type="button"
              className={`trace-code__btn ${wrap ? "is-active" : ""}`}
              onClick={() => setWrap((prev) => !prev)}
            >
              {wrap ? "换行" : "不换行"}
            </button>
            <button type="button" className="trace-code__btn" onClick={() => void handleCopy()}>
              {copied ? "已复制" : "复制"}
            </button>
          </span>
        </div>
      ) : null}
      <pre className={wrap ? "is-wrapped" : "is-nowrap"}>
        {highlighted ? (
          <code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted.html }} />
        ) : (
          <code>{text}</code>
        )}
      </pre>
    </div>
  );
}

function shortValue(value: unknown): string {
  if (Array.isArray(value)) return `${value.length} 项`;
  if (value !== null && typeof value === "object") return `${Object.keys(value).length} 个字段`;
  return String(value);
}

function StructuredBranch({
  value,
  name,
  defaultOpen = false,
}: {
  value: unknown;
  name: string;
  defaultOpen?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultOpen);
  useEffect(() => {
    setExpanded(defaultOpen);
  }, [defaultOpen]);
  return (
    <details
      className="trace-json-branch"
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>
        {name}
        <span>{shortValue(value)}</span>
      </summary>
      {expanded ? <StructuredData value={value} defaultExpandChildren={defaultOpen} /> : null}
    </details>
  );
}

function FieldValue({
  value,
  name,
  defaultExpandChildren = false,
}: {
  value: unknown;
  name: string;
  defaultExpandChildren?: boolean;
}) {
  if (value !== null && typeof value === "object") {
    return (
      <StructuredBranch
        value={value}
        name={Array.isArray(value) ? "数组" : "对象"}
        defaultOpen={defaultExpandChildren}
      />
    );
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return (
      <code
        className={`trace-json-scalar trace-json-scalar--${
          value === null ? "null" : typeof value
        }`}
      >
        {String(value)}
      </code>
    );
  }
  if (typeof value === "string" && /^(command|cmd|patch|diff)$/.test(name)) {
    return <TraceContent value={value} mode={/patch|diff/.test(name) ? "diff" : "bash"} />;
  }
  if (
    typeof value === "string" &&
    (value.includes("\n") ||
      /^(text|prompt|instructions|description|system|result)$/.test(name))
  ) {
    return <TraceContent value={value} mode="auto" />;
  }
  return <span className="trace-json-string">{String(value)}</span>;
}

function StructuredData({
  value,
  defaultExpandChildren = false,
  showExpandToggle = false,
}: {
  value: unknown;
  defaultExpandChildren?: boolean;
  showExpandToggle?: boolean;
}) {
  const [limit, setLimit] = useState(30);
  const [expandAll, setExpandAll] = useState(defaultExpandChildren);
  const entries = Array.isArray(value)
    ? value.map((item, index) => [String(index + 1), item] as const)
    : Object.entries(value as Record<string, unknown>);
  const hasNested = entries.some(([, item]) => item !== null && typeof item === "object");

  return (
    <div className="trace-json">
      {showExpandToggle && hasNested ? (
        <div className="trace-json__toolbar">
          <span>
            {Array.isArray(value) ? `数组 · ${entries.length} 项` : `对象 · ${entries.length} 个字段`}
          </span>
          <button
            type="button"
            className="trace-code__btn"
            onClick={() => setExpandAll((prev) => !prev)}
          >
            {expandAll ? "收起嵌套" : "展开全部"}
          </button>
        </div>
      ) : null}
      {Array.isArray(value) ? (
        <div className="trace-json-array">
          {entries.slice(0, limit).map(([index, item]) => {
            const object =
              item !== null && typeof item === "object" && !Array.isArray(item)
                ? (item as Record<string, unknown>)
                : null;
            const name = object && typeof object.name === "string" ? object.name : `第 ${index} 项`;
            return (
              <div key={index} className="trace-json-array__item">
                {object ? (
                  <StructuredBranch value={item} name={name} defaultOpen={expandAll} />
                ) : (
                  <FieldValue value={item} name={index} defaultExpandChildren={expandAll} />
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <dl className="trace-json-fields">
          {entries.slice(0, limit).map(([key, item]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>
                <FieldValue value={item} name={key} defaultExpandChildren={expandAll} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      {!entries.length ? (
        <code className="trace-json-empty">{Array.isArray(value) ? "[]" : "{}"}</code>
      ) : null}
      {entries.length > limit ? (
        <button
          type="button"
          className="trace-content-more"
          onClick={() => setLimit((prev) => prev + 30)}
        >
          继续展示 {Math.min(30, entries.length - limit)} 项（共 {entries.length} 项）
        </button>
      ) : null}
    </div>
  );
}

export const TraceContent = memo(function TraceContent({
  value,
  mode = "auto",
  language,
}: {
  value: unknown;
  mode?: TraceContentMode;
  language?: string;
}) {
  const content = useMemo(
    () =>
      language && mode !== "raw"
        ? {
            kind: "code" as const,
            text: typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "",
            language,
            metadata: undefined,
          }
        : formatTraceContent(value, mode),
    [value, mode, language],
  );
  return (
    <div className={`trace-content trace-content--${content.kind}`}>
      {content.kind === "markdown" ? (
        <div className="trace-content__prose app-markdown">
          <MarkdownBody source={content.text} />
        </div>
      ) : content.kind === "json" ? (
        <StructuredData value={content.value} showExpandToggle />
      ) : (
        <CodeContent text={content.text} language={content.language} />
      )}
      {content.metadata ? <StructuredBranch name="文本附加字段" value={content.metadata} /> : null}
    </div>
  );
});
