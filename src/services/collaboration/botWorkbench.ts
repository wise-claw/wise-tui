import { invoke } from "@tauri-apps/api/core";
import type {
  BotApproval,
  BotAvatarStyle,
  BotBackgroundTask,
  BotBlueprint,
  BotHandoffEntry,
  BotLocalSkill,
  BotRosterItem,
  BotRosterPrefs,
  BotThread,
  BotThreadKind,
  BotWorkspaceFileContent,
  BotWorkspaceFileEntry,
  CollabAgentProfile,
} from "../../types/collaboration";

// ── 多会话线程 ──

export const listBotThreads = (agentId: string, includeArchived = false) =>
  invoke<BotThread[]>("collab_list_bot_threads", { agentId, includeArchived });

export const createBotThread = (agentId: string, title?: string, kind?: BotThreadKind) =>
  invoke<BotThread>("collab_create_bot_thread", {
    agentId,
    title: title ?? null,
    kind: kind ?? "chat",
  });

export const updateBotThread = (input: {
  threadId: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}) => invoke<BotThread>("collab_update_bot_thread", { input });

export const deleteBotThread = (threadId: string) =>
  invoke<void>("collab_delete_bot_thread", { threadId });

// ── 工作区文件（智能体持久化本地空间） ──

export const listBotWorkspaceFiles = (agentId: string, relativeDir = "") =>
  invoke<BotWorkspaceFileEntry[]>("collab_list_bot_workspace_files", {
    agentId,
    relativeDir: relativeDir || null,
  });

export const readBotWorkspaceFile = (agentId: string, relativePath: string) =>
  invoke<BotWorkspaceFileContent>("collab_read_bot_workspace_file", { agentId, relativePath });

export const writeBotWorkspaceFile = (agentId: string, relativePath: string, content: string) =>
  invoke<BotWorkspaceFileContent>("collab_write_bot_workspace_file", { agentId, relativePath, content });

export const deleteBotWorkspaceFile = (agentId: string, relativePath: string) =>
  invoke<void>("collab_delete_bot_workspace_file", { agentId, relativePath });

export const importBotWorkspaceFile = (agentId: string, sourcePath: string, targetRelativeDir = "uploads") =>
  invoke<BotWorkspaceFileEntry>("collab_import_bot_workspace_file", {
    agentId,
    sourcePath,
    targetRelativeDir: targetRelativeDir || null,
  });

// ── 智能体技能与教学 ──

export const listBotLocalSkills = (agentId: string) =>
  invoke<BotLocalSkill[]>("collab_list_bot_local_skills", { agentId });

export const saveBotLocalSkill = (input: {
  agentId: string;
  slug: string;
  name: string;
  description: string;
  content: string;
}) => invoke<BotLocalSkill>("collab_save_bot_local_skill", { input });

export const deleteBotLocalSkill = (agentId: string, slug: string) =>
  invoke<void>("collab_delete_bot_local_skill", { agentId, slug });

export const exportBotSkillToLibrary = (agentId: string, slug: string) =>
  invoke<string>("collab_export_bot_skill_to_library", { agentId, slug });

// ── 人工审批检查点 ──

export const listBotApprovals = (opts?: {
  agentId?: string | null;
  status?: string | null;
  threadId?: string | null;
}) =>
  invoke<BotApproval[]>("collab_list_bot_approvals", {
    agentId: opts?.agentId ?? null,
    status: opts?.status ?? null,
    threadId: opts?.threadId ?? null,
  });

export const createBotApproval = (input: {
  agentId: string;
  threadId?: string | null;
  requirementId?: string | null;
  category?: string;
  riskLevel?: "low" | "medium" | "high" | "critical";
  title: string;
  actionSummary: string;
  payload?: unknown;
}) => invoke<BotApproval>("collab_create_bot_approval", { input });

