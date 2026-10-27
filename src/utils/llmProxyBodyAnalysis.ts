/** Parse only complete JSON; a truncated preview must never be repaired into evidence. */
export function parseLlmRequestBody(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

export interface CapturedSseEvent { type: string; data: unknown }
export interface CapturedSseAnalysis { events: CapturedSseEvent[]; incomplete: boolean }

/** Only dispatch SSE frames terminated by a blank line, matching the event-stream protocol. */
export function parseCapturedSse(raw: string): CapturedSseAnalysis | null {
  if (!/(?:^|\n)(?:event|data):/.test(raw)) return null;
  const normalized = raw.replace(/\r\n/g, "\n");
  const frames = normalized.split(/\n\n/);
  const remainder = frames.pop() ?? "";
  const events: CapturedSseEvent[] = [];
  for (const frame of frames) {
    const lines = frame.split("\n");
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data) continue;
    const type = lines.find((line) => line.startsWith("event:"))?.slice(6).trim() || "message";
    let value: unknown = data;
    try { value = JSON.parse(data); } catch { /* Keep non-JSON event data exactly as observed. */ }
    events.push({ type, data: value });
  }
  return { events, incomplete: remainder.trim().length > 0 };
}
