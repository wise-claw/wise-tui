import { invoke } from "@tauri-apps/api/core";
import type { ClaudeMessage, ClaudeSession } from "../types";
import { subscribeClaudeSessionStatusChanges } from "../stores/claudeSessionsLiveStore";
import {
  ensureSidebarSessionPreferencesLoaded,
  getSidebarSessionPreferenceSnapshot,
  sidebarSessionPreferenceKey,
  updateSidebarSessionPreference,
} from "../stores/sidebarSessionPreferencesStore";
import {
  isAssistantDisplayNoiseText,
  isDisplayNoiseUserMessageText,
  userMessagePlainTextForDisplay,
} from "../utils/claudeChatMessageDisplay";
import { isCodeReviewPromptHistorySession } from "../utils/codeReviewPromptSession";
import { extractImportantUserInputForDisplay } from "../utils/userMessageImportantInput";

const MAX_USER_EXCERPT_CHARS = 800;
const MAX_ASSISTANT_EXCERPT_CHARS = 500;

export interface SessionAutoTitlePayload {
  userText: string;
  assistantText?: string;
}

function isRunningStatus(status: ClaudeSession["status"] | undefined): boolean {
  return status === "running" || status === "connecting";
}

function isCompletedStatus(status: ClaudeSession["status"] | undefined): boolean {
  return status === "completed" || status === "idle";
}

function extractAssistantPlainText(msg: ClaudeMessage): string {
  const fromParts = msg.parts
    ?.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text.trim())
    .filter((text) => text && !isAssistantDisplayNoiseText(text))
    .join("\n\n");
  if (fromParts?.trim()) return fromParts.trim();
  const content = (msg.content ?? "").trim();
  if (!content || isAssistantDisplayNoiseText(content)) return "";
  return content;
}

function clipText(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  return normalized.length > maxChars ? normalized.slice(0, maxChars).trim() : normalized;
}

/** 从已完成首轮的会话中提取送往轻模型旁路的最小摘要上下文。 */
export function selectSessionAutoTitlePayload(
  session: Pick<ClaudeSession, "messages" | "isSide" | "diskPreview">,
): SessionAutoTitlePayload | null {
  if (session.isSide) return null;
  if (isCodeReviewPromptHistorySession(session)) return null;

  let firstUserText = "";
  let firstUserIndex = -1;
  for (let i = 0; i < session.messages.length; i += 1) {
    const msg = session.messages[i]!;
    if (msg.role !== "user") continue;
    const raw = userMessagePlainTextForDisplay(msg).trim();
    if (!raw || isDisplayNoiseUserMessageText(raw)) continue;
    const compact = extractImportantUserInputForDisplay(raw).compactText.trim();
    if (!compact) continue;
    firstUserText = compact;
    firstUserIndex = i;
    break;
  }
  if (!firstUserText) return null;

  let assistantText = "";
  for (let i = firstUserIndex + 1; i < session.messages.length; i += 1) {
    const msg = session.messages[i]!;
    if (msg.role !== "assistant") continue;
    const text = extractAssistantPlainText(msg);
    if (text) {
      assistantText = text;
      break;
    }
  }

  const userText = clipText(firstUserText, MAX_USER_EXCERPT_CHARS);
  if (!userText) return null;
  const clippedAssistant = assistantText ? clipText(assistantText, MAX_ASSISTANT_EXCERPT_CHARS) : "";
  return clippedAssistant
    ? { userText, assistantText: clippedAssistant }
    : { userText };
}

export type SessionAutoTitleGenerator = (
  payload: SessionAutoTitlePayload,
) => Promise<string | null>;

async function defaultGenerateSessionTitle(
  payload: SessionAutoTitlePayload,
): Promise<string | null> {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    return null;
  }
  const generated = await invoke<string | null>("generate_session_title", {
    args: payload,
  });
  const trimmed = typeof generated === "string" ? generated.trim() : "";
  return trimmed || null;
}

let startedUnsubscribe: (() => void) | null = null;

/**
 * 订阅会话完成事件，以异步轻模型旁路（单轮无状态 HTTP，不创建任何 CLI 会话）
 * 生成并持久化核心标题，失败或未配置 API Key 时静默回退到本地规则提取。
 */
export function subscribeSessionAutoTitleSidecar(options?: {
  generateTitle?: SessionAutoTitleGenerator;
  ensureLoaded?: () => Promise<void>;
  getPreference?: typeof getSidebarSessionPreferenceSnapshot;
  saveAutoTitle?: (key: string, autoTitle: string) => Promise<void>;
}): () => void {
  const generateTitle = options?.generateTitle ?? defaultGenerateSessionTitle;
  const ensureLoaded = options?.ensureLoaded ?? ensureSidebarSessionPreferencesLoaded;
  const getPreference = options?.getPreference ?? getSidebarSessionPreferenceSnapshot;
  const saveAutoTitle =
    options?.saveAutoTitle ??
    ((key: string, autoTitle: string) => updateSidebarSessionPreference(key, { autoTitle }));

  const attemptedKeys = new Set<string>();

  return subscribeClaudeSessionStatusChanges((previous, next) => {
    for (const session of next) {
      const prev = previous.get(session.id);
      if (!isRunningStatus(prev?.status) || !isCompletedStatus(session.status)) {
        continue;
      }
      const repositoryPath = session.repositoryPath?.trim();
      if (!repositoryPath) continue;
      const key = sidebarSessionPreferenceKey(repositoryPath, session);
      if (attemptedKeys.has(key)) continue;

      const payload = selectSessionAutoTitlePayload(session);
      if (!payload) continue;

      attemptedKeys.add(key);
      void (async () => {
        try {
          await ensureLoaded();
          const current = getPreference(key);
          if (current?.title || current?.autoTitle) return;

          const generated = await generateTitle(payload);
          const cleaned = generated?.trim();
          if (!cleaned) return;

          // 请求期间若用户已手动重命名，绝不覆盖。
          const latest = getPreference(key);
          if (latest?.title || latest?.autoTitle) return;

          await saveAutoTitle(key, cleaned);
        } catch {
          // 旁路标题生成为增强能力，失败时静默保持本地规则提取标题。
        }
      })();
    }
  });
}

export function startSessionAutoTitleSidecar(): () => void {
  if (startedUnsubscribe) return startedUnsubscribe;
  startedUnsubscribe = subscribeSessionAutoTitleSidecar();
  return startedUnsubscribe;
}
