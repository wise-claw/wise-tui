import { invoke } from "@tauri-apps/api/core";
import type { ClaudeProjectSkill } from "../types";

export interface AntigravityModelListItem {
  id: string;
  displayName: string;
}

export async function listAntigravityModels(): Promise<AntigravityModelListItem[]> {
  try {
    return await invoke<AntigravityModelListItem[]>("antigravity_list_models");
  } catch {
    return [];
  }
}

/** 枚举 Antigravity 用户级全局技能（`~/.gemini/config/skills`、`~/.gemini/antigravity-cli/skills`、`~/.gemini/antigravity/skills`、`~/.gemini/antigravity/global_skills`、`~/.gemini/skills`、`~/.agents/skills` 等）。 */
export async function listAntigravityUserSkills(): Promise<ClaudeProjectSkill[]> {
  return invoke<ClaudeProjectSkill[]>("list_antigravity_user_skills");
}

export async function executeAntigravityCode(
  repositoryPath: string,
  prompt: string,
  model?: string,
  invocationKey?: string,
  tabSessionId?: string,
  antigravityResumeSessionId?: string,
  forceNewSession?: boolean,
): Promise<void> {
  const normalizedResumeId = antigravityResumeSessionId?.trim() || null;
  return invoke("execute_antigravity_code", {
    projectPath: repositoryPath,
    prompt,
    model,
    invocationKey,
    tabSessionId,
    antigravityResumeSessionId: normalizedResumeId,
    forceNewSession: forceNewSession === true,
  });
}
