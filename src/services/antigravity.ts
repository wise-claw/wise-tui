import { invoke } from "@tauri-apps/api/core";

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
