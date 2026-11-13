import type { PendingExecutionTask } from "../types";
import { readPendingTaskQueue, writePendingTaskQueue } from "./pendingTaskQueueStore";

/**
 * 供不持有队列 UI 的入口（如 HUD 窗）把消息追加进某会话的待执行队列。
 *
 * 前台有 ClaudeChat 挂载时走它注册的 addTask，写入仍由该 hook 串行落盘，
 * 避免与组件内的 persist 快照互相覆盖；无 owner 时直接追加磁盘队列，
 * 由 backgroundPendingTaskQueueFlush 在会话空闲后接管派发。
 */

type PendingTaskDraft = Omit<PendingExecutionTask, "id" | "createdAt">;
type PendingTaskEnqueueHandler = (task: PendingTaskDraft) => PendingExecutionTask;

type PendingTaskQueueStorage = {
  read: typeof readPendingTaskQueue;
  write: typeof writePendingTaskQueue;
};

const defaultStorage: PendingTaskQueueStorage = {
  read: readPendingTaskQueue,
  write: writePendingTaskQueue,
};

let storage: PendingTaskQueueStorage = defaultStorage;

const handlersBySessionId = new Map<string, PendingTaskEnqueueHandler[]>();
const writeChainBySessionId = new Map<string, Promise<boolean>>();

/** 登记前台队列的入队能力；同一会话多窗格时后注册者优先，卸载只摘除自己。 */
export function registerPendingTaskQueueEnqueueHandler(
  sessionId: string,
  handler: PendingTaskEnqueueHandler,
): () => void {
  const id = sessionId.trim();
  if (!id) return () => {};
  const handlers = handlersBySessionId.get(id) ?? [];
  handlers.push(handler);
  handlersBySessionId.set(id, handlers);
  return () => {
    const current = handlersBySessionId.get(id);
    if (!current) return;
    const index = current.lastIndexOf(handler);
    if (index >= 0) current.splice(index, 1);
    if (current.length === 0) handlersBySessionId.delete(id);
  };
}

function createPendingTaskRow(draft: PendingTaskDraft): PendingExecutionTask {
  return {
    ...draft,
    id: `ptq_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
    createdAt: Date.now(),
  };
}

async function appendStoredPendingTask(
  sessionId: string,
  repositoryPath: string,
  row: PendingExecutionTask,
): Promise<boolean> {
  const previous = writeChainBySessionId.get(sessionId) ?? Promise.resolve(true);
  const attempt = previous.then(async () => {
    const tasks = await storage.read(sessionId, repositoryPath);
    return storage.write(sessionId, repositoryPath, [...tasks, row]);
  });
  const settled = attempt.catch(() => false);
  writeChainBySessionId.set(sessionId, settled);
  const ok = await settled;
  if (writeChainBySessionId.get(sessionId) === settled) {
    writeChainBySessionId.delete(sessionId);
  }
  return ok;
}

export async function enqueuePendingTaskExternally(input: {
  sessionId: string;
  repositoryPath: string;
  task: PendingTaskDraft;
}): Promise<PendingExecutionTask | null> {
  const sessionId = input.sessionId.trim();
  if (!sessionId) return null;
  const handlers = handlersBySessionId.get(sessionId);
  const handler = handlers?.[handlers.length - 1];
  if (handler) return handler(input.task);
  const row = createPendingTaskRow(input.task);
  const ok = await appendStoredPendingTask(sessionId, input.repositoryPath, row);
  return ok ? row : null;
}

/** @internal test helper */
export function resetPendingTaskQueueExternalEnqueueForTests(): void {
  handlersBySessionId.clear();
  writeChainBySessionId.clear();
  storage = defaultStorage;
}

/** @internal test helper：注入内存队列，避免与其它测试争用同一存储模块 mock。 */
export function setPendingTaskQueueExternalEnqueueStorageForTests(
  next: PendingTaskQueueStorage | null,
): void {
  storage = next ?? defaultStorage;
}
