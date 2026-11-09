import { useSyncExternalStore } from "react";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { ClaudeSession } from "../types";
import {
  isCompactNoticeSystemText,
  isSystemMessageDisplayNoiseText,
  isToolOnlyUserMessage,
  userMessagePlainTextForDisplay,
} from "../utils/claudeChatMessageDisplay";
import {
  getClaudeSessionsSnapshot,
  subscribeClaudeSessionStatusChanges,
} from "./claudeSessionsLiveStore";

const STORAGE_KEY = "wise.sessionExecutionErrorLog.v1";
const MAX_RECORDS = 200;
const MAX_DISMISSED = 500;

export interface SessionExecutionErrorRecord {
  /** 一个会话只保留一条记录（重复报错更新为最新一次）。 */
  id: string;
  sessionId: string;
  claudeSessionId: string | null;
  sessionTitle: string;
  repositoryName: string;
  repositoryPath: string;
  engine: SessionExecutionEngine;
  errorText: string;
  occurredAt: number;
  messageCount: number;
}

interface PersistedState {
  version: 1;
  records: SessionExecutionErrorRecord[];
  /** 用户删除过的「会话 + 错误文本」，用于重启后不再重复回填同一条陈旧报错。 */
  dismissed: string[];
}

const ERROR_TEXT_LIKE = /错误|失败|异常|超时|拒绝|中断|error|failed|failure|timeout|expired|unauthorized|forbidden/i;

let records: SessionExecutionErrorRecord[] = [];
let dismissedKeys = new Set<string>();
let captureStarted = false;
const listeners = new Set<() => void>();

function canUseStorage(): boolean {
  return typeof localStorage !== "undefined";
}

function dismissKey(sessionId: string, errorText: string): string {
  return `${sessionId}\u0000${errorText}`;
}

function isRecord(value: unknown): value is SessionExecutionErrorRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<SessionExecutionErrorRecord>;
  return (
    typeof record.id === "string" &&
    typeof record.sessionId === "string" &&
    typeof record.sessionTitle === "string" &&
    typeof record.errorText === "string" &&
    record.errorText.trim().length > 0 &&
    typeof record.occurredAt === "number"
  );
}

function loadState(): void {
  if (!canUseStorage()) return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    records = Array.isArray(parsed.records) ? parsed.records.filter(isRecord).slice(0, MAX_RECORDS) : [];
    dismissedKeys = new Set(
      Array.isArray(parsed.dismissed)
        ? parsed.dismissed.filter((key): key is string => typeof key === "string").slice(-MAX_DISMISSED)
        : [],
    );
  } catch {
    records = [];
    dismissedKeys = new Set();
  }
}

loadState();

