import type { WiseUiWorkbenchTarget } from "../constants/wiseUiNavigationEvents";

export interface WorkbenchNavigationIntent {
  id: number;
  workbench: WiseUiWorkbenchTarget;
  tab?: string;
  workflowId?: string;
  agentId?: string;
  action?: string;
  query?: Record<string, string>;
  createdAt: number;
}

type Listener = () => void;

let nextIntentId = 1;
const pendingByWorkbench = new Map<WiseUiWorkbenchTarget, WorkbenchNavigationIntent>();
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setWorkbenchNavigationIntent(
  input: Omit<WorkbenchNavigationIntent, "id" | "createdAt">,
): WorkbenchNavigationIntent {
  const intent: WorkbenchNavigationIntent = {
    ...input,
    id: nextIntentId++,
    createdAt: Date.now(),
  };
  pendingByWorkbench.set(input.workbench, intent);
  emit();
  return intent;
}

export function peekWorkbenchNavigationIntent(
  workbench: WiseUiWorkbenchTarget,
): WorkbenchNavigationIntent | null {
  return pendingByWorkbench.get(workbench) ?? null;
}

export function consumeWorkbenchNavigationIntent(
  workbench: WiseUiWorkbenchTarget,
  expectedId?: number,
): WorkbenchNavigationIntent | null {
  const existing = pendingByWorkbench.get(workbench) ?? null;
  if (!existing) return null;
  if (expectedId !== undefined && existing.id !== expectedId) {
    return null;
  }
  pendingByWorkbench.delete(workbench);
  emit();
  return existing;
}

export function subscribeWorkbenchNavigationIntent(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
