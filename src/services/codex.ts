import { invoke } from "@tauri-apps/api/core";
import type { ClaudeProjectSkill } from "../types";
import { createCodexAuthCache } from "./codexAuthCache";

export interface CodexAuthStatus {
  ready: boolean;
  mode: "missing" | "chatgpt" | "api_key" | "authenticated" | string;
  detail: string;
}

const auth = createCodexAuthCache({
  getStatus: () => invoke<CodexAuthStatus>("codex_auth_status"),
  loginWithChatGpt: () => invoke<CodexAuthStatus>("codex_login_chatgpt"),
  loginWithApiKey: (apiKey) => invoke<CodexAuthStatus>("codex_login_api_key", { apiKey }),
});
export const getCodexAuthStatus = auth.getStatus;
export const loginCodexWithChatGpt = auth.loginWithChatGpt;
export const loginCodexWithApiKey = auth.loginWithApiKey;

export async function executeCodexCode(
  repositoryPath: string,
  prompt: string,
  model?: string,
  invocationKey?: string,
  tabSessionId?: string,
  codexResumeSessionId?: string,
  forceNewSession?: boolean,
  /** 短任务可强制只读且禁用审批，避免生成文本时意外修改仓库或等待交互。 */
  readOnly?: boolean,
): Promise<void> {
  const normalizedResumeId = codexResumeSessionId?.trim() || null;
  return invoke("execute_codex_code", {
    projectPath: repositoryPath,
    prompt,
    model,
    invocationKey,
    tabSessionId,
    codexResumeSessionId: normalizedResumeId,
    forceNewSession: forceNewSession === true,
    readOnly: readOnly === true,
  });
}

/** 枚举 Codex 用户级全局技能（`~/.codex/skills`、`~/.agents/skills`、`$CODEX_HOME/skills`）。 */
export async function listCodexUserSkills(): Promise<ClaudeProjectSkill[]> {
  return invoke<ClaudeProjectSkill[]>("list_codex_user_skills");
}

export async function executeCodexRpcCode(
  repositoryPath: string,
  prompt: string,
  model?: string,
  invocationKey?: string,
  tabSessionId?: string,
  codexResumeSessionId?: string,
  effort?: string,
  /** 短任务可强制只读且禁用审批，避免生成文本时意外修改仓库或等待交互。 */
  readOnly?: boolean,
  /** 智能体运行上下文，通过原生 developer instructions 传递。 */
  systemContext?: string,
  collabIsolation?: { scopeId: string; mcpConfigPath?: string; allowedTools?: string; readOnly?: boolean },
  /** 持久目标：设置后由 app-server 自动开启 turn，prompt 仅用于转录展示。 */
  goal?: { objective: string; tokenBudget?: number | null },
  /** 多仓同步模式挂载的额外可写仓库目录列表。 */
  addDirs?: string[],
): Promise<void> {
  const normalizedResumeId = codexResumeSessionId?.trim() || null;
  const trimmedEffort = effort?.trim();
  // "default" is a UI preference, never an app-server reasoning effort.
  const normalizedEffort = trimmedEffort && trimmedEffort !== "default" ? trimmedEffort : undefined;
  const cleanedAddDirs = (addDirs ?? []).map((dir) => dir.trim()).filter(Boolean);
  return invoke("execute_codex_rpc", {
    params: {
      projectPath: repositoryPath,
      prompt,
      model,
      ...(normalizedEffort ? { effort: normalizedEffort } : {}),
      invocationKey,
      tabSessionId,
      codexResumeSessionId: normalizedResumeId,
      readOnly: readOnly === true,
      ...(systemContext ? { systemContext } : {}),
      ...(collabIsolation ? { collabIsolation } : {}),
      ...(goal?.objective.trim()
        ? {
            goalObjective: goal.objective.trim(),
            ...(goal.tokenBudget != null ? { goalTokenBudget: goal.tokenBudget } : {}),
          }
        : {}),
      ...(cleanedAddDirs.length > 0 ? { addDirs: cleanedAddDirs } : {}),
    },
  });
}

/** Codex 运行态/配置来源的模型选项（后端 `codex_list_models`）。 */
export interface CodexModelListItem {
  id: string;
  displayName: string;
  /** `model_providers.<id>` 或配置来源标识；可为空。 */
  provider?: string | null;
}

/** 从 Codex 运行态获取模型列表（`codex debug models` + `~/.codex/config.toml`）。 */
export async function listCodexModels(): Promise<CodexModelListItem[]> {
  try {
    return await invoke<CodexModelListItem[]>("codex_list_models");
  } catch {
    return [];
  }
}
