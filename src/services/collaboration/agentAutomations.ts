import { invoke } from "@tauri-apps/api/core";
import type { WebhookBridgeInfo } from "../../types/collaboration";

export type AgentAutomationTriggerKind = "interval" | "cron" | "event" | "webhook";

export interface AgentAutomationLastRun {
  requirementId: string | null;
  threadId?: string | null;
  error: string | null;
  createdAt: number;
}

export interface AgentAutomation {
  id: string;
  name: string;
  agentId: string;
  prompt: string;
  triggerKind: AgentAutomationTriggerKind;
  intervalMinutes: number;
  scheduleExpr: string;
  eventName: string;
  webhookToken?: string | null;
  skillId?: string | null;
  isolateThread: boolean;
  enabled: boolean;
  nextRunAt: number;
  revision: number;
  lastRun: AgentAutomationLastRun | null;
}

export interface AgentAutomationRunRecord {
  id: string;
  automationId: string;
  triggerKey: string;
  requirementId: string | null;
  threadId: string | null;
  error: string | null;
  createdAt: number;
}

export const listAgentAutomations = () => invoke<AgentAutomation[]>("collab_list_agent_automations");
export const saveAgentAutomation = (input: AgentAutomation) => invoke<AgentAutomation>("collab_save_agent_automation", { input });
export const deleteAgentAutomation = (automationId: string) => invoke<void>("collab_delete_agent_automation", { automationId });
export const runAgentAutomation = (automationId: string, requestId: string) =>
  invoke<string | null>("collab_run_agent_automation", { automationId, requestId });
export const listAgentAutomationRuns = (automationId: string, limit = 20) =>
  invoke<AgentAutomationRunRecord[]>("collab_list_agent_automation_runs", { automationId, limit });
export const rotateAgentAutomationWebhook = (automationId: string) =>
  invoke<AgentAutomation>("collab_rotate_agent_automation_webhook", { automationId });
export const getWebhookBridgeInfo = () => invoke<WebhookBridgeInfo>("collab_webhook_bridge_info");
/** Channel integrations must reuse eventId when redelivering the same event. */
export const emitAgentEvent = (eventId: string, name: string, payload: unknown) =>
  invoke<void>("collab_emit_agent_event", { eventId, name, payload });
