import { memo, useMemo, useState } from "react";
import { MarkdownBody } from "./MarkdownElements";
import { formatTraceContent, type TraceContentMode } from "../../utils/traceContentFormat";
import { highlightMarkdownCode } from "../../utils/markdownCodeHighlight";
import "./TraceContent.css";

function CodeContent({ text, language }: { text: string; language?: string }) {
  const highlighted = useMemo(() => language && text.length <= 120_000 && language !== "diff" ? highlightMarkdownCode(text, language) : null, [text, language]);
  const lines = language === "diff" ? text.split("\n") : [];
  if (language === "diff") return <div className="trace-code trace-code--diff"><div className="trace-code__label">补丁</div><pre><code>{lines.map((line, index) => <span key={index} className={line.startsWith("+") && !line.startsWith("+++") ? "trace-diff-add" : line.startsWith("-") && !line.startsWith("---") ? "trace-diff-remove" : /^(@@|\*\*\*|diff --git)/.test(line) ? "trace-diff-header" : undefined}>{line}{index < lines.length - 1 ? "\n" : ""}</span>)}</code></pre></div>;
  return <div className="trace-code app-markdown-code">{language ? <div className="trace-code__label">{language === "bash" ? "Shell" : language.toUpperCase()}</div> : null}<pre>{highlighted ? <code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted.html }} /> : <code>{text}</code>}</pre></div>;
}
function shortValue(value: unknown): string {
  if (Array.isArray(value)) return `${value.length} 项`;
  if (value !== null && typeof value === "object") return `${Object.keys(value).length} 个字段`;
  return String(value);
}
function StructuredBranch({ value, name }: { value: unknown; name: string }) {
  const [expanded, setExpanded] = useState(false);
  return <details className="trace-json-branch" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}><summary>{name}<span>{shortValue(value)}</span></summary>{expanded ? <StructuredData value={value} /> : null}</details>;
}
function FieldValue({ value, name }: { value: unknown; name: string }) {
  if (value !== null && typeof value === "object") return <StructuredBranch value={value} name={Array.isArray(value) ? "数组" : "对象"} />;
  if (value === null || typeof value === "boolean" || typeof value === "number") return <code className={`trace-json-scalar trace-json-scalar--${value === null ? "null" : typeof value}`}>{String(value)}</code>;
  if (typeof value === "string" && /^(command|cmd|patch|diff)$/.test(name)) return <TraceContent value={value} mode={/patch|diff/.test(name) ? "diff" : "bash"} />;
  if (typeof value === "string" && (value.includes("\n") || /^(text|prompt|instructions|description|system|result)$/.test(name))) return <TraceContent value={value} mode="auto" />;
  return <span className="trace-json-string">{String(value)}</span>;
}
function StructuredData({ value }: { value: unknown }) {
  const [limit, setLimit] = useState(30);
  const entries = Array.isArray(value) ? value.map((item, index) => [String(index + 1), item] as const) : Object.entries(value as Record<string, unknown>);
  return <div className="trace-json">
    {Array.isArray(value) ? <div className="trace-json-array">{entries.slice(0, limit).map(([index, item]) => {
      const object = item !== null && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : null;
      const name = object && typeof object.name === "string" ? object.name : `第 ${index} 项`;
      return <div key={index} className="trace-json-array__item">{object ? <StructuredBranch value={item} name={name} /> : <FieldValue value={item} name={index} />}</div>;
    })}</div> : <dl className="trace-json-fields">{entries.slice(0, limit).map(([key, item]) => <div key={key}><dt>{key}</dt><dd><FieldValue value={item} name={key} /></dd></div>)}</dl>}
    {!entries.length ? <code className="trace-json-empty">{Array.isArray(value) ? "[]" : "{}"}</code> : null}
    {entries.length > limit ? <button type="button" className="trace-content-more" onClick={() => setLimit(limit => limit + 30)}>继续展示 {Math.min(30, entries.length - limit)} 项（共 {entries.length} 项）</button> : null}
  </div>;
}
export const TraceContent = memo(function TraceContent({ value, mode = "auto", language }: { value: unknown; mode?: TraceContentMode; language?: string }) {
  const content = useMemo(() => language && mode !== "raw" ? { kind: "code" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "", language, metadata: undefined } : formatTraceContent(value, mode), [value, mode, language]);
  return <div className={`trace-content trace-content--${content.kind}`}>
    {content.kind === "markdown" ? <div className="trace-content__prose app-markdown"><MarkdownBody source={content.text} /></div> : content.kind === "json" ? <StructuredData value={content.value} /> : <CodeContent text={content.text} language={content.language} />}
    {content.metadata ? <StructuredBranch name="文本附加字段" value={content.metadata} /> : null}
  </div>;
});
