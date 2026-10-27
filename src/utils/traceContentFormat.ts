export type TraceContentMode = "auto" | "markdown" | "json" | "bash" | "diff" | "text" | "raw";
export interface FormattedTraceContent {
  kind: "markdown" | "json" | "code";
  text: string;
  value?: unknown;
  language?: string;
  metadata?: Record<string, unknown>;
}

/** Decode actual JSON layers, never globally replace literal shell/regex escapes. */
export function decodeTraceJson(value: unknown): unknown {
  let result = value;
  for (let depth = 0; depth < 4 && typeof result === "string"; depth++) {
    const text = result.trim();
    if (!/^[{[\"]/.test(text)) break;
    try { result = JSON.parse(text); } catch { break; }
  }
  return result;
}
export function formatTraceContent(value: unknown, mode: TraceContentMode = "auto"): FormattedTraceContent {
  const original = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "";
  if (["raw", "bash", "diff", "text"].includes(mode)) return { kind: "code", text: original, language: mode === "bash" || mode === "diff" ? mode : undefined };
  const decoded = decodeTraceJson(value);
  if (decoded !== null && typeof decoded === "object") {
    if (!Array.isArray(decoded)) {
      const object = decoded as Record<string, unknown>;
      if (typeof object.text === "string" && (object.type == null || ["text", "input_text", "output_text"].includes(String(object.type)))) {
        const metadata = Object.fromEntries(Object.entries(object).filter(([key]) => key !== "text" && key !== "type"));
        return { kind: "markdown", text: object.text, metadata: Object.keys(metadata).length ? metadata : undefined };
      }
    }
    return { kind: "json", text: JSON.stringify(decoded, null, 2), value: decoded, language: "json" };
  }
  const text = typeof decoded === "string" ? decoded : original;
  if (mode === "json") return { kind: "code", text, language: "json" };
  if (mode === "markdown") return { kind: "markdown", text };
  if (/^(?:diff --git |\*\*\* (?:Begin Patch|Update File:|Add File:|Delete File:)|--- a\/)/m.test(text)) return { kind: "code", text, language: "diff" };
  if (/^(?:export (?:async )?function|(?:async )?function)\s+[\w$]+\s*\(/m.test(text)) return { kind: "code", text, language: "typescript" };
  if (/^(?:#{1,6}\s|\s*[-*+]\s|\s*\d+\.\s|```|>\s)|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)|\|[^\n]+\|/m.test(text)) return { kind: "markdown", text };
  return { kind: "code", text };
}
