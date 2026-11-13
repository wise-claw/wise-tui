import { getAppSettingJson, setAppSettingJson } from "../../services/appSettingsStore";
import { normalizeRepositoryPathKey } from "../../utils/repositoryMainSessionBinding";

export const WISE_GIT_COMMIT_MESSAGE_HISTORY_KEY_PREFIX = "wise.git.commitMessageHistory.v1";
export const MAX_COMMIT_MESSAGE_HISTORY = 50;

export function commitMessageHistoryKey(repositoryPath: string): string {
  return `${WISE_GIT_COMMIT_MESSAGE_HISTORY_KEY_PREFIX}:${normalizeRepositoryPathKey(repositoryPath)}`;
}

export function normalizeCommitMessageHistory(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const message = item.trim();
    if (!message || seen.has(message)) continue;
    seen.add(message);
    out.push(message);
    if (out.length >= MAX_COMMIT_MESSAGE_HISTORY) break;
  }
  return out;
}

export async function loadCommitMessageHistory(repositoryPath: string): Promise<string[]> {
  if (!normalizeRepositoryPathKey(repositoryPath)) return [];
  const raw = await getAppSettingJson<unknown>(commitMessageHistoryKey(repositoryPath));
  return normalizeCommitMessageHistory(raw);
}

export function prependCommitMessageHistory(history: string[], message: string): string[] {
  const trimmed = message.trim();
  if (!trimmed) return history;
  return [trimmed, ...history.filter((item) => item !== trimmed)].slice(0, MAX_COMMIT_MESSAGE_HISTORY);
}

export async function recordCommitMessage(
  repositoryPath: string,
  message: string,
  currentHistory?: string[],
): Promise<string[]> {
  const trimmed = message.trim();
  if (!trimmed || !normalizeRepositoryPathKey(repositoryPath)) return currentHistory ?? [];
  const base = currentHistory ?? (await loadCommitMessageHistory(repositoryPath));
  const next = prependCommitMessageHistory(base, trimmed);
  await setAppSettingJson(commitMessageHistoryKey(repositoryPath), next);
  return next;
}

export async function seedCommitMessageHistory(
  repositoryPath: string,
  messages: string[],
): Promise<string[]> {
  if (!normalizeRepositoryPathKey(repositoryPath)) return [];
  const incoming = normalizeCommitMessageHistory(messages);
  if (incoming.length === 0) return [];
  const existing = await loadCommitMessageHistory(repositoryPath);
  const next = normalizeCommitMessageHistory([...existing, ...incoming]);
  await setAppSettingJson(commitMessageHistoryKey(repositoryPath), next);
  return next;
}

export interface CommitMessageHistoryNavigation {
  message: string;
  index: number;
  savedDraft: string | null;
}

export function navigateCommitMessageHistory(
  direction: "up" | "down",
  currentMessage: string,
  currentIndex: number,
  history: string[],
  savedDraft = "",
): CommitMessageHistoryNavigation {
  if (direction === "up") {
    if (history.length === 0) {
      return { message: currentMessage, index: -1, savedDraft: null };
    }
    const index = currentIndex === -1 ? 0 : Math.min(currentIndex + 1, history.length - 1);
    return {
      message: history[index]!,
      index,
      savedDraft: currentIndex === -1 ? currentMessage : null,
    };
  }

  if (currentIndex === -1) {
    return { message: currentMessage, index: -1, savedDraft: null };
  }
  if (currentIndex === 0) {
    return { message: savedDraft, index: -1, savedDraft: null };
  }
  return { message: history[currentIndex - 1]!, index: currentIndex - 1, savedDraft: null };
}

export function commitMessageArrowShortcut(
  event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "isComposing">,
): "up" | "down" | null {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return null;
  return event.key === "ArrowUp" ? "up" : event.key === "ArrowDown" ? "down" : null;
}