export const decideBotApproval = (input: {
  approvalId: string;
  decision: "approved" | "rejected";
  note?: string;
  autoContinue?: boolean;
}) =>
  invoke<{ approval: BotApproval; continuedRequirementId: string | null }>("collab_decide_bot_approval", {
    input: {
      approvalId: input.approvalId,
      decision: input.decision,
      note: input.note ?? "",
      autoContinue: input.autoContinue ?? true,
    },
  });

// ── 蓝图导入导出（分享） ──

export const exportBotBlueprint = (agentId: string, includeMemories = false) =>
  invoke<BotBlueprint>("collab_export_bot_blueprint", { agentId, includeMemories });

export const importBotBlueprint = (input: {
  blueprintJson: string;
  nameOverride?: string;
  importRoutines?: boolean;
  importMemories?: boolean;
}) =>
  invoke<{
    profile: CollabAgentProfile;
    importedSkills: number;
    importedRoutines: number;
    importedMemories: number;
  }>("collab_import_bot_blueprint", {
    input: {
      blueprintJson: input.blueprintJson,
      nameOverride: input.nameOverride ?? null,
      importRoutines: input.importRoutines ?? true,
      importMemories: input.importMemories ?? false,
    },
  });

// ── 多智能体协作与内置浏览器 ──

export const listBotHandoffs = (agentId: string, limit = 30) =>
  invoke<BotHandoffEntry[]>("collab_list_bot_handoffs", { agentId, limit });

export const openBotBrowser = (url?: string) =>
  invoke<{ opened: boolean; url: string; focused: boolean }>("collab_open_bot_browser", {
    url: url ?? null,
  });

// ── Bot Studio 花名册与偏好（置顶 / 头像风格 / 关联项目 / 未读） ──

export const listBotRoster = (includeArchived = false) =>
  invoke<BotRosterItem[]>("collab_list_bot_roster", { includeArchived });

export const updateBotRosterPrefs = (input: {
  agentId: string;
  pinned?: boolean;
  pinOrder?: number;
  avatarStyle?: BotAvatarStyle;
  roleBadge?: string;
  boundRepositoryId?: number | null;
}) => invoke<BotRosterPrefs>("collab_update_bot_roster_prefs", { input });

export const markBotRead = (agentId: string) =>
  invoke<BotRosterPrefs>("collab_mark_bot_read", { agentId });

// ── Ekko 风格异步后台任务与成果回传 ──

export const listBotBackgroundTasks = (
  parentAgentId: string,
  parentThreadId?: string | null,
  limit = 50,
) =>
  invoke<BotBackgroundTask[]>("collab_list_bot_bg_tasks", {
    parentAgentId,
    parentThreadId: parentThreadId ?? null,
    limit,
  });

export const dispatchBotBackgroundTask = (input: {
  parentAgentId: string;
  parentThreadId?: string | null;
  parentRequirementId?: string | null;
  title: string;
  prompt: string;
  workerAgentId?: string | null;
  engineId?: string | null;
  model?: string | null;
  repositoryId?: number | null;
  requestId?: string | null;
}) =>
  invoke<BotBackgroundTask>("collab_dispatch_bot_bg_task", {
    input: {
      parentAgentId: input.parentAgentId,
      parentThreadId: input.parentThreadId ?? null,
      parentRequirementId: input.parentRequirementId ?? null,
      title: input.title,
      prompt: input.prompt,
      workerAgentId: input.workerAgentId ?? null,
      engineId: input.engineId ?? null,
      model: input.model ?? null,
      repositoryId: input.repositoryId ?? null,
      requestId: input.requestId ?? null,
    },
  });

export const cancelBotBackgroundTask = (taskId: string) =>
  invoke<BotBackgroundTask>("collab_cancel_bot_bg_task", { taskId });

export const steerBotBackgroundTask = (taskId: string, instruction: string) =>
  invoke<BotBackgroundTask>("collab_steer_bot_bg_task", {
    input: { taskId, instruction },
  });
