/**
 * Splits leading step-by-step tool-calling narration paragraphs from an agent's
 * final answer so team chat messages stay clean and scannable (including legacy
 * messages saved before `collabOriginalReply` stripped pre-tool narration).
 */

const EN_LEADING_NARRATION_RE =
  /^(?:i['’]ll|i will|let me|now let me|now i['’]ll|now i will|first[, ]+(?:i['’]ll|let me)|next[, ]+(?:i['’]ll|let me)|found (?:it|the)\b|i['’]m (?:the|going to)\b|i have what i need\b|membership confirmed\b|provisioning succeeded\b|good[,—–-]|great[,—–-]|ok(?:ay)?[,—–-])/i;

const EN_INLINE_ACTION_RE =
  /(?:^|[.!?—–-]\s+)(?:let me|i['’]ll|i will|now let me|now i['’]ll)\s+(?:explore|check|inspect|look|find|read|verify|run|create|build|track|test|search|list|fetch|open|review|confirm|update|edit|write|do a final check|see|get)\b/i;

const ZH_LEADING_NARRATION_RE =
  /^(?:让我先?|我先|接下来我(?:来|先)?|现在我(?:来|先)?|先(?:查看|检查|看看|确认|探索|定位|读取|搜一下)|已找到|找到了|已确认[，。])/;

function isProcessNarrationParagraph(paragraph: string): boolean {
  const trimmed = paragraph.trim();
  if (!trimmed || trimmed.length > 260) return false;
  // Never treat multi-line blocks, headings, lists, quotes, tables, or code fences as narration.
  if (trimmed.includes("\n")) return false;
  if (/^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|```|~~~|\|)/.test(trimmed)) return false;
  return (
    EN_LEADING_NARRATION_RE.test(trimmed) ||
    EN_INLINE_ACTION_RE.test(trimmed) ||
    ZH_LEADING_NARRATION_RE.test(trimmed)
  );
}

export interface SplitTeamMessageResult {
  processSteps: string[];
  mainContent: string;
}

export function splitLeadingProcessNarration(content: string): SplitTeamMessageResult {
  const normalized = content.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return { processSteps: [], mainContent: content };
  }

  const paragraphs = normalized.split(/\n{2,}/);
  if (paragraphs.length < 3) {
    return { processSteps: [], mainContent: content };
  }

  let cut = 0;
  while (cut < paragraphs.length - 1 && isProcessNarrationParagraph(paragraphs[cut]!)) {
    cut += 1;
  }

  // Require at least 2 consecutive narration lines so normal opening sentences are never folded.
  if (cut < 2) {
    return { processSteps: [], mainContent: content };
  }

  const mainContent = paragraphs.slice(cut).join("\n\n").trim();
  if (!mainContent) {
    return { processSteps: [], mainContent: content };
  }

  return {
    processSteps: paragraphs.slice(0, cut).map((p) => p.trim()),
    mainContent,
  };
}
