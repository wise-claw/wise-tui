import { useSyncExternalStore } from "react";

export interface WiseWorkbenchPulse {
  enabledAgentCount: number;
  totalAgentCount: number;
  skillCount: number;
  mcpCount: number;
  workflowCount: number;
  publishedWorkflowCount: number;
  runningWorkflowCount: number;
  scheduledTaskCount: number;
  workflowBoundScheduleCount: number;
  agentAutomationCount: number;
  configuredChannelCount: number;
  connectedGatewayCount: number;
  webhookBridgeReady: boolean;
  worktreeReadyForReviewCount: number;
  worktreeActiveCount: number;
  incidentActiveCount: number;
  updatedAt: number;
}

const INITIAL_PULSE: WiseWorkbenchPulse = {
  enabledAgentCount: 0,
  totalAgentCount: 0,
  skillCount: 0,
  mcpCount: 0,
  workflowCount: 0,
  publishedWorkflowCount: 0,
  runningWorkflowCount: 0,
  scheduledTaskCount: 0,
  workflowBoundScheduleCount: 0,
  agentAutomationCount: 0,
  configuredChannelCount: 0,
  connectedGatewayCount: 0,
  webhookBridgeReady: false,
  worktreeReadyForReviewCount: 0,
  worktreeActiveCount: 0,
  incidentActiveCount: 0,
  updatedAt: 0,
};

let snapshot: WiseWorkbenchPulse = INITIAL_PULSE;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getWiseWorkbenchPulse(): WiseWorkbenchPulse {
  return snapshot;
}

export function subscribeWiseWorkbenchPulse(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function updateWiseWorkbenchPulse(
  patch: Partial<Omit<WiseWorkbenchPulse, "updatedAt">>,
): WiseWorkbenchPulse {
  let changed = false;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const typedKey = key as keyof Omit<WiseWorkbenchPulse, "updatedAt">;
    if (snapshot[typedKey] !== value) {
      changed = true;
      break;
    }
  }
  if (!changed) return snapshot;
  snapshot = {
    ...snapshot,
    ...patch,
    updatedAt: Date.now(),
  };
  emit();
  return snapshot;
}

export function resetWiseWorkbenchPulse(): void {
  snapshot = INITIAL_PULSE;
  emit();
}

export function useWiseWorkbenchPulse(): WiseWorkbenchPulse {
  return useSyncExternalStore(
    subscribeWiseWorkbenchPulse,
    getWiseWorkbenchPulse,
    getWiseWorkbenchPulse,
  );
}
