import {
  parseAssistantRuntimeBundle,
  resolveAssistantRuntime,
  type AssistantBundleItem,
  type AssistantRuntimeBundle,
} from "./assistantPromptLayers";
import { materializeClaudeSpawnMcpConfig } from "./claude";
import {
  mergeAppendSystemPromptParts,
  resolveFeedbackLoopSystemPromptAppend,
} from "./sessionFeedbackLoopSystemPrompt";
import { loadGlobalA2aSessionPromptBlock } from "./a2a";
import { buildFeedbackGlobalRulesSystemPromptBlock } from "../utils/sessionFeedbackGlobalRules";
import { buildSessionDisplayLanguageSystemPromptBlock } from "../utils/sessionDisplayLanguagePrompt";
import { WISE_BUILTIN_BROWSER_SYSTEM_PROMPT_BLOCK } from "../utils/wiseBuiltinBrowserPrompt";
import { loadSessionDisplayLanguageFromStore } from "./sessionDisplayLanguage";
import { ensureCustomReplyLanguagesLoaded } from "./customReplyLanguages";
import { loadSessionFeedbackLoopSettingsFromStore, type SessionFeedbackLoopSettings } from "./wiseDefaultConfigStore";
import type { SessionDisplayLanguage } from "../constants/sessionDisplayLanguage";
import { getAppSetting, WISE_CLAUDE_DEFAULT_SETTINGS_KEY } from "./appSettingsStore";
import { isSessionUltracodeActive } from "../constants/claudeConnection";
import { normalizeClaudeReasoningEffort } from "../constants/claudeReasoningEffort";
import { ULTRACODE_SPAWN_CLI_EFFORT } from "../constants/ultracodeEffort";
import { ULTRACODE_SYSTEM_PROMPT_BLOCK } from "../constants/ultracodeSystemPrompt";
import { isUltracodeEnabledInSettings } from "../components/DefaultConfigPanel/claudeDefaultSettings";
import type { ClaudeSession } from "../types";
import { resolveSessionProjectRepository } from "../utils/claudeConcurrencyGate";
import type { ProjectItem, Repository } from "../types";
import { getMultiRepoWorkspaceById } from "../stores/multiRepoWorkspaceStore";
import {
  buildMultiRepoSyncSystemPromptBlock,
  resolveMultiRepoSessionEffectiveCwd,
  resolveMultiRepoWorkspaceAddDirs,
  resolveMultiRepoWorkspaceMembers,
} from "../utils/multiRepoWorkspace";

