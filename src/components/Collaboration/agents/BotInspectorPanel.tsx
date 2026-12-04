import { useEffect, useRef, useState } from "react";
import { Badge, Button, Tabs, Tooltip } from "antd";
import {
  BookOutlined,
  CloseOutlined,
  DatabaseOutlined,
  FolderOutlined,
  GatewayOutlined,
  SafetyOutlined,
  ScheduleOutlined,
  TeamOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import type {
  BotApproval,
  BotBackgroundTask,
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
import { BotBackgroundTasksPanel } from "../../BotWorkbench/BotBackgroundTasksPanel";
import { BotChannelsPanel } from "../../BotWorkbench/BotChannelsPanel";

export type BotInspectorTab =
  | "tasks"
  | "files"
  | "routines"
  | "skills"
  | "memory"
  | "approvals"
  | "team"
  | "channels";

const INSPECTOR_WIDTH_KEY = "wise.botInspectorWidth";
const DEFAULT_INSPECTOR_WIDTH = 420;
const MIN_INSPECTOR_WIDTH = 340;

function readInitialInspectorWidth(): number {
  try {
    const raw = window.localStorage.getItem(INSPECTOR_WIDTH_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed >= MIN_INSPECTOR_WIDTH && parsed <= 960) {
      return parsed;
    }
  } catch {
    // ignore storage failures
  }
  return DEFAULT_INSPECTOR_WIDTH;
}

const TAB_TITLES: Record<BotInspectorTab, string> = {
  tasks: "后台任务与成果",
  files: "工作区文件",
  routines: "自动化 Routines",
  skills: "技能与教学",
  memory: "长期记忆",
  approvals: "人工审批队列",
  team: "多 Bot 协作",
  channels: "远程通道网关",
};

interface Props {
  activeTab: BotInspectorTab;
  onTabChange: (tab: BotInspectorTab) => void;
  onClose: () => void;
  agent: CollabAgentProfile | null;
  agentId: string;
  workspacePath: string | null;
  refreshKey?: number;
  approvals: BotApproval[];
  backgroundTasks?: BotBackgroundTask[];
  activeThreadId?: string | null;
  canTeachFromThread: boolean;
  routinePresetDraft: Partial<AgentAutomation> | null;
  onRoutinePresetConsumed: () => void;
  activeWorkspaceFilePath?: string | null;
  onOpenWorkspaceFile?: (relativePath: string) => void;
  onWorkspaceFileDeleted?: (relativePath: string) => void;
  onOpenThread: (threadId: string) => void;
  onCiteWorkspacePath: (relativePath: string) => void;
  onTeachFromThread: () => void;
  onCreateBlankSkill: () => void;
  onEditSkill: (skill: BotLocalSkill) => void;
  onConvertSkillToRoutine: (preset: ReturnType<typeof buildRoutinePresetFromSkill>) => void;
  onDelegateToPeer: (peer: CollabAgentSummary) => void;
  onOpenPeerBot?: (peerAgentId: string) => void;
  onDispatchBackgroundTask?: () => void;
  onInjectBackgroundFollowup?: (prompt: string) => void;
  onOpenChannelsWorkbench?: () => void;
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
  backgroundTasks,
  activeThreadId = null,
  canTeachFromThread,
  routinePresetDraft,
  onRoutinePresetConsumed,
  activeWorkspaceFilePath = null,
  onOpenWorkspaceFile,
  onWorkspaceFileDeleted,
  onOpenThread,
  onCiteWorkspacePath,
  onTeachFromThread,
  onCreateBlankSkill,
  onEditSkill,
  onConvertSkillToRoutine,
  onDelegateToPeer,
  onOpenPeerBot,
  onDispatchBackgroundTask,
  onInjectBackgroundFollowup,
  onOpenChannelsWorkbench,
  onChanged,
}: Props) {
  const [width, setWidth] = useState<number>(readInitialInspectorWidth);
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  useEffect(() => {
    if (!resizing) return;
    const onMove = (event: MouseEvent) => {
      if (!dragRef.current) return;
      const maxWidth = Math.max(MIN_INSPECTOR_WIDTH, Math.round(window.innerWidth * 0.68));
      const delta = dragRef.current.startX - event.clientX;
      const next = Math.min(maxWidth, Math.max(MIN_INSPECTOR_WIDTH, dragRef.current.startWidth + delta));
      setWidth(next);
    };
    const onUp = () => {
      setResizing(false);
      dragRef.current = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [resizing]);

  useEffect(() => {
    if (resizing) return;
    try {
      window.localStorage.setItem(INSPECTOR_WIDTH_KEY, String(width));
    } catch {
      // ignore storage failures
    }
  }, [resizing, width]);

  const pendingApprovalCount = approvals.filter((a) => a.status === "pending").length;
  const runningBgCount = (backgroundTasks ?? []).filter(
    (t) => t.status === "queued" || t.status === "running",
  ).length;

  const items = [
    ...(backgroundTasks !== undefined && onDispatchBackgroundTask
      ? [
          {
            key: "tasks",
            label: (
              <span>
                <ThunderboltOutlined /> 后台任务
                {runningBgCount > 0 && (
                  <Badge count={runningBgCount} size="small" color="var(--ant-color-primary)" style={{ marginInlineStart: 4 }} />
                )}
              </span>
            ),
            children: (
              <BotBackgroundTasksPanel
                tasks={backgroundTasks}
                activeThreadId={activeThreadId}
                onDispatchNew={onDispatchBackgroundTask}
                onRefresh={onChanged}
                onInjectFollowup={onInjectBackgroundFollowup}
              />
            ),
          },
        ]
      : []),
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
          activeFilePath={activeWorkspaceFilePath}
          onOpenFile={onOpenWorkspaceFile}
          onFileDeleted={onWorkspaceFileDeleted}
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
          onOpenPeerBot={onOpenPeerBot}
        />
      ),
    },
    {
      key: "channels",
      label: (
        <span>
          <GatewayOutlined /> 通道
        </span>
      ),
      children: (
        <BotChannelsPanel
          agentId={agentId}
          refreshKey={refreshKey}
          onOpenChannelsWorkbench={onOpenChannelsWorkbench}
          onOpenRoutinesTab={() => onTabChange("routines")}
        />
      ),
    },
  ];

  return (
    <aside
      className={`bot-inspector-panel${resizing ? " bot-inspector-panel--resizing" : ""}`}
      style={{ width }}
      aria-label="智能体工作台检查器"
    >
      <div
        className="bot-inspector-panel__resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整能力面板宽度"
        onMouseDown={(event) => {
          event.preventDefault();
          dragRef.current = { startX: event.clientX, startWidth: width };
          setResizing(true);
        }}
      />
      <div className="bot-inspector-panel__header">
        <strong>{TAB_TITLES[activeTab] ?? "Bot 能力面板"}</strong>
        <Tooltip title="收起面板">
          <Button type="text" size="small" icon={<CloseOutlined />} aria-label="收起工作区面板" onClick={onClose} />
        </Tooltip>
      </div>
      <Tabs
        className="bot-inspector-panel__tabs"
        size="small"
        tabBarGutter={16}
        activeKey={activeTab}
        onChange={(k) => onTabChange(k as BotInspectorTab)}
        items={items}
      />
    </aside>
  );
}
