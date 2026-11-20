import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { SessionConversationTaskItem } from "../types";

export interface ExecutionEnvironmentDispatchRecord {
  batchId: string;
  anchorSessionId: string;
  repositoryPath: string;
  executionEngine: SessionExecutionEngine;
  createdAt: number;
  /** 批次级摘要（items 为空时用于列表展示） */
  previewText?: string;
  sessionCount?: number;
  items: ExecutionEnvironmentDispatchItem[];
}

export interface ExecutionEnvironmentDispatchItem {
  key: string;
  batchId: string;
  anchorSessionId: string;
  workerSessionId: string;
  label: string;
  previewText: string;
  batchIndex: number;
  sessionCount: number;
  updatedAt: number;
  /** 后台 PTY 脚本终端 workspaceId（assistant-script 用 repoPath） */
  workspaceId?: string;
  /** 后台 PTY 脚本终端 id */
  terminalId?: string;
  /** 后台 PTY 脚本 cwd */
  cwd?: string;
  /** 后台 PTY 脚本子进程 pid */
  pid?: number;
  /** 后台 PTY 脚本是否已退出（exit code） */
  exitCode?: number;
  /** 后台 PTY 脚本是否已被用户手动 kill */
  killedByUser?: boolean;
  /** 后台 PTY 脚本 stdout/stderr 拼接（terminal-output 事件累积） */
  terminalOutput?: string;
}

type Listener = () => void;
const listeners = new Set<Listener>();

/** batchId → record */
const recordsByBatch = new Map<string, ExecutionEnvironmentDispatchRecord>();
/** anchorSessionId → batchIds（新批次在前） */
const batchIdsByAnchor = new Map<string, string[]>();

const MAX_BATCHES_PER_ANCHOR = 40;
const MAX_ITEMS_PER_BATCH = 12;

/**
 * rehydrate / 持久化在找不到真实 worker 时写入的占位 workerSessionId 前缀。
 * 真实 worker 的 workerSessionId 是 session id，不会以此前缀开头。
 */
const REHYDRATED_PLACEHOLDER_WORKER_ID_PREFIX = "rehydrated:";

function isRehydratedPlaceholderWorkerId(workerSessionId: string): boolean {
  return workerSessionId.startsWith(REHYDRATED_PLACEHOLDER_WORKER_ID_PREFIX);
}

/** 带 terminalId + workspaceId 的 dispatch item 表示后台 PTY 脚本，不是 Claude 执行环境 worker。 */
export function isBackgroundScriptDispatchItem(
  item: Pick<ExecutionEnvironmentDispatchItem, "terminalId" | "workspaceId">,
): boolean {
  return Boolean(item.terminalId?.trim() && item.workspaceId?.trim());
}

/**
 * 同一批次出现真实 worker item 后移除 `rehydrated:` 占位 item。
 * 占位是 worker 未匹配时的兜底；真实 item 到位后若不清除占位，
 * 二者 workerSessionId 不同不会被 `mergeDispatchItems` 合并，
 * 会导致运行面板同一派发批次渲染两行（真实 + 占位）。
 */
function pruneRehydratedPlaceholders(
  items: readonly ExecutionEnvironmentDispatchItem[],
): ExecutionEnvironmentDispatchItem[] {
  const hasReal = items.some((item) => !isRehydratedPlaceholderWorkerId(item.workerSessionId));
  if (!hasReal) return [...items];
  return items.filter((item) => !isRehydratedPlaceholderWorkerId(item.workerSessionId));
}

const EMPTY_ANCHOR_SNAPSHOT: ExecutionEnvironmentDispatchRecord[] = [];

/** anchorSessionId → 稳定快照（仅 digest 变化时替换引用，供 useSyncExternalStore） */
const anchorSnapshotById = new Map<
  string,
  { digest: string; snapshot: ExecutionEnvironmentDispatchRecord[] }
>();

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

function listRecordsForAnchorUncached(anchorSessionId: string): ExecutionEnvironmentDispatchRecord[] {
  const ids = batchIdsByAnchor.get(anchorSessionId.trim()) ?? [];
  return ids
    .map((id) => recordsByBatch.get(id))
    .filter((row): row is ExecutionEnvironmentDispatchRecord => Boolean(row));
}

