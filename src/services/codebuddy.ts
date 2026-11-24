import { invoke } from "@tauri-apps/api/core";
import { executeCodebuddyAcp } from "./codebuddyAcp";

export interface CodeBuddyModelListItem {
  id: string;
  displayName: string;
  description?: string | null;
}

export async function listCodeBuddyModels(
  projectPath?: string | null,
): Promise<CodeBuddyModelListItem[]> {
  try {
    return await invoke<CodeBuddyModelListItem[]>("codebuddy_list_models", {
      projectPath: projectPath?.trim() || null,
    });
  } catch {
    return [];
  }
}

/**
 * CodeBuddy 主会话回合：走 `codebuddy --acp` 的长驻 ACP 进程，
 * 消耗与 WorkBuddy 互通的官方积分，与 OpenCode / DeepSeek 共用 claude-* invocation 流事件。
 */
export async function executeCodebuddyCode(
  repositoryPath: string,
  prompt: string,
  model?: string,
  invocationKey?: string,
  tabSessionId?: string,
  codebuddyResumeSessionId?: string,
): Promise<void> {
  const normalizedResumeId = codebuddyResumeSessionId?.trim() || null;
  await executeCodebuddyAcp({
    projectPath: repositoryPath,
    prompt,
    model,
    invocationKey,
    tabSessionId,
    codebuddySessionId: normalizedResumeId,
    autoApprovePermissions: true,
  });
}
