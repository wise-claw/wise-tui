import { invoke } from "@tauri-apps/api/core";

export interface AgentAutomation {
  id: string;
  name: string;
  agentId: string;
  prompt: string;
  triggerKind: "interval" | "event";
  intervalMinutes: number;
  eventName: string;
  enabled: boolean;
  nextRunAt: number;
  revision: number;
  lastRun: { requirementId: string | null; error: string | null; createdAt: number } | null;
}
export const listAgentAutomations = () => invoke<AgentAutomation[]>("collab_list_agent_automations");
export const saveAgentAutomation = (input: AgentAutomation) => invoke<AgentAutomation>("collab_save_agent_automation", { input });
export const deleteAgentAutomation = (automationId: string) => invoke<void>("collab_delete_agent_automation", { automationId });
export const runAgentAutomation = (automationId: string, requestId: string) => invoke<string | null>("collab_run_agent_automation", { automationId, requestId });
/** Channel integrations must reuse eventId when redelivering the same event. */
export const emitAgentEvent = (eventId: string, name: string, payload: unknown) => invoke<void>("collab_emit_agent_event", { eventId, name, payload });