/** 与 Rust `ClaudeSpawnCliExtras` 对齐，透传至 `claude` 子进程 CLI。 */
export interface ClaudeSpawnCliExtras {
  addDirs?: string[];
  allowedTools?: string;
  disallowedTools?: string;
  appendSystemPrompt?: string;
  mcpConfigPath?: string;
  strictMcpConfig?: boolean;
  settingSources?: string;
  /** Claude Code `--effort`（如 ultracode / xhigh）；per-session ultracode 时注入。 */
  effort?: string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** 去掉空字段，避免 IPC 携带无效键。 */
export function compactClaudeSpawnCliExtras(
  extras: ClaudeSpawnCliExtras | null | undefined,
): ClaudeSpawnCliExtras | null {
  if (!extras) return null;
  const addDirs = (extras.addDirs ?? []).map((d) => d.trim()).filter(Boolean);
  const out: ClaudeSpawnCliExtras = {};
  if (addDirs.length > 0) out.addDirs = addDirs;
  if (isNonEmptyString(extras.allowedTools)) out.allowedTools = extras.allowedTools.trim();
  if (isNonEmptyString(extras.disallowedTools)) out.disallowedTools = extras.disallowedTools.trim();
  if (isNonEmptyString(extras.appendSystemPrompt)) {
    out.appendSystemPrompt = extras.appendSystemPrompt.trim();
  }
  if (isNonEmptyString(extras.mcpConfigPath)) out.mcpConfigPath = extras.mcpConfigPath.trim();
  if (extras.strictMcpConfig === true) out.strictMcpConfig = true;
  if (isNonEmptyString(extras.settingSources)) out.settingSources = extras.settingSources.trim();
  if (isNonEmptyString(extras.effort)) out.effort = extras.effort.trim();
  return Object.keys(out).length > 0 ? out : null;
}

/** 原生斜杠命令与终端 TUI 对齐：不注入 Wise 助手层限制。 */
export function claudeSpawnExtrasForNativeSlashCommand(
  extras: ClaudeSpawnCliExtras | null | undefined,
): ClaudeSpawnCliExtras | null {
  if (!extras) return null;
  const {
    appendSystemPrompt: _appendSystemPrompt,
    allowedTools: _allowedTools,
    disallowedTools: _disallowedTools,
    strictMcpConfig: _strictMcpConfig,
    mcpConfigPath: _mcpConfigPath,
    ...rest
  } = extras;
  return compactClaudeSpawnCliExtras(rest);
}

export function claudeAllowedToolsFromRuntimeTools(tools: string[] | undefined | null): string | undefined {
  const list = (tools ?? []).map((t) => t.trim()).filter(Boolean);
  if (list.length === 0) return undefined;
  return list.join(", ");
}

function enabledBundleItems(bundle: AssistantRuntimeBundle): AssistantBundleItem[] {
  const disabled = new Set(bundle.disabled.map((id) => id.trim()).filter(Boolean));
  const out = new Map<string, AssistantBundleItem>();
  for (const item of bundle.custom) {
    if (!item.id || disabled.has(item.id)) continue;
    out.set(item.id, item);
  }
  return [...out.values()];
}

const MCP_MATERIALIZE_TIMEOUT_MS = 8_000;

async function mcpConfigPathFromAssistantBundle(params: {
  mcpBundleJson: string;
  repositoryPath?: string | null;
}): Promise<string | undefined> {
  const bundle = parseAssistantRuntimeBundle(params.mcpBundleJson);
  const enabled = enabledBundleItems(bundle);
  if (enabled.length === 0) return undefined;
  const serverKeys = enabled.map((item) => item.id.trim()).filter(Boolean);
  const extraConfigPaths = enabled
    .map((item) => item.sourcePath?.trim())
    .filter((p): p is string => Boolean(p));
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const materializePromise = materializeClaudeSpawnMcpConfig({
      repositoryPath: params.repositoryPath ?? null,
      serverKeys,
      extraConfigPaths,
    });
    const path = await Promise.race([
      materializePromise,
      new Promise<null>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(null), MCP_MATERIALIZE_TIMEOUT_MS);
      }),
    ]);
    return path ?? undefined;
  } catch {
    return undefined;
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }
}

/** 从助手运行态解析 spawn CLI 扩展（需显式 assistantId）。 */
export async function buildClaudeSpawnExtrasFromAssistantRuntime(scopes: {
  assistantId: string;
  projectId?: string | null;
  repositoryId?: string | number | null;
  repositoryPath?: string | null;
}): Promise<ClaudeSpawnCliExtras | null> {
  const assistantId = scopes.assistantId.trim();
  if (!assistantId) return null;
  try {
    const runtime = await resolveAssistantRuntime({
      assistantId,
      projectId: scopes.projectId ?? null,
      repositoryId: scopes.repositoryId ?? null,
    });
    const mcpConfigPath = await mcpConfigPathFromAssistantBundle({
      mcpBundleJson: runtime.mcpBundleJson,
      repositoryPath: scopes.repositoryPath ?? null,
    });
    return compactClaudeSpawnCliExtras({
      allowedTools: claudeAllowedToolsFromRuntimeTools(runtime.tools),
      appendSystemPrompt: runtime.systemPrompt?.trim() || undefined,
      mcpConfigPath,
    });
  } catch {
    return null;
  }
}

function mergeFeedbackLoopHabitsIntoSpawnExtras(
  base: ClaudeSpawnCliExtras | null,
  session: Pick<ClaudeSession, "id" | "repositoryPath">,
  settings: SessionFeedbackLoopSettings,
): ClaudeSpawnCliExtras | null {
  if (!settings.enabled || !settings.injectHabitsToSystemPrompt) return base;

  const habitsBlock = resolveFeedbackLoopSystemPromptAppend({
    repositoryPath: session.repositoryPath,
    sessionId: session.id,
  });
  if (!habitsBlock) return base;

  return compactClaudeSpawnCliExtras({
    ...(base ?? {}),
    appendSystemPrompt: mergeAppendSystemPromptParts(base?.appendSystemPrompt, habitsBlock),
  });
}

/**
 * 会话回复语言：把全局「回复语言」设置追加到 `--append-system-prompt`。
 * `auto`（跟随引擎）不注入，返回原 extras。
 */
