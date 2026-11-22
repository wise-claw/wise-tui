import { invoke } from "@tauri-apps/api/core";

export interface GeminiModelListItem {
  id: string;
  displayName: string;
}

export async function listGeminiModels(): Promise<GeminiModelListItem[]> {
  try {
    return await invoke<GeminiModelListItem[]>("gemini_list_models");
  } catch {
    return [];
  }
}

export async function executeGeminiCode(
  repositoryPath: string,
  prompt: string,
  model?: string,
  invocationKey?: string,
  tabSessionId?: string,
  geminiResumeSessionId?: string,
  forceNewSession?: boolean,
): Promise<void> {
  const normalizedResumeId = geminiResumeSessionId?.trim() || null;
  return invoke("execute_gemini_code", {
    projectPath: repositoryPath,
    prompt,
    model,
    invocationKey,
    tabSessionId,
    geminiResumeSessionId: normalizedResumeId,
    forceNewSession: forceNewSession === true,
  });
}
