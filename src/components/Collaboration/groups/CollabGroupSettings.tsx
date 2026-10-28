import { useEffect, useState } from "react";
import { Alert, Collapse, Input, InputNumber, Modal, Space, Typography } from "antd";
import type { Repository } from "../../../types";
import type { CollabAgentGroup, CollabBindingOverride } from "../../../types/collaboration";
import { CollabAgentSkillsPanel } from "../agents/CollabAgentSkillsPanel";

export const emptyGroupScope = (): CollabBindingOverride => ({ agentsMd: null, knowledgeRefs: [], skillsEnable: [], skillsDisable: [], mcpsEnable: [], mcpsDisable: [] });

export function CollabGroupScopeFields({ scope, onChange, repositories }: { scope: CollabBindingOverride; onChange: (scope: CollabBindingOverride) => void; repositories: Repository[] }) {
  return <>
    <Input.TextArea aria-label="群组工作规则" rows={3} placeholder="所有群成员共同遵守的工作规则" value={scope.agentsMd ?? ""} onChange={(e) => onChange({ ...scope, agentsMd: e.target.value })} />
    <div style={{ overflowX: "auto" }}><div style={{ minWidth: 660 }}>
      <CollabAgentSkillsPanel skills={scope.skillsEnable} mcps={scope.mcpsEnable} repositories={repositories}
        onSkillsChange={(skillsEnable) => onChange({ ...scope, skillsEnable })} onMcpsChange={(mcpsEnable) => onChange({ ...scope, mcpsEnable })} />
    </div></div>
  </>;
}

export function CollabGroupSettings({ group, repositories, busy, onClose, onSave }: {
  group: CollabAgentGroup | null; repositories: Repository[]; busy: boolean; onClose: () => void;
  onSave: (input: { groupId: string; expectedRowVersion: number; name: string; scope: CollabBindingOverride; maxAutoTurns: number }) => Promise<void>;
}) {
  const [draft, setDraft] = useState<CollabAgentGroup | null>(null);
  // Keep the version the user started editing; incoming polling must not silently overwrite their changes.
  useEffect(() => { setDraft(group ? structuredClone(group) : null); }, [group?.id]);
  return <Modal title="群组设置" open={group != null} onCancel={onClose} confirmLoading={busy} okText="保存设置"
    width="min(860px, calc(100vw - 32px))" onOk={() => { if (draft) void onSave({ groupId: draft.id, expectedRowVersion: draft.rowVersion, name: draft.name, scope: draft.scope, maxAutoTurns: draft.maxAutoTurns }); }}>
    {draft && <Space orientation="vertical" style={{ width: "100%" }} size="middle">
      <Alert type="info" title="共享能力修改后，正在运行的旧尝试会停止，待办使用新配置继续。聊天历史保留。" />
      <Input aria-label="修改群组名称" value={draft.name} maxLength={100} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
      <Space wrap><Typography.Text>每轮自动唤醒上限</Typography.Text><InputNumber aria-label="自动唤醒上限" min={32} max={128} value={draft.maxAutoTurns} onChange={(v) => setDraft({ ...draft, maxAutoTurns: v ?? 32 })} /></Space>
      <Collapse defaultActiveKey={["scope"]} items={[{ key: "scope", label: "共享指令、技能与 MCP", children:
        <CollabGroupScopeFields scope={draft.scope} onChange={(scope) => setDraft({ ...draft, scope })} repositories={repositories.filter((r) => r.id === draft.repositoryId)} /> }]} />
    </Space>}
  </Modal>;
}