function mergeSessionDisplayLanguageIntoSpawnExtras(
  base: ClaudeSpawnCliExtras | null,
  language: SessionDisplayLanguage,
): ClaudeSpawnCliExtras | null {
  const block = buildSessionDisplayLanguageSystemPromptBlock(language);
  if (!block) return base;
  return compactClaudeSpawnCliExtras({
    ...(base ?? {}),
    appendSystemPrompt: mergeAppendSystemPromptParts(base?.appendSystemPrompt, block),
  });
}

function mergeFeedbackLoopGlobalRulesIntoSpawnExtras(
  base: ClaudeSpawnCliExtras | null,
  settings: SessionFeedbackLoopSettings,
): ClaudeSpawnCliExtras | null {
  if (!settings.injectGlobalRules || settings.globalRules.length === 0) return base;

  const block = buildFeedbackGlobalRulesSystemPromptBlock(settings.globalRules);
  if (!block) return base;

  return compactClaudeSpawnCliExtras({
    ...(base ?? {}),
    appendSystemPrompt: mergeAppendSystemPromptParts(base?.appendSystemPrompt, block),
  });
}

/**
 * 从 `app_settings` 读全局 `claudeDefaultSettings` 文本快照（不一定已保存，仅用于本次 spawn 决策）。
 * 读取失败时返回空串，与「全局 ultracode 关闭」等价。
 */
export async function loadGlobalUltracodeEnabled(): Promise<boolean> {
  try {
    const raw = await getAppSetting(WISE_CLAUDE_DEFAULT_SETTINGS_KEY);
    return isUltracodeEnabledInSettings(raw ?? "");
  } catch {
    return false;
  }
}

/**
 * Per-session Claude `--effort`：写入 spawn extras（默认 high）。
 * 须在 `mergeUltracodeIntoSpawnExtras` 之前调用，以便 ultracode 可后置覆盖为 max。
 */
function mergeClaudeReasoningEffortIntoSpawnExtras(
  base: ClaudeSpawnCliExtras | null,
  session: Pick<ClaudeSession, "claudeReasoningEffort">,
): ClaudeSpawnCliExtras | null {
  const effort = normalizeClaudeReasoningEffort(session.claudeReasoningEffort);
  return compactClaudeSpawnCliExtras({
    ...(base ?? {}),
    effort,
  });
}

/**
 * Per-session ultracode 合并：当 `isSessionUltracodeActive(session, globalEnabled)` 为 true 时，
 * 把 `ULTRACODE_SYSTEM_PROMPT_BLOCK` 追加到 `appendSystemPrompt`。
 *
 * 优先级：per-session false beats global true（per-session 永远赢），
 * 由 `isSessionUltracodeActive` 集中处理；本函数仅做副作用合并。
 */
function mergeUltracodeIntoSpawnExtras(
  base: ClaudeSpawnCliExtras | null,
  session: Pick<ClaudeSession, "ultracodeEnabled">,
  globalEnabled: boolean,
): ClaudeSpawnCliExtras | null {
  if (!isSessionUltracodeActive(session, globalEnabled)) return base;
  if (!ULTRACODE_SYSTEM_PROMPT_BLOCK) return base;
  return compactClaudeSpawnCliExtras({
    ...(base ?? {}),
    effort: ULTRACODE_SPAWN_CLI_EFFORT,
    appendSystemPrompt: mergeAppendSystemPromptParts(
      base?.appendSystemPrompt,
      ULTRACODE_SYSTEM_PROMPT_BLOCK,
    ),
  });
}

function mergeMultiRepoWorkspaceIntoSpawnExtras(
  base: ClaudeSpawnCliExtras | null,
  session: Pick<ClaudeSession, "repositoryPath" | "multiRepoWorkspaceId">,
  repositories: readonly Repository[],
): ClaudeSpawnCliExtras | null {
  const workspaceId = session.multiRepoWorkspaceId?.trim();
  if (!workspaceId) return base;
  const workspace = getMultiRepoWorkspaceById(workspaceId);
  if (!workspace) return base;
  const members = resolveMultiRepoWorkspaceMembers(workspace, repositories);
  if (members.length === 0) return base;
  const effectiveCwd = resolveMultiRepoSessionEffectiveCwd(
    workspace,
    repositories,
    session.repositoryPath,
  );
  const addDirs = resolveMultiRepoWorkspaceAddDirs(workspace, repositories, effectiveCwd);
  const promptBlock = buildMultiRepoSyncSystemPromptBlock(workspace, members, effectiveCwd);
  const mergedAddDirs = Array.from(new Set([...(base?.addDirs ?? []), ...addDirs]));
  return compactClaudeSpawnCliExtras({
    ...(base ?? {}),
    addDirs: mergedAddDirs.length > 0 ? mergedAddDirs : undefined,
    appendSystemPrompt: mergeAppendSystemPromptParts(base?.appendSystemPrompt, promptBlock),
  });
}

