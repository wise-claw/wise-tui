import type { ClaudeSpawnCliExtras } from "../services/claudeSpawnExtras";

/**
 * 协作执行会话 → 智能体 spawn 配置。
 * 存在条目时 spawn 使用智能体配置替代 Cockpit 助手层，保证仓库智能体的规则/MCP/工具范围独立生效。
 */
export type CollabSessionBinding =
  | {
      kind: "attempt";
      attemptId: string;
      fencingToken: number;
      requirementId: string;
      taskId: string;
      groupId?: string;
      extras: ClaudeSpawnCliExtras;
    }
  | {
      /** 讨论模式只读会话：以智能体身份回答，不关联需求。 */
      kind: "discussion";
      agentId: string;
      originSessionId: string;
      extras: ClaudeSpawnCliExtras;
    };

const bindings = new Map<string, CollabSessionBinding>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

export function registerCollabSessionBinding(sessionId: string, binding: CollabSessionBinding): void {
  bindings.set(resolveCollabSessionId(sessionId), binding);
  emit();
}

export function releaseCollabSessionBinding(sessionId: string): void {
  if (bindings.delete(resolveCollabSessionId(sessionId))) emit();
}

export function getCollabSessionBinding(sessionId: string): CollabSessionBinding | null {
  return bindings.get(resolveCollabSessionId(sessionId)) ?? null;
}

export function getCollabSessionSpawnExtras(sessionId: string): ClaudeSpawnCliExtras | null {
  return bindings.get(resolveCollabSessionId(sessionId))?.extras ?? null;
}

export function listCollabSessionBindings(): [string, CollabSessionBinding][] {
  return [...bindings.entries()];
}

export function subscribeCollabSessionBindings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Native engines may replace a temporary tab id with their durable session id during first spawn.
const sessionAliases = new Map<string, string>();
export function resolveCollabSessionId(sessionId: string): string {
  let current = sessionId;
  const seen = new Set<string>();
  while (sessionAliases.has(current) && !seen.has(current)) {
    seen.add(current);
    current = sessionAliases.get(current)!;
  }
  return current;
}
export function migrateCollabSessionBindings(fromId: string, toId: string): void {
  if (!fromId || !toId || fromId === toId) return;
  const from = resolveCollabSessionId(fromId);
  const to = resolveCollabSessionId(toId);
  if (from === to) return;
  sessionAliases.set(fromId, to);
  sessionAliases.set(from, to);
  const binding = bindings.get(from);
  if (binding) { bindings.delete(from); bindings.set(to, binding); emit(); }
}

export function pruneCollabSessionSpawnStore(liveSessionIds: ReadonlySet<string>): boolean {
  let bindingsChanged = false;
  for (const sessionId of [...bindings.keys()]) {
    if (!liveSessionIds.has(sessionId)) {
      bindings.delete(sessionId);
      bindingsChanged = true;
    }
  }
  let aliasesChanged = false;
  for (const aliasId of [...sessionAliases.keys()]) {
    const resolved = resolveCollabSessionId(aliasId);
    if (!liveSessionIds.has(aliasId) && !liveSessionIds.has(resolved) && !bindings.has(resolved)) {
      sessionAliases.delete(aliasId);
      aliasesChanged = true;
    }
  }
  if (bindingsChanged) emit();
  return bindingsChanged || aliasesChanged;
}
