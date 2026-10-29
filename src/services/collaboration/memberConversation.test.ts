import { expect, test } from "bun:test";
import { collabMemberConversationMessages } from "./groups";
import type { CollabGroupMessage } from "../../types/collaboration";
const row = (id: string, senderAgentId: string | null, mentions: string[] = [], replyToId?: string): CollabGroupMessage => ({ id, senderAgentId, mentions, sequence: Number(id), content: id, createdAt: 1, replyToId });
test("member conversation keeps replies, broadcasts and targeted context without other members' replies", () => {
  const messages = [row("1", null), row("2", null, ["frontend"]), row("3", "frontend", [], "2"), row("4", "backend"), row("5", null, ["backend"]), row("6", "backend", ["frontend"])];
  expect(collabMemberConversationMessages(messages, "frontend").map((m) => m.id)).toEqual(["1", "2", "3", "6"]);
  expect(collabMemberConversationMessages(messages, null)).toBe(messages);
});
test("a reply retains its parent message even when resolved recipient metadata is absent", () => {
  const messages = [row("1", null, ["legacy"]), row("2", "frontend", [], "1")];
  expect(collabMemberConversationMessages(messages, "frontend").map((m) => m.id)).toEqual(["1", "2"]);
});
