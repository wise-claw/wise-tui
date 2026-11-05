import { useSyncExternalStore } from "react";

export interface GroupActionRequest { kind: "members" | "settings"; sequence: number }
let actionSequence = 0;
interface GroupNavigation {
  globalAgentId: string | null;
  agentProjectContext?: string | null;
  /** Present for a repository-scoped agent selected under a specific repository. */
  agentRepositoryId?: number | null;
  actionRequest?: GroupActionRequest | null;
  groupId: string | null;
  memberAgentId: string | null;
  createRepositoryId: number | null;
}
const CLOSED: GroupNavigation = { globalAgentId: null, groupId: null, memberAgentId: null, createRepositoryId: null };
let state = CLOSED;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function update(next: GroupNavigation) { state = next; listeners.forEach((listener) => listener()); }
export const openRepositoryGroup = (groupId: string) => update({ globalAgentId: null, groupId, memberAgentId: null, createRepositoryId: null });
export const openRepositoryGroupMember = (groupId: string, memberAgentId: string) => update({ globalAgentId: null, groupId, memberAgentId, createRepositoryId: null });
export const openRepositoryGroupAction = (groupId: string, kind: GroupActionRequest["kind"]) => update({ globalAgentId: null, groupId, memberAgentId: null, createRepositoryId: null, actionRequest: { kind, sequence: ++actionSequence } });
export const closeRepositoryGroupIfSelected = (groupId: string) => { if (state.groupId === groupId) update(CLOSED); };
export const createRepositoryGroup = (repositoryId: number) => update({ ...CLOSED, createRepositoryId: repositoryId });
export const closeRepositoryGroup = () => update(CLOSED);
export const cancelRepositoryGroupCreate = () => update({ ...state, createRepositoryId: null });
export const getGroupNavigationSnapshot = () => state;
export const useGroupNavigation = () => useSyncExternalStore(subscribe, getGroupNavigationSnapshot, () => CLOSED);

export const openGlobalAgent = (agentId: string, agentProjectContext?: string | null) => update({ ...CLOSED, globalAgentId: agentId, agentProjectContext });

/** Open a bound agent in its repository context. */
export const openRepositoryAgent = (agentId: string, repositoryId: number, agentProjectContext?: string | null) =>
  update({ ...CLOSED, globalAgentId: agentId, agentRepositoryId: repositoryId, agentProjectContext });
