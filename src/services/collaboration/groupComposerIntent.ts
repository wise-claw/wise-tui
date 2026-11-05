import { decideCollabComposerIntent, DEFAULT_COLLAB_COMPOSER_SELECTION } from "./composerIntent";
import type { CollabRecipientAgent } from "./recipients";
import type { CollabDispatchMode } from "../../types/collaboration";

/** An explicit global directory mention takes precedence over the focused group member. */
export function decideGroupComposerIntent(text: string, mode: CollabDispatchMode,
  agents: readonly CollabRecipientAgent[], memberIds: readonly string[], focusedAgentId: string | null) {
  const decision = decideCollabComposerIntent({ text,
    selection: { ...DEFAULT_COLLAB_COMPOSER_SELECTION, mode }, agents, sessionRequirements: [] });
  if (decision.kind === "error") return decision;
  if (decision.kind === "dispatch") {
    return { ...decision, kind: memberIds.includes(decision.agentId) ? "group" as const : "direct" as const };
  }
  return { kind: "group" as const, body: text, agentId: focusedAgentId };
}