/**
 * 主会话 spawn：按 Cockpit 当前助手 + 会话归属项目/仓库解析 CLI 扩展；
 * 全局「回复语言」非 auto 时先追加语言块；
 * 反馈神经网开启且启用注入时，将仓库/会话习惯追加到 `--append-system-prompt`；
 * 全局规则（跨仓库）在 injectGlobalRules 开启时一并注入；
 * 会话级推理强度先注入 `--effort`；ultracode（OMC）开启时后置覆盖为 max 并追加 system-prompt 块；
 * 多仓同步会话注入 `--add-dir` 与严格限定成员仓库范围的系统提示块。
 */
export async function resolveClaudeSpawnExtrasForSession(params: {
  session: Pick<
    ClaudeSession,
    | "id"
    | "repositoryPath"
    | "repositoryName"
    | "ultracodeEnabled"
    | "claudeReasoningEffort"
    | "multiRepoWorkspaceId"
  >;
  projects: ProjectItem[];
  repositories: Repository[];
  preferredProjectId: string | null;
  activeAssistantId?: string | null;
  /** 原生斜杠命令只使用不被过滤的运行参数。 */
  nativeSlashCommand?: boolean;
}): Promise<ClaudeSpawnCliExtras | null> {
  if (params.nativeSlashCommand) {
    const globalUltracodeEnabled = await loadGlobalUltracodeEnabled();
    return claudeSpawnExtrasForNativeSlashCommand(
      mergeMultiRepoWorkspaceIntoSpawnExtras(
        mergeUltracodeIntoSpawnExtras(
          mergeClaudeReasoningEffortIntoSpawnExtras(null, params.session),
          params.session,
          globalUltracodeEnabled,
        ),
        params.session,
        params.repositories,
      ),
    );
  }
  const assistantId = params.activeAssistantId?.trim();
  const basePromise = (() => {
    if (!assistantId) return Promise.resolve(null);
    const scoped = resolveSessionProjectRepository({
      session: params.session as ClaudeSession,
      projects: params.projects,
      repositories: params.repositories,
      preferredProjectId: params.preferredProjectId,
    });
    return buildClaudeSpawnExtrasFromAssistantRuntime({
      assistantId,
      projectId: scoped?.project.id ?? null,
      repositoryId: scoped?.repository.id ?? null,
      repositoryPath: params.session.repositoryPath?.trim() || null,
    });
  })();
  const [base, language, feedbackSettings, globalUltracodeEnabled, a2aPromptBlock] = await Promise.all([
    basePromise,
    loadSessionDisplayLanguageFromStore(),
    loadSessionFeedbackLoopSettingsFromStore(),
    loadGlobalUltracodeEnabled(),
    loadGlobalA2aSessionPromptBlock(),
    // 自定义语言条目要先进内存缓存，语言块才解析得出 `custom:<id>`；hydrate 后不再走 IPC。
    ensureCustomReplyLanguagesLoaded().catch(() => []),
  ]);
  let result = mergeFeedbackLoopHabitsIntoSpawnExtras(base, params.session, feedbackSettings);
  result = mergeFeedbackLoopGlobalRulesIntoSpawnExtras(result, feedbackSettings);
  result = mergeClaudeReasoningEffortIntoSpawnExtras(result, params.session);
  result = mergeUltracodeIntoSpawnExtras(result, params.session, globalUltracodeEnabled);
  result = mergeMultiRepoWorkspaceIntoSpawnExtras(result, params.session, params.repositories);
  if (a2aPromptBlock) {
    result = compactClaudeSpawnCliExtras({
      ...(result ?? {}),
      appendSystemPrompt: mergeAppendSystemPromptParts(result?.appendSystemPrompt, a2aPromptBlock),
    });
  }
  result = compactClaudeSpawnCliExtras({
    ...(result ?? {}),
    appendSystemPrompt: mergeAppendSystemPromptParts(
      result?.appendSystemPrompt,
      WISE_BUILTIN_BROWSER_SYSTEM_PROMPT_BLOCK,
    ),
  });
  // 将回复语言要求置于末尾，避免被前序英文系统提示词（如 ultracode / harness）稀释。
  result = mergeSessionDisplayLanguageIntoSpawnExtras(result, language);
  return result;
}
