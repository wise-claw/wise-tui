import {
  canonicalExecutionEngineId,
  SESSION_EXECUTION_ENGINES_OFFERED,
  type SessionExecutionEngine,
} from "../../constants/sessionExecutionEngine";
import type { Repository } from "../../types";

export type RepoMatchResult =
  | { kind: "matched"; repository: Repository }
  | { kind: "unbind" }
  | { kind: "ambiguous"; query: string; candidates: Repository[] }
  | { kind: "not_found"; query: string };

export type EngineMatchResult =
  | { kind: "matched"; engineId: SessionExecutionEngine }
  | { kind: "not_found"; query: string };

export interface ParsedBotChatConfigCommand {
  /** Original raw message submitted by the user */
  rawText: string;
  /** Optional target member names mentioned (e.g. `@总管协调员` in Team Bot) */
  targetMemberNames: string[];
  /** Whether the user explicitly asked to apply to all team members */
  applyToAllMembers: boolean;
  /** Engine change intent, if any */
  engineIntent?:
    | { kind: "set"; engineId: SessionExecutionEngine }
    | { kind: "pick"; query?: string };
  /** Repository directory change intent, if any */
  repoIntent?:
    | { kind: "bind"; repository: Repository }
    | { kind: "unbind" }
    | { kind: "pick"; query?: string; candidates?: Repository[] };
}

const ENGINE_ALIASES: Array<{ engineId: SessionExecutionEngine; aliases: string[] }> = [
  {
    engineId: "claude",
    aliases: ["claude code", "claude-code", "claudecode", "claude", "cc"],
  },
  {
    engineId: "codex-rpc",
    aliases: ["openai codex", "codex-rpc", "codex rpc", "codex", "cx"],
  },
  {
    engineId: "antigravity",
    aliases: ["antigravity cli", "antigravity", "agy", "ag"],
  },
  {
    engineId: "cursor",
    aliases: ["cursor acp", "cursor", "cr"],
  },
  {
    engineId: "deepseek",
    aliases: ["deepseek harness", "deepseek", "dsh", "ds"],
  },
  {
    engineId: "codebuddy",
    aliases: ["code buddy", "codebuddy", "workbuddy", "cbc", "cb"],
  },
  {
    engineId: "opencode",
    aliases: ["open code", "opencode", "oc"],
  },
  {
    engineId: "qoder",
    aliases: ["qoder cli", "qodercli", "qoder", "qd"],
  },
];

const UNBIND_REPO_TOKENS = new Set([
  "无",
  "空",
  "清空",
  "解绑",
  "取消",
  "取消关联",
  "取消绑定",
  "解除绑定",
  "解除关联",
  "不绑定",
  "不关联",
  "移除",
  "独立工作区",
  "独立空间",
  "独立 bot 工作区",
  "仅使用独立 bot 工作区",
  "全局",
  "全局空间",
  "全局协作空间",
  "团队全局空间",
  "none",
  "null",
  "clear",
  "unbind",
  "detach",
  "reset",
  "global",
]);

function stripEdgePunctuation(value: string): string {
  return value
    .trim()
    .replace(/^[「『"'"`(\[（【\s:：=]+/, "")
    .replace(/[」』"'"`)\]）】\s。！!，,；;]+$/, "")
    .trim();
}

export function matchExecutionEngineToken(raw: string): EngineMatchResult {
  const cleaned = stripEdgePunctuation(raw).toLowerCase();
  if (!cleaned) return { kind: "not_found", query: raw.trim() };

  for (const entry of ENGINE_ALIASES) {
    for (const alias of entry.aliases) {
      if (cleaned === alias) {
        return { kind: "matched", engineId: entry.engineId };
      }
    }
  }
  return { kind: "not_found", query: stripEdgePunctuation(raw) };
}

