import type { ClaudeSession } from "../types";
import type { CollabAgentGroup } from "../types/collaboration";
export interface GroupExecutionOwner { groupId: string; agentId: string }
const MAX_GROUP_EXECUTION_OWNERS = 2_048;
const owners = new Map<string, GroupExecutionOwner>();
/** Recover ownership for older persisted tabs from durable group run records. */
export function registerGroupExecutionSessions(groups: readonly CollabAgentGroup[]): boolean {
  let changed = false;
  for (const group of groups) for (const member of group.members) {
    for (const id of [...(member.executionSessionIds ?? []), member.sessionId].filter((id): id is string => Boolean(id))) {
      const previous = owners.get(id);
      if (previous?.groupId === group.id && previous.agentId === member.agentId) {
        owners.delete(id);
        owners.set(id, previous);
        continue;
      }
      owners.delete(id);
      owners.set(id, { groupId: group.id, agentId: member.agentId });
      changed = true;
    }
  }
  while (owners.size > MAX_GROUP_EXECUTION_OWNERS) {
    const oldest = owners.keys().next().value;
    if (oldest === undefined) break;
    owners.delete(oldest);
  }
  return changed;
}
export function groupExecutionOwner(session: ClaudeSession): GroupExecutionOwner | undefined {
  return session.groupExecution ?? owners.get(session.id) ?? (session.claudeSessionId ? owners.get(session.claudeSessionId) : undefined);
}
export function attachGroupExecutionOwner(session: ClaudeSession): ClaudeSession {
  const owner = groupExecutionOwner(session);
  return !owner || session.isSide && session.groupExecution === owner ? session : { ...session, isSide: true, groupExecution: owner };
}
