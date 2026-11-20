import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { ClaudeSession } from "../types";
import { compactClaudeSpawnCliExtras, type ClaudeSpawnCliExtras } from "./claudeSpawnExtras";
import {
  getCachedHarnessEvolutionSettings,
  listRepoSkillsCatalog,
  loadHarnessEvolutionSettings,
  recordInjectionSnapshot,
  resolveEffectiveRepoHarnessSettings,
  retrieveExperiences,
  type InjectionAssetRef,
} from "./harnessEvolution";
import { composeEvolvingHarnessPromptBlock } from "../utils/skillCatalogPrompt";

export interface ResolvedEvolvingHarnessContext {
  promptBlock: string | null;
  injectedAssets: InjectionAssetRef[];
}

const RETRIEVE_TIMEOUT_MS = 1800;

/** 通用相对路径提取：兼容任意技术栈仓库目录（如 packages/、cmd/、internal/、app/ 等），过滤 URL 与越界路径。 */
export function extractMentionedPathsFromPrompt(prompt: string): string[] {
  const sanitized = prompt.replace(/https?:\/\/\S+/gi, " ");
  const matches = sanitized.match(
    /(?:^|[\s`"'([@])((?:\.?\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,12})(?=[\s`"'),.:;!?]|$)/g,
  );
  if (!matches) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of matches) {
    const cleaned = raw
      .replace(/^[\s`"'([@]+/, "")
      .replace(/^\.\//, "")
      .trim();
    if (!cleaned || cleaned.startsWith("/") || cleaned.includes("..")) continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length >= 16) break;
    }
  }
  return out;
}

async function withTimeout<T>(promise: Promise<T>, fallback: T, ms: number): Promise<T> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        handle = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (handle !== undefined) clearTimeout(handle);
  }
}

let settingsHydrated = false;

/**
 * 统一跨引擎 Harness 上下文组装器（独立于 `sessionFeedbackLoop*`）：
 * - Claude 引擎：注入 Top-1~3 经验块（技能由 Claude 原生发现，不重复注入）；
 * - 非 Claude 引擎（Codex / Codex RPC / DeepSeek / Cursor / OpenCode / Qoder）：注入经验块 + Level-1 仓库技能目录；
 * - 命中后异步记录 `harness_injection_attributions` 快照供会话结束后归因。
 */
export async function resolveEvolvingHarnessContextForTurn(input: {
  repositoryPath: string;
  sessionId: string;
  turnKey: string;
  userPrompt: string;
  engine: SessionExecutionEngine;
  touchedPaths?: string[];
  skipHarnessEvolution?: boolean;
}): Promise<ResolvedEvolvingHarnessContext> {
  if (input.skipHarnessEvolution) {
    return { promptBlock: null, injectedAssets: [] };
  }
  const repoPath = input.repositoryPath.trim();
  if (!repoPath) {
    return { promptBlock: null, injectedAssets: [] };
  }

  let settings = getCachedHarnessEvolutionSettings();
  if (!settingsHydrated) {
    settingsHydrated = true;
    settings = await withTimeout(loadHarnessEvolutionSettings(), settings, 600);
  }
  const effective = resolveEffectiveRepoHarnessSettings(settings, repoPath);
  if (!effective.autoInjectEnabled) {
    return { promptBlock: null, injectedAssets: [] };
  }

  const mentionedPaths = [
    ...(input.touchedPaths ?? []),
    ...extractMentionedPathsFromPrompt(input.userPrompt),
  ];
  const includeSkillCatalog = input.engine !== "claude";

  const [experiences, skills] = await Promise.all([
    withTimeout(
      retrieveExperiences({
        repositoryPath: repoPath,
        query: input.userPrompt,
        touchedPaths: mentionedPaths,
        topK: 3,
        maxTokens: 600,
      }),
      [],
      RETRIEVE_TIMEOUT_MS,
    ),
    includeSkillCatalog
      ? withTimeout(listRepoSkillsCatalog(repoPath), [], RETRIEVE_TIMEOUT_MS)
      : Promise.resolve([]),
  ]);

  const promptBlock = composeEvolvingHarnessPromptBlock({
    experiences,
    skills,
    includeSkillCatalog,
  });

  const injectedAssets: InjectionAssetRef[] = [
    ...experiences.map((e) => ({
      assetKind: "experience" as const,
      assetId: e.memory.id,
      assetRevision: e.memory.revision,
    })),
    ...(includeSkillCatalog
      ? skills.map((s) => ({
          assetKind: "skill" as const,
          assetId: s.skillId,
          assetRevision: 1,
        }))
      : []),
  ];

  if (injectedAssets.length > 0 && input.sessionId.trim()) {
    void recordInjectionSnapshot({
      repositoryPath: repoPath,
      sessionId: input.sessionId,
      turnKey: input.turnKey,
      assets: injectedAssets,
    }).catch(() => {});
  }

  return { promptBlock, injectedAssets };
}

/** 将仓库 Harness 动态经验块合并进 Claude `--append-system-prompt`（独立于反馈神经网）。 */
export async function mergeEvolvingHarnessIntoClaudeExtras(
  base: ClaudeSpawnCliExtras | null,
  session: Pick<ClaudeSession, "id" | "repositoryPath" | "isSide" | "groupExecution">,
  userPrompt: string,
): Promise<ClaudeSpawnCliExtras | null> {
  if (session.isSide || session.groupExecution) return base;
  const resolved = await resolveEvolvingHarnessContextForTurn({
    repositoryPath: session.repositoryPath,
    sessionId: session.id,
    turnKey: `claude_${Date.now()}`,
    userPrompt,
    engine: "claude",
  });
  if (!resolved.promptBlock) return base;
  const existing = base?.appendSystemPrompt?.trim();
  const merged = existing
    ? `${existing}\n\n${resolved.promptBlock}`
    : resolved.promptBlock;
  return compactClaudeSpawnCliExtras({
    ...(base ?? {}),
    appendSystemPrompt: merged,
  });
}
