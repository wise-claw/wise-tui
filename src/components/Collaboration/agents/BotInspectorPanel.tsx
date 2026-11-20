import { Badge, Button, Tabs } from "antd";
import {
  BookOutlined,
  CloseOutlined,
  DatabaseOutlined,
  FolderOutlined,
  SafetyOutlined,
  ScheduleOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import type {
  BotApproval,
  BotLocalSkill,
  CollabAgentProfile,
  CollabAgentSummary,
} from "../../../types/collaboration";
import type { AgentAutomation } from "../../../services/collaboration/agentAutomations";
import type { buildRoutinePresetFromSkill } from "../../../services/collaboration/botTeachSkill";
import { GlobalAgentAutomations } from "../automation/GlobalAgentAutomations";
import { CollabAgentMemoryPanel } from "./CollabAgentMemoryPanel";
import { BotFilesPanel } from "./BotFilesPanel";
import { BotSkillsTeachPanel } from "./BotSkillsTeachPanel";
import { BotApprovalsPanel } from "./BotApprovalsPanel";
import { BotTeamPanel } from "./BotTeamPanel";

export type BotInspectorTab = "files" | "routines" | "skills" | "memory" | "approvals" | "team";

interface Props {
  activeTab: BotInspectorTab;
  onTabChange: (tab: BotInspectorTab) => void;
  onClose: () => void;
  agent: CollabAgentProfile | null;
  agentId: string;
  workspacePath: string | null;
  refreshKey?: number;
  approvals: BotApproval[];
  canTeachFromThread: boolean;
  routinePresetDraft: Partial<AgentAutomation> | null;
  onRoutinePresetConsumed: () => void;
  onOpenThread: (threadId: string) => void;
  onCiteWorkspacePath: (relativePath: string) => void;
  onTeachFromThread: () => void;
  onCreateBlankSkill: () => void;
  onEditSkill: (skill: BotLocalSkill) => void;
  onConvertSkillToRoutine: (preset: ReturnType<typeof buildRoutinePresetFromSkill>) => void;
  onDelegateToPeer: (peer: CollabAgentSummary) => void;
  onChanged: () => void;
}

export function BotInspectorPanel({
  activeTab,
  onTabChange,
  onClose,
  agent,
  agentId,
  workspacePath,
  refreshKey = 0,
  approvals,
  canTeachFromThread,
  routinePresetDraft,
  onRoutinePresetConsumed,
  onOpenThread,
  onCiteWorkspacePath,
  onTeachFromThread,
  onCreateBlankSkill,
  onEditSkill,
  onConvertSkillToRoutine,
  onDelegateToPeer,
  onChanged,
}: Props) {
  const pendingApprovalCount = approvals.filter((a) => a.status === "pending").length;

  return (
    <aside className="bot-inspector-panel" aria-label="智能体工作台检查器">
      <div className="bot-inspector-panel__header">
        <strong>智能体工作区</strong>
        <Button type="text" size="small" icon={<CloseOutlined />} aria-label="收起工作区面板" onClick={onClose} />
      </div>
      <Tabs
        className="bot-inspector-panel__tabs"
        size="small"
        activeKey={activeTab}
        onChange={(k) => onTabChange(k as BotInspectorTab)}
        items={[
          {
            key: "files",
            label: (
              <span>
                <FolderOutlined /> 文件
              </span>
            ),
            children: (
              <BotFilesPanel
                agentId={agentId}
                workspacePath={workspacePath}
                refreshKey={refreshKey}
                onCitePath={onCiteWorkspacePath}
              />
            ),
          },
          {
            key: "routines",
            label: (
              <span>
                <ScheduleOutlined /> 自动化
              </span>
            ),
            children: (
              <div className="bot-inspector-section">
                <GlobalAgentAutomations
                  agentId={agentId}
                  presetDraft={routinePresetDraft}
                  onPresetConsumed={onRoutinePresetConsumed}
                  onOpenThread={onOpenThread}
                />
              </div>
            ),
          },
          {
            key: "skills",
            label: (
              <span>
                <BookOutlined /> 技能
              </span>
            ),
            children: (
              <BotSkillsTeachPanel
                agentId={agentId}
                mountedSkills={agent?.draft.skillBindings ?? []}
                refreshKey={refreshKey}
                canTeachFromThread={canTeachFromThread}
                onTeachFromThread={onTeachFromThread}
                onCreateBlankSkill={onCreateBlankSkill}
                onEditSkill={onEditSkill}
                onConvertSkillToRoutine={onConvertSkillToRoutine}
              />
            ),
          },
          {
            key: "memory",
            label: (
              <span>
                <DatabaseOutlined /> 记忆
              </span>
            ),
            children: (
              <div className="bot-inspector-section">
                <CollabAgentMemoryPanel agentId={agentId} projects={[]} repositories={[]} />
              </div>
            ),
          },
          {
            key: "approvals",
            label: (
              <span>
                <SafetyOutlined /> 审批
                {pendingApprovalCount > 0 && (
                  <Badge count={pendingApprovalCount} size="small" style={{ marginInlineStart: 4 }} />
                )}
              </span>
            ),
            children: (
              <BotApprovalsPanel
                agent={agent}
                approvals={approvals}
                onChanged={onChanged}
                onOpenThread={onOpenThread}
              />
            ),
          },
          {
            key: "team",
            label: (
              <span>
                <TeamOutlined /> 协作
              </span>
            ),
            children: (
              <BotTeamPanel
                agentId={agentId}
                refreshKey={refreshKey}
                onDelegateToPeer={onDelegateToPeer}
              />
            ),
          },
        ]}
      />
    </aside>
  );
}