function digestAnchorRecords(records: readonly ExecutionEnvironmentDispatchRecord[]): string {
  const parts: string[] = [];
  for (const batch of records) {
    parts.push(batch.batchId);
    parts.push(batch.executionEngine);
    parts.push(String(batch.createdAt));
    parts.push(batch.repositoryPath);
    for (const item of batch.items) {
      parts.push(
        [
          item.key,
          item.workerSessionId,
          item.label,
          item.previewText,
          String(item.batchIndex),
          String(item.sessionCount),
          String(item.updatedAt),
          item.workspaceId ?? "",
          item.terminalId ?? "",
          item.cwd ?? "",
          String(item.pid ?? 0),
          item.exitCode == null ? "" : String(item.exitCode),
          item.killedByUser ? "1" : "",
        ].join("|"),
      );
    }
  }
  return parts.join("\n");
}

function refreshAnchorSnapshot(anchorSessionId: string): boolean {
  const id = anchorSessionId.trim();
  if (!id) return false;
  const next = listRecordsForAnchorUncached(id);
  const prev = anchorSnapshotById.get(id);
  if (next.length === 0) {
    anchorSnapshotById.delete(id);
    return prev != null;
  }
  const digest = digestAnchorRecords(next);
  if (prev?.digest === digest) {
    return false;
  }
  anchorSnapshotById.set(id, { digest, snapshot: next });
  return true;
}

function publishAnchor(anchorSessionId: string): void {
  if (refreshAnchorSnapshot(anchorSessionId)) {
    notify();
  }
}

/** 更新 anchor 批次索引并淘汰被 slice 裁掉的 record，避免 recordsByBatch / anchorSnapshotById 无界增长。 */
function setAnchorBatchIds(anchorSessionId: string, batchIds: readonly string[]): void {
  const anchor = anchorSessionId.trim();
  if (!anchor) return;
  const prevIds = batchIdsByAnchor.get(anchor) ?? [];
  const trimmed = batchIds.slice(0, MAX_BATCHES_PER_ANCHOR);
  const keep = new Set(trimmed);
  for (const id of prevIds) {
    if (keep.has(id)) continue;
    const record = recordsByBatch.get(id);
    if (record?.anchorSessionId.trim() === anchor) {
      recordsByBatch.delete(id);
    }
  }
  if (trimmed.length === 0) {
    batchIdsByAnchor.delete(anchor);
    anchorSnapshotById.delete(anchor);
    return;
  }
  batchIdsByAnchor.set(anchor, trimmed);
  for (const [snapshotAnchorId] of anchorSnapshotById) {
    if (!batchIdsByAnchor.has(snapshotAnchorId)) {
      anchorSnapshotById.delete(snapshotAnchorId);
    }
  }
}