function persist(): void {
  if (!canUseStorage()) return;
  try {
    const state: PersistedState = {
      version: 1,
      records,
      dismissed: [...dismissedKeys].slice(-MAX_DISMISSED),
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* 存储不可用时仍保留本次运行内的记录 */
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

function normalizePreview(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function resolveSessionTitle(session: ClaudeSession): string {
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const message = session.messages[i]!;
    if (message.role !== "user" || isToolOnlyUserMessage(message)) continue;
    const text = normalizePreview(userMessagePlainTextForDisplay(message));
    if (text) return text.length > 120 ? `${text.slice(0, 120)}…` : text;
  }
  const preview = normalizePreview(session.diskPreview ?? "");
  return preview ? (preview.length > 120 ? `${preview.slice(0, 120)}…` : preview) : "新会话";
}

function readableMessageText(session: ClaudeSession, index: number): string {
  const message = session.messages[index]!;
  if (message.role === "user") return "";
  const fromParts = message.role === "assistant"
    ? message.parts
        ?.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
    : "";
  const text = normalizePreview(fromParts?.trim() || message.content || "");
  if (!text) return "";
  if (isSystemMessageDisplayNoiseText(text) || isCompactNoticeSystemText(text)) return "";
  return text;
}

export function resolveSessionErrorText(session: ClaudeSession): string {
  let fallback = "";
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const text = readableMessageText(session, i);
    if (!text) continue;
    // 部分引擎（如 OpenCode ACP）把错误文本写在 assistant 消息里，不能只看 system。
    if (ERROR_TEXT_LIKE.test(text)) return text;
    if (!fallback) fallback = text;
  }
  return fallback;
}

function recordSessionError(
  session: ClaudeSession,
  options: { occurredAt?: number; respectDismissed?: boolean } = {},
): void {
  const errorText = resolveSessionErrorText(session);
  // 没有可展示的错误消息时不进入记录列表。
  if (!errorText) return;
  const key = dismissKey(session.id, errorText);
  if (options.respectDismissed && dismissedKeys.has(key)) return;

  const occurredAt = options.occurredAt ?? Date.now();
  const next: SessionExecutionErrorRecord = {
    id: session.id,
    sessionId: session.id,
    claudeSessionId: session.claudeSessionId ?? null,
    sessionTitle: resolveSessionTitle(session),
    repositoryName: session.repositoryName ?? "",
    repositoryPath: session.repositoryPath ?? "",
    engine: session.executionEngine ?? "claude",
    errorText,
    occurredAt,
    messageCount: session.messages.length,
  };
  records = [next, ...records.filter((record) => record.sessionId !== session.id)]
    .sort((a, b) => b.occurredAt - a.occurredAt)
    .slice(0, MAX_RECORDS);
  dismissedKeys.delete(key);
  persist();
  emit();
}

/** 启动全局采集：状态提交同步记录 error 会话，并回填启动时已处于 error 的会话。 */
export function startSessionExecutionErrorLogCapture(): () => void {
  if (captureStarted) return () => {};
  captureStarted = true;
  loadState();
  emit();

  for (const session of getClaudeSessionsSnapshot()) {
    if (session.status !== "error") continue;
    recordSessionError(session, {
      occurredAt: session.turnTiming?.completedAt ?? Date.now(),
      respectDismissed: true,
    });
  }

  const unsubscribe = subscribeClaudeSessionStatusChanges((previous, next) => {
    for (const session of next) {
      if (session.status !== "error") continue;
      const previousStatus = previous.get(session.id)?.status;
      if (previousStatus === "error") continue;
      // 会话短暂离开快照（转录 hydrate / 关闭重开）再以 error 回来不是新一轮报错，
      // 按回填处理并尊重用户已删除的记录；只有真正从非 error 状态转入才重新记录。
      recordSessionError(session, { respectDismissed: previousStatus === undefined });
    }
  });

  return () => {
    unsubscribe();
    captureStarted = false;
  };
}

export function removeSessionExecutionErrorRecords(ids: readonly string[]): void {
  if (ids.length === 0) return;
  const removing = new Set(ids);
  const removed = records.filter((record) => removing.has(record.id));
  if (removed.length === 0) return;
  for (const record of removed) dismissedKeys.add(dismissKey(record.sessionId, record.errorText));
  dismissedKeys = new Set([...dismissedKeys].slice(-MAX_DISMISSED));
  records = records.filter((record) => !removing.has(record.id));
  persist();
  emit();
}

export function clearSessionExecutionErrorRecords(): void {
  if (records.length === 0) return;
  removeSessionExecutionErrorRecords(records.map((record) => record.id));
}

export function getSessionExecutionErrorRecords(): SessionExecutionErrorRecord[] {
  return records;
}

function subscribe(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

export function useSessionExecutionErrorRecords(): SessionExecutionErrorRecord[] {
  return useSyncExternalStore(
    subscribe,
    () => records,
    () => records,
  );
}

/** 供测试重置模块级状态。 */
export function resetSessionExecutionErrorLogForTests(): void {
  captureStarted = false;
  records = [];
  dismissedKeys = new Set();
  listeners.clear();
  if (canUseStorage()) {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }
}
