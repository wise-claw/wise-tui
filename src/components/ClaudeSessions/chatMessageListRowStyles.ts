import type { ChatMessageListRow } from "../../utils/claudeChatMessageListRows";

export function chatMessageListRowClassName(
  row: ChatMessageListRow,
  index: number,
  options?: { pinUserMessages?: boolean },
): string {
  const parts = ["app-claude-messages-virtual-row"];
  const mergedWithPrevious = row.kind === "message" && row.mergedWithPrevious;
  if (index > 0 && row.kind !== "thinking-hint" && !mergedWithPrevious) {
    parts.push("app-claude-messages-virtual-row--group-start");
  }
  if (row.kind === "message" && row.mergedWithPrevious) {
    parts.push("app-claude-messages-virtual-row--merged");
  }
  if (row.kind === "message" && row.streamingThisBubble) {
    parts.push("app-claude-messages-virtual-row--streaming");
  }
  if (
    options?.pinUserMessages !== false &&
    row.kind === "message" &&
    row.msg.role === "user" &&
    !row.toolUser &&
    !row.mergedWithPrevious
  ) {
    parts.push("app-claude-messages-virtual-row--user-sticky");
  }
  if (row.kind === "files-changed-summary") {
    parts.push("app-claude-messages-virtual-row--files-changed");
  }
  if (
    row.kind === "message" &&
    row.msg.role === "system" &&
    typeof row.msg.content === "string" &&
    /^用时 \d/.test(row.msg.content)
  ) {
    parts.push("app-claude-messages-virtual-row--turn-duration");
  }
  return parts.join(" ");
}