function normalizePathForMatch(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function pathBasename(p: string): string {
  const normalized = normalizePathForMatch(p);
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function matchRepositoryToken(
  raw: string,
  repositories: readonly Repository[],
): RepoMatchResult {
  const cleaned = stripEdgePunctuation(raw);
  const lowered = cleaned.toLowerCase();
  if (!lowered) return { kind: "not_found", query: raw.trim() };
  if (UNBIND_REPO_TOKENS.has(lowered)) {
    return { kind: "unbind" };
  }

  const normalizedQueryPath = normalizePathForMatch(cleaned);

  // 1. Exact match on displayName, name, or full path
  for (const repo of repositories) {
    const display = repo.displayName?.trim().toLowerCase();
    const name = repo.name.trim().toLowerCase();
    const fullPath = normalizePathForMatch(repo.path);
    if (
      (display && display === lowered) ||
      name === lowered ||
      (fullPath && fullPath === normalizedQueryPath)
    ) {
      return { kind: "matched", repository: repo };
    }
  }

  // 2. Exact match on path basename
  const basenameMatches = repositories.filter((repo) => pathBasename(repo.path) === lowered);
  if (basenameMatches.length === 1) {
    return { kind: "matched", repository: basenameMatches[0]! };
  }
  if (basenameMatches.length > 1) {
    return { kind: "ambiguous", query: cleaned, candidates: basenameMatches };
  }

  // 3. Partial substring match on displayName, name, or path
  const partialMatches = repositories.filter((repo) => {
    const display = repo.displayName?.trim().toLowerCase() ?? "";
    const name = repo.name.trim().toLowerCase();
    const fullPath = normalizePathForMatch(repo.path);
    return (
      display.includes(lowered) ||
      name.includes(lowered) ||
      fullPath.includes(normalizedQueryPath)
    );
  });
  if (partialMatches.length === 1) {
    return { kind: "matched", repository: partialMatches[0]! };
  }
  if (partialMatches.length > 1) {
    return { kind: "ambiguous", query: cleaned, candidates: partialMatches };
  }

  return { kind: "not_found", query: cleaned };
}

function extractLeadingMentions(
  input: string,
  knownMemberNames: readonly string[],
): { rest: string; targetMemberNames: string[] } {
  let rest = input.trim();
  const targetMemberNames: string[] = [];
  const sortedKnown = [...knownMemberNames].sort((a, b) => b.length - a.length);

  // Match leading @mention(s) or `把/将 @mention 的`
  const prefixMatch = rest.match(/^(?:请|帮我|麻烦)?(?:把|将)?\s*/);
  const leadingPrefixLen = prefixMatch ? prefixMatch[0].length : 0;
  let cursor = rest.slice(leadingPrefixLen);

  let foundAny = false;
  while (cursor.startsWith("@") || cursor.startsWith("＠")) {
    const afterAt = cursor.slice(1);
    const knownHit = sortedKnown.find((name) => afterAt.startsWith(name));
    if (knownHit) {
      targetMemberNames.push(knownHit);
      cursor = afterAt.slice(knownHit.length).replace(/^[\s,，、的]+/, "");
      foundAny = true;
      continue;
    }
    const tokenMatch = afterAt.match(/^([^\s,，、:：的]+)/);
    if (tokenMatch) {
      targetMemberNames.push(tokenMatch[1]!);
      cursor = afterAt.slice(tokenMatch[0].length).replace(/^[\s,，、的]+/, "");
      foundAny = true;
      continue;
    }
    break;
  }

  if (foundAny) {
    rest = cursor.trim();
  }
  return { rest, targetMemberNames };
}

function parseSlashCommand(
  text: string,
  repositories: readonly Repository[],
): ParsedBotChatConfigCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;

  const match = trimmed.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const cmd = match[1]!.toLowerCase();
  const arg = (match[2] ?? "").trim();

  if (cmd === "env" || cmd === "engine" || cmd === "环境" || cmd === "执行环境") {
    if (!arg) {
      return {
        rawText: text,
        targetMemberNames: [],
        applyToAllMembers: false,
        engineIntent: { kind: "pick" },
      };
    }
    const eng = matchExecutionEngineToken(arg);
    return {
      rawText: text,
      targetMemberNames: [],
      applyToAllMembers: false,
      engineIntent:
        eng.kind === "matched"
          ? { kind: "set", engineId: eng.engineId }
          : { kind: "pick", query: eng.query },
    };
  }

  if (
    cmd === "repo" ||
    cmd === "dir" ||
    cmd === "workspace" ||
    cmd === "仓库" ||
    cmd === "目录" ||
    cmd === "作用目录" ||
    cmd === "仓库目录"
  ) {
    if (!arg) {
      return {
        rawText: text,
        targetMemberNames: [],
        applyToAllMembers: false,
        repoIntent: { kind: "pick" },
      };
    }
    const repo = matchRepositoryToken(arg, repositories);
    if (repo.kind === "matched") {
      return {
        rawText: text,
        targetMemberNames: [],
        applyToAllMembers: false,
        repoIntent: { kind: "bind", repository: repo.repository },
      };
    }
    if (repo.kind === "unbind") {
      return {
        rawText: text,
        targetMemberNames: [],
        applyToAllMembers: false,
        repoIntent: { kind: "unbind" },
      };
    }
    return {
      rawText: text,
      targetMemberNames: [],
      applyToAllMembers: false,
      repoIntent: {
        kind: "pick",
        query: repo.query,
        candidates: repo.kind === "ambiguous" ? repo.candidates : undefined,
      },
    };
  }

  return null;
}

const ACTION_VERB_RE =
  "(?:切换|切到|切回|切为|切成为|改为|改成|改到|改用|换为|换成|换用|调整|修改|设置|设为|绑定|关联|指定|使用|switch|change|set|use|bind|attach|link)";
const UNBIND_VERB_RE = "(?:解绑|取消绑定|取消关联|解除绑定|解除关联|清空|移除|unbind|detach|clear)";
const ENGINE_NOUN_RE = "(?:执行环境|运行环境|执行引擎|引擎|环境|engine|runtime)";
const REPO_NOUN_RE =
  "(?:仓库目录|作用目录|工作目录|项目目录|本地目录|项目仓库|仓库|工作区|repository|workspace|directory|repo|dir|cwd)";

function parseClause(
  clause: string,
  repositories: readonly Repository[],
): {
  engineIntent?: ParsedBotChatConfigCommand["engineIntent"];
  repoIntent?: ParsedBotChatConfigCommand["repoIntent"];
  matched: boolean;
} {
  const cleaned = clause
    .trim()
    .replace(/^(?:请|帮我|帮忙|麻烦|现在|顺便|同时|并且|并|再|然后)+\s*/, "")
    .replace(/[。！!]+$/, "")
    .trim();
  if (!cleaned) return { matched: false };

  // 1. Both subjects requested with no values: e.g. "调整执行环境和仓库目录" / "切换执行环境、仓库目录"
  const bothPickerRe = new RegExp(
    `^(?:${ACTION_VERB_RE})?(?:一下|下)?(?:当前|这个|该)?(?:bot|成员|全员|团队)?(?:的)?${ENGINE_NOUN_RE}\\s*(?:和|与|及|、|跟|and)\\s*${REPO_NOUN_RE}$`,
    "i",
  );
  const bothPickerReverseRe = new RegExp(
    `^(?:${ACTION_VERB_RE})?(?:一下|下)?(?:当前|这个|该)?(?:bot|成员|全员|团队)?(?:的)?${REPO_NOUN_RE}\\s*(?:和|与|及|、|跟|and)\\s*${ENGINE_NOUN_RE}$`,
    "i",
  );
  if (bothPickerRe.test(cleaned) || bothPickerReverseRe.test(cleaned)) {
    return {
      matched: true,
      engineIntent: { kind: "pick" },
      repoIntent: { kind: "pick" },
    };
  }

  // 2. Unbind repository explicitly: e.g. "解绑仓库" / "取消关联仓库目录" / "切换为独立工作区" / "切换为全局空间"
  const unbindRepoRe = new RegExp(
    `^(?:${UNBIND_VERB_RE})(?:当前|这个|该)?(?:bot|团队)?(?:的)?(?:${REPO_NOUN_RE})$`,
    "i",
  );
  const switchStandaloneRe =
    /^(?:切换|切回|切到|改为|改成|改回|设为|调整|使用)(?:为|成|到)?(?:独立工作区|独立空间|仅使用独立\s*bot\s*工作区|全局空间|全局协作空间|团队全局空间)$/i;
  if (unbindRepoRe.test(cleaned) || switchStandaloneRe.test(cleaned)) {
    return { matched: true, repoIntent: { kind: "unbind" } };
  }

  // 3. Picker-only requests without target value:
  //    - "切换执行环境" / "换个引擎" / "把执行环境调整一下"
  const enginePickerOnlyRe = new RegExp(
    `^(?:(?:${ACTION_VERB_RE}|换)(?:一下|下|一个|个)?(?:当前|这个|该)?(?:所有成员|全员|团队成员|成员|bot)?(?:的)?${ENGINE_NOUN_RE}|(?:把|将)?(?:当前|这个|该)?(?:所有成员|全员|团队成员|成员|bot)?(?:的)?${ENGINE_NOUN_RE}(?:${ACTION_VERB_RE}|换)(?:一下|下)?)$`,
    "i",
  );
  if (enginePickerOnlyRe.test(cleaned)) {
    return { matched: true, engineIntent: { kind: "pick" } };
  }

  const repoPickerOnlyRe = new RegExp(
    `^(?:(?:${ACTION_VERB_RE}|换)(?:一下|下|一个|个)?(?:当前|这个|该)?(?:团队|bot)?(?:的)?${REPO_NOUN_RE}|(?:把|将)?(?:当前|这个|该)?(?:团队|bot)?(?:的)?${REPO_NOUN_RE}(?:${ACTION_VERB_RE}|换)(?:一下|下)?)$`,
    "i",
  );
  if (repoPickerOnlyRe.test(cleaned)) {
    return { matched: true, repoIntent: { kind: "pick" } };
  }

  // 4. Explicit engine clause with value:
  //    - "把执行环境改成 Codex" / "执行环境改为 Codex" / "切换执行环境为 Codex" / "执行环境: Codex"
  const engineWithValuePatterns = [
    new RegExp(
      `^(?:把|将)?(?:当前|这个|该)?(?:所有成员|全员|团队成员|成员|bot)?(?:的)?${ENGINE_NOUN_RE}\\s*(?:${ACTION_VERB_RE})?\\s*(?:为|成|到|成是|是|:|：|=|\\s+)?\\s*(.+)$`,
      "i",
    ),
    new RegExp(
      `^(?:${ACTION_VERB_RE})(?:当前|这个|该)?(?:所有成员|全员|团队成员|成员|bot)?(?:的)?${ENGINE_NOUN_RE}\\s*(?:为|成|到|:|：|=|\\s+)?\\s*(.+)$`,
      "i",
    ),
  ];
  for (const re of engineWithValuePatterns) {
    const m = cleaned.match(re);
    if (m && m[1]) {
      const val = stripEdgePunctuation(m[1]);
      if (val) {
        const eng = matchExecutionEngineToken(val);
        return {
          matched: true,
          engineIntent:
            eng.kind === "matched"
              ? { kind: "set", engineId: eng.engineId }
              : { kind: "pick", query: eng.query },
        };
      }
    }
  }

  // 5. Explicit repository clause with value:
  //    - "把仓库目录切到 wise-tui" / "关联仓库 wise-tui" / "绑定目录 /path/to/repo" / "作用目录: wise-tui"
  const repoWithValuePatterns = [
    new RegExp(
      `^(?:把|将)?(?:当前|这个|该)?(?:团队|bot)?(?:的)?${REPO_NOUN_RE}\\s*(?:${ACTION_VERB_RE})?\\s*(?:为|成|到|:|：|=|\\s+)?\\s*(.+)$`,
      "i",
    ),
    new RegExp(
      `^(?:${ACTION_VERB_RE})(?:当前|这个|该)?(?:团队|bot)?(?:的)?${REPO_NOUN_RE}\\s*(?:为|成|到|:|：|=|\\s+)?\\s*(.+)$`,
      "i",
    ),
  ];
  for (const re of repoWithValuePatterns) {
    const m = cleaned.match(re);
    if (m && m[1]) {
      const val = stripEdgePunctuation(m[1]);
      if (val) {
        const matchedRepo = matchRepositoryToken(val, repositories);
        if (matchedRepo.kind === "matched") {
          return { matched: true, repoIntent: { kind: "bind", repository: matchedRepo.repository } };
        }
        if (matchedRepo.kind === "unbind") {
          return { matched: true, repoIntent: { kind: "unbind" } };
        }
        return {
          matched: true,
          repoIntent: {
            kind: "pick",
            query: matchedRepo.query,
            candidates: matchedRepo.kind === "ambiguous" ? matchedRepo.candidates : undefined,
          },
        };
      }
    }
  }

  // 7. Concise verb + engine shorthand: e.g. "改用 Codex" / "切换到 Antigravity" / "换用 Cursor"
  const shortEngineRe =
    /^(?:切换|切到|切回|改为|改成|改用|换为|换成|换用|使用|用|switch\s+to|use)\s*(?:为|成|到)?\s*(.+)$/i;
  const shortEngineMatch = cleaned.match(shortEngineRe);
  if (shortEngineMatch && shortEngineMatch[1]) {
    const eng = matchExecutionEngineToken(shortEngineMatch[1]);
    if (eng.kind === "matched") {
      return { matched: true, engineIntent: { kind: "set", engineId: eng.engineId } };
    }
  }

  return { matched: false };
}

/**
 * Parse a chat message to detect whether the user is asking to adjust the Bot / Team
 * execution environment (`engineId`) and/or bound repository directory (`repositoryId`).
 *
 * Returns `null` for ordinary task/chat messages so normal conversations are never hijacked.
 */
export function parseBotChatConfigCommand(
  text: string,
  options: {
    repositories: readonly Repository[];
    knownMemberNames?: readonly string[];
  },
): ParsedBotChatConfigCommand | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 1. Slash commands always take precedence
  const slash = parseSlashCommand(trimmed, options.repositories);
  if (slash) return slash;

  // 2. Guardrails against hijacking long prompts, code snippets, or questions
  if (trimmed.length > 140) return null;
  if (trimmed.includes("```") || /[?？]$/.test(trimmed)) return null;

  const { rest, targetMemberNames } = extractLeadingMentions(
    trimmed,
    options.knownMemberNames ?? [],
  );
  const applyToAllMembers = /(?:全员|所有成员|全部成员|全体成员|所有\s*bot)/i.test(rest);

  // Split into short clauses (e.g. "把执行环境改成 Codex，仓库目录切到 wise-tui")
  const rawClauses = rest
    .split(/[，,；;\n]+/)
    .map((c) => c.trim())
    .filter(Boolean);
  if (rawClauses.length === 0 || rawClauses.length > 3) return null;

  let engineIntent: ParsedBotChatConfigCommand["engineIntent"];
  let repoIntent: ParsedBotChatConfigCommand["repoIntent"];

  // Every clause must be a recognized config clause; otherwise treat as a normal prompt
  // (prevents hijacking messages like "切换到 Codex，然后帮我重构整个登录模块").
  for (const clause of rawClauses) {
    const parsed = parseClause(clause, options.repositories);
    if (!parsed.matched) {
      return null;
    }
    if (parsed.engineIntent) engineIntent = parsed.engineIntent;
    if (parsed.repoIntent) repoIntent = parsed.repoIntent;
  }

  if (!engineIntent && !repoIntent) return null;

  return {
    rawText: text,
    targetMemberNames,
    applyToAllMembers,
    engineIntent,
    repoIntent,
  };
}

export function getOfferedExecutionEngines(
  availableEngines?: readonly string[],
): SessionExecutionEngine[] {
  if (availableEngines && availableEngines.length > 0) {
    const normalized = availableEngines.map(
      (id) => canonicalExecutionEngineId(id) as SessionExecutionEngine,
    );
    return Array.from(new Set(normalized));
  }
  return [...SESSION_EXECUTION_ENGINES_OFFERED];
}
