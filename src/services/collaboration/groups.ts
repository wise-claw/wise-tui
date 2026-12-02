import { invoke } from "@tauri-apps/api/core";
import type {
  CollabAgentGroup,
  CollabBindingOverride,
  CollabGroupMessage,
  CollabGroupOrgMode,
} from "../../types/collaboration";

export const listCollabGroups = (includeArchived = false) => invoke<CollabAgentGroup[]>("collab_list_groups", { includeArchived });
export const createCollabGroup = (input: {
  name: string;
  description?: string;
  avatarColor?: string;
  orgMode?: CollabGroupOrgMode;
  leadAgentId?: string | null;
  templatePresetId?: string | null;
  pinned?: boolean;
  pinOrder?: number;
  projectId?: string | null;
  repositoryId?: number | null;
  agentIds: string[];
  requestId?: string;
  scope?: Partial<CollabBindingOverride>;
}) => invoke<CollabAgentGroup>("collab_create_group", { input });
export const listCollabGroupMessages = (groupId: string, after = 0) =>
  invoke<CollabGroupMessage[]>("collab_group_messages", { groupId, after });
export const sendCollabGroupMessage = (input: { groupId: string; requestId: string; content: string; mentions: string[]; mode?: "discuss" | "execute" }) =>
  invoke<{ id: string; replayed: boolean }>("collab_send_group_message", { input });
export const controlCollabGroup = (groupId: string, paused: boolean) =>
  invoke<CollabAgentGroup>("collab_control_group", { groupId, paused });
export const setCollabGroupMember = (groupId: string, agentId: string, present: boolean) =>
  invoke<CollabAgentGroup>("collab_set_group_member", { groupId, agentId, present });

export function groupMemberState(group: CollabAgentGroup, member: CollabAgentGroup["members"][number]): string {
  if (group.archivedAt) return "已归档";
  if (group.status === "paused") return "已暂停";
  if (member.status === "disabled" || member.status === "archived") return "已停用";
  if (member.blockReasons?.length) return "配置待完善";
  switch (member.taskState) {
    case "running": return "处理中";
    case "ready": case "waiting_dependencies": return "等待执行";
    case "failed": return "执行失败";
    case "checking": return "验证中";
    case "waiting_change": return "等待修正";
    default: return "保活待命";
  }
}

export const getCollabGroupHistory = (groupId: string, opts: { after?: number; before?: number; limit?: number } = {}) =>
  invoke<import("../../types/collaboration").CollabGroupHistoryPage>("collab_group_history", { groupId, after: opts.after ?? null, before: opts.before ?? null, limit: opts.limit ?? 50 });
export const updateCollabGroup = (input: {
  groupId: string;
  expectedRowVersion: number;
  name: string;
  scope: CollabBindingOverride;
  maxAutoTurns: number;
  description?: string;
  avatarColor?: string;
  orgMode?: CollabGroupOrgMode;
  updateLead?: boolean;
  leadAgentId?: string | null;
  pinned?: boolean;
  pinOrder?: number;
  updateWorkspace?: boolean;
  projectId?: string | null;
  repositoryId?: number | null;
}) => invoke<CollabAgentGroup>("collab_update_group", { input });
export const archiveCollabGroup = (groupId: string) => invoke<CollabAgentGroup>("collab_archive_group", { groupId });
export const clearCollabGroupMessages = (groupId: string) =>
  invoke<CollabAgentGroup>("collab_clear_group_messages", { groupId });
export const controlCollabGroupTask = (groupId: string, taskId: string, cancel = false) =>
  invoke<CollabAgentGroup>("collab_control_group_task", { groupId, taskId, cancel });
export const materializeCollabAttemptMcp = (attemptId: string, fencingToken: number) =>
  invoke<string | null>("collab_materialize_mcp", { attemptId, fencingToken });

/** Merge cursor pages and status refreshes without dropping old history or duplicating rows. */
export function mergeCollabGroupMessages(current: CollabGroupMessage[], incoming: CollabGroupMessage[]): CollabGroupMessage[] {
  const byId = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence);
}

export const GROUP_RUN_LABELS: Record<string, string> = {
  ready: "等待执行", running: "处理中", succeeded: "已完成", failed: "执行失败", cancelled: "已取消",
  checking: "验证中", waiting_dependencies: "等待依赖", waiting_change: "等待修正",
};

/** A member thread keeps its replies and the messages addressed to it, including group broadcasts. */
export function collabMemberConversationMessages(messages: readonly CollabGroupMessage[], agentId: string | null): readonly CollabGroupMessage[] {
  if (!agentId) return messages;
  const relatedIds = new Set(messages.filter((message) => message.senderAgentId === agentId)
    .flatMap((message) => [message.replyToId, message.rootMessageId]).filter(Boolean));
  return messages.filter((message) => message.senderAgentId === agentId || message.mentions.includes(agentId)
    || relatedIds.has(message.id) || !message.senderAgentId && message.mentions.length === 0);
}
