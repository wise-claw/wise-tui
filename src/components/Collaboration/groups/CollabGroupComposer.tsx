import { useMemo } from "react";
import { Select } from "antd";
import { ComposerRegion } from "../../ClaudeChatInput/composer-region";
import type { ClaudeSession, Repository } from "../../../types";
import type { CollabAgentGroup } from "../../../types/collaboration";

const noop = () => {};
/** Reuses the standard conversation editor; models and runtime policies belong to each member. */
export function CollabGroupComposer({ group, repository, mode, onModeChange, onSend, disabled, insertRequest, targetMember, placeholder }: {
  targetMember?: CollabAgentGroup["members"][number] | null;
  group: CollabAgentGroup;
  repository?: Repository;
  mode: "execute" | "discuss";
  onModeChange: (mode: "execute" | "discuss") => void;
  onSend: (content: string) => Promise<void>;
  disabled: boolean;
  insertRequest: { id: number; text: string } | null;
  placeholder?: string;
}) {
  const session = useMemo<ClaudeSession>(() => ({
    id: `group:${group.id}${targetMember ? `:member:${targetMember.agentId}` : ""}`, claudeSessionId: null,
    repositoryPath: repository?.path ?? "", repositoryName: repository?.name ?? group.name,
    model: "default", status: "idle", messages: [], createdAt: 0, pendingPrompt: "",
  }), [group.id, group.name, repository?.path, repository?.name, targetMember?.agentId]);
  return <ComposerRegion session={session} repositoryId={group.repositoryId} draftBucketKey={session.id}
    onExecute={() => { throw new Error("群消息应通过群组派发"); }} onSessionModelChange={noop} onCancel={noop}
    todos={[]} questionRequest={null} permissionRequest={null} followupItems={[]} revertItems={[]}
    respondQuestionAt={noop} dismissQuestionAt={noop} onRespondToPermission={noop} onSendFollowup={noop} onRestoreRevert={noop}
    employeeMentions={[...group.members.map((member) => ({ id: member.agentId, name: member.name })), { id: "all", name: "所有人" }]}
    conversationTarget={{ onSend, disabled, insertRequest, placeholder: placeholder ?? (targetMember ? `发送给 ${targetMember.name}，支持文件引用；Enter 发送` : undefined), footer: <Select size="small" variant="borderless" popupMatchSelectWidth={false} aria-label="群消息模式" value={mode}
      options={[{ value: "execute", label: "协作" }, { value: "discuss", label: "讨论" }]} onChange={onModeChange} /> }} />;
}