export function subscribeExecutionEnvironmentDispatches(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** useSyncExternalStore 用：返回与 digest 绑定的稳定数组引用 */
export function getExecutionEnvironmentDispatchesSnapshotForAnchor(
  anchorSessionId: string | null | undefined,
): ExecutionEnvironmentDispatchRecord[] {
  const id = anchorSessionId?.trim() ?? "";
  if (!id || !batchIdsByAnchor.has(id)) return EMPTY_ANCHOR_SNAPSHOT;
  const cached = anchorSnapshotById.get(id);
  if (cached) return cached.snapshot;
  refreshAnchorSnapshot(id);
  return anchorSnapshotById.get(id)?.snapshot ?? EMPTY_ANCHOR_SNAPSHOT;
}

export function pruneExecutionEnvironmentDispatches(
  liveSessionIds: ReadonlySet<string>,
): boolean {
  let changed = false;
  for (const [anchorId, batchIds] of [...batchIdsByAnchor.entries()]) {
    if (liveSessionIds.has(anchorId)) continue;
    const hasLiveItem = batchIds.some((batchId) => {
      const record = recordsByBatch.get(batchId);
      return Boolean(
        record?.items.some(
          (item) =>
            liveSessionIds.has(item.workerSessionId) ||
            (isBackgroundScriptDispatchItem(item) &&
              item.exitCode == null &&
              !item.killedByUser),
        ),
      );
    });
    if (hasLiveItem) continue;
    for (const batchId of batchIds) {
      recordsByBatch.delete(batchId);
    }
    batchIdsByAnchor.delete(anchorId);
    anchorSnapshotById.delete(anchorId);
    changed = true;
  }
  for (const anchorId of [...anchorSnapshotById.keys()]) {
    if (!batchIdsByAnchor.has(anchorId)) {
      anchorSnapshotById.delete(anchorId);
    }
  }
  if (changed) notify();
  return changed;
}

export function getExecutionEnvironmentDispatchesSnapshot(): ExecutionEnvironmentDispatchRecord[] {
  return [...recordsByBatch.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/** @deprecated 优先使用 getExecutionEnvironmentDispatchesSnapshotForAnchor */
export function getExecutionEnvironmentDispatchesForAnchor(
  anchorSessionId: string,
): ExecutionEnvironmentDispatchRecord[] {
  return getExecutionEnvironmentDispatchesSnapshotForAnchor(anchorSessionId);
}

export function upsertExecutionEnvironmentDispatchItem(
  item: Omit<ExecutionEnvironmentDispatchItem, "key" | "updatedAt"> & { updatedAt?: number },
): void {
  const batchId = item.batchId.trim();
  const anchorSessionId = item.anchorSessionId.trim();
  if (!batchId || !anchorSessionId) return;

  let record = recordsByBatch.get(batchId);
  if (!record) {
    record = {
      batchId,
      anchorSessionId,
      repositoryPath: "",
      executionEngine: "claude",
      createdAt: Date.now(),
      items: [],
    };
    recordsByBatch.set(batchId, record);
    const prev = batchIdsByAnchor.get(anchorSessionId) ?? [];
    setAnchorBatchIds(anchorSessionId, [batchId, ...prev.filter((id) => id !== batchId)]);
  }

  const key = `exec-env:${batchId}:${item.workerSessionId}`;
  const row: ExecutionEnvironmentDispatchItem = {
    ...item,
    key,
    updatedAt: item.updatedAt ?? Date.now(),
  };
  const idx = record.items.findIndex((r) => r.workerSessionId === item.workerSessionId);
  if (idx >= 0) {
    record.items[idx] = { ...record.items[idx]!, ...row };
  } else {
    record.items = [...record.items, row].slice(-MAX_ITEMS_PER_BATCH);
  }
  record.items = pruneRehydratedPlaceholders(record.items);
  publishAnchor(anchorSessionId);
}

export function mergeExecutionEnvironmentDispatchesForAnchor(
  anchorSessionId: string,
  records: readonly ExecutionEnvironmentDispatchRecord[],
): void {
  const anchor = anchorSessionId.trim();
  if (!anchor) return;

  for (const record of records) {
    if (record.anchorSessionId.trim() !== anchor) continue;
    const batchId = record.batchId.trim();
    if (!batchId) continue;

    const existing = recordsByBatch.get(batchId);
    const mergedItems = mergeDispatchItems(existing?.items ?? [], record.items);
    recordsByBatch.set(batchId, {
      batchId,
      anchorSessionId: anchor,
      repositoryPath: record.repositoryPath.trim() || existing?.repositoryPath || "",
      executionEngine: record.executionEngine,
      createdAt: record.createdAt > 0 ? record.createdAt : (existing?.createdAt ?? Date.now()),
      previewText: record.previewText?.trim() || existing?.previewText,
      sessionCount: record.sessionCount ?? existing?.sessionCount,
      items: mergedItems,
    });

    const prevIds = batchIdsByAnchor.get(anchor) ?? [];
    if (!prevIds.includes(batchId)) {
      setAnchorBatchIds(anchor, [batchId, ...prevIds.filter((id) => id !== batchId)]);
    }
  }

  publishAnchor(anchor);
}

function mergeDispatchItems(
  existing: readonly ExecutionEnvironmentDispatchItem[],
  incoming: readonly ExecutionEnvironmentDispatchItem[],
): ExecutionEnvironmentDispatchItem[] {
  const byWorker = new Map<string, ExecutionEnvironmentDispatchItem>();
  for (const item of existing) {
    byWorker.set(item.workerSessionId, item);
  }
  for (const item of incoming) {
    const prev = byWorker.get(item.workerSessionId);
    if (!prev || item.updatedAt >= prev.updatedAt) {
      byWorker.set(item.workerSessionId, item);
    }
  }
  return pruneRehydratedPlaceholders([...byWorker.values()]);
}

export function replaceExecutionEnvironmentDispatchesForAnchor(
  anchorSessionId: string,
  records: readonly ExecutionEnvironmentDispatchRecord[],
): void {
  const anchor = anchorSessionId.trim();
  if (!anchor) return;

  const prevIds = batchIdsByAnchor.get(anchor) ?? [];
  for (const batchId of prevIds) {
    recordsByBatch.delete(batchId);
  }
  batchIdsByAnchor.delete(anchor);
  anchorSnapshotById.delete(anchor);

  const nextIds: string[] = [];
  for (const record of records) {
    if (record.anchorSessionId.trim() !== anchor) continue;
    const batchId = record.batchId.trim();
    if (!batchId) continue;
    recordsByBatch.set(batchId, {
      ...record,
      anchorSessionId: anchor,
      items: pruneRehydratedPlaceholders(record.items),
    });
    nextIds.push(batchId);
  }
  setAnchorBatchIds(anchor, nextIds);
  publishAnchor(anchor);
}

export function registerExecutionEnvironmentBatch(input: {
  batchId: string;
  anchorSessionId: string;
  repositoryPath: string;
  executionEngine: SessionExecutionEngine;
  sessionCount: number;
  previewText: string;
  createdAt?: number;
}): void {
  const batchId = input.batchId.trim();
  const anchorSessionId = input.anchorSessionId.trim();
  if (!batchId || !anchorSessionId) return;
  const existing = recordsByBatch.get(batchId);
  if (existing) {
    existing.repositoryPath = input.repositoryPath.trim() || existing.repositoryPath;
    existing.executionEngine = input.executionEngine;
    if (input.previewText?.trim()) {
      existing.previewText = input.previewText.trim();
    }
    if (input.sessionCount > 0) {
      existing.sessionCount = input.sessionCount;
    }
    publishAnchor(anchorSessionId);
    return;
  }
  recordsByBatch.set(batchId, {
    batchId,
    anchorSessionId,
    repositoryPath: input.repositoryPath.trim(),
    executionEngine: input.executionEngine,
    createdAt: input.createdAt ?? Date.now(),
    previewText: input.previewText?.trim() || undefined,
    sessionCount: input.sessionCount > 0 ? input.sessionCount : undefined,
    items: [],
  });
  const prev = batchIdsByAnchor.get(anchorSessionId) ?? [];
  setAnchorBatchIds(anchorSessionId, [batchId, ...prev.filter((id) => id !== batchId)]);
  publishAnchor(anchorSessionId);
}

/**
 * 把 dispatch item 标为已退出。`workerSessionId` 即对应 assistant-script:<id>:<ts>
 * 或其它 worker 终端 id；用 `exitCode`/`killedByUser` 标记结局，更新 `previewText`
 * 与 `updatedAt`，触发 anchor snapshot 重算。找不到 batch/item 时静默返回。
 */
export function markExecutionEnvironmentDispatchItemExited(input: {
  workerSessionId: string;
  exitCode?: number;
  killedByUser?: boolean;
  exitMessage?: string;
  terminalOutput?: string;
}): void {
  const workerId = input.workerSessionId.trim();
  if (!workerId) return;
  let touched: string | null = null;
  for (const record of recordsByBatch.values()) {
    const idx = record.items.findIndex((it) => it.workerSessionId === workerId);
    if (idx < 0) continue;
    const prev = record.items[idx]!;
    const isBackgroundScript = isBackgroundScriptDispatchItem(prev);
    const capturedOutput = input.terminalOutput?.trim() || prev.terminalOutput?.trim();
    const nextPreview = isBackgroundScript
      ? capturedOutput || prev.previewText
      : input.exitMessage?.trim() ||
        (input.killedByUser
          ? "已手动结束"
          : input.exitCode == null
            ? prev.previewText
            : input.exitCode === 0
              ? "已完成"
              : `已退出（code ${input.exitCode}）`);
    record.items = record.items.map((it, i) =>
      i === idx
        ? {
            ...it,
            exitCode: input.exitCode ?? it.exitCode,
            killedByUser: input.killedByUser ?? it.killedByUser,
            previewText: nextPreview,
            terminalOutput: capturedOutput || it.terminalOutput,
            updatedAt: Date.now(),
          }
        : it,
    );
    touched = record.anchorSessionId;
    break;
  }
  if (touched) publishAnchor(touched);
}

/**
 * 移除一条 dispatch item（不再在运行面板展示）。用于已退出且超过窗口的条目，
 * 或用户手动 kill 后希望立即清理的 ghost 行。
 */
export function removeExecutionEnvironmentDispatchItem(input: {
  workerSessionId: string;
}): void {
  const workerId = input.workerSessionId.trim();
  if (!workerId) return;
  let touched: string | null = null;
  for (const record of recordsByBatch.values()) {
    const idx = record.items.findIndex((it) => it.workerSessionId === workerId);
    if (idx < 0) continue;
    record.items = record.items.filter((_, i) => i !== idx);
    touched = record.anchorSessionId;
    break;
  }
  if (touched) publishAnchor(touched);
}

export function sessionStatusToConversationTaskStatus(
  status: import("../types").ClaudeSession["status"],
): SessionConversationTaskItem["status"] {
  if (status === "running" || status === "connecting") return "running";
  if (status === "error" || status === "cancelled") return "failed";
  return "completed";
}

export function resetExecutionEnvironmentDispatchStore(): void {
  recordsByBatch.clear();
  batchIdsByAnchor.clear();
  anchorSnapshotById.clear();
  notify();
}
