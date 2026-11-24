export type SessionExecutionEngine =
  | "claude"
  | "codex"
  | "codex-rpc"
  | "cursor"
  | "deepseek"
  | "codebuddy"
  | "gemini"
  | "opencode"
  | "qoder"
  | "antigravity";

export const SESSION_EXECUTION_ENGINE_LABELS: Record<
  SessionExecutionEngine,
  { title: string; short: string; description: string }
> = {
  claude: {
    title: "Claude Code",
    short: "Claude",
    description: "Anthropic Claude Code CLI（默认）",
  },
  codex: {
    title: "codex",
    short: "codex",
    description: "OpenAI Codex App-Server JSON-RPC（兼容旧配置标识）",
  },
  "codex-rpc": {
    title: "codex",
    short: "codex",
    description: "OpenAI Codex App-Server JSON-RPC",
  },
  cursor: {
    title: "Cursor",
    short: "Cursor",
    description: "Cursor ACP（agent acp）",
  },
  deepseek: {
    title: "DeepSeek Harness",
    short: "DeepSeek",
    description: "DeepSeek Harness CLI（dsh --profile acp）",
  },
  codebuddy: {
    title: "CodeBuddy",
    short: "CodeBuddy",
    description: "腾讯 CodeBuddy CLI（codebuddy --acp，与 WorkBuddy 积分互通）",
  },
  gemini: {
    title: "Gemini CLI",
    short: "Gemini",
    description: "Google Gemini CLI（gemini）",
  },
  opencode: {
    title: "OpenCode",
    short: "OpenCode",
    description: "OpenCode CLI（opencode）",
  },
  qoder: {
    title: "Qoder CLI",
    short: "Qoder",
    description: "Qoder CLI（qodercli -p）",
  },
  antigravity: {
    title: "Antigravity CLI",
    short: "Antigravity",
    description: "Google Antigravity CLI（agy -p）",
  },
};

export const SESSION_EXECUTION_ENGINES = [
  "claude",
  "codex",
  "codex-rpc",
  "cursor",
  "deepseek",
  "codebuddy",
  "gemini",
  "opencode",
  "qoder",
  "antigravity",
] as const satisfies readonly SessionExecutionEngine[];

/** 执行环境对外提供的引擎（Codex CLI 已下线，仅保留 Codex；历史 codex 数据仍可解析）。 */
export const SESSION_EXECUTION_ENGINES_OFFERED = [
  "claude",
  "codex-rpc",
  "cursor",
  "deepseek",
  "codebuddy",
  "gemini",
  "opencode",
  "qoder",
  "antigravity",
] as const satisfies readonly SessionExecutionEngine[];

export function normalizeSessionExecutionEngine(
  raw: string | null | undefined,
): SessionExecutionEngine {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "codex") return "codex-rpc";
  if (normalized === "codex-rpc") return "codex-rpc";
  if (normalized === "cursor") return "cursor";
  if (normalized === "deepseek") return "deepseek";
  if (normalized === "codebuddy" || normalized === "cbc" || normalized === "workbuddy") {
    return "codebuddy";
  }
  if (normalized === "gemini") return "gemini";
  if (normalized === "opencode") return "opencode";
  if (normalized === "qoder") return "qoder";
  if (normalized === "antigravity" || normalized === "agy") return "antigravity";
  return "claude";
}

export function isSessionExecutionEngine(value: string): value is SessionExecutionEngine {
  return (
    value === "claude" ||
    value === "codex" ||
    value === "codex-rpc" ||
    value === "cursor" ||
    value === "deepseek" ||
    value === "codebuddy" ||
    value === "gemini" ||
    value === "opencode" ||
    value === "qoder" ||
    value === "antigravity"
  );
}

/** Legacy Codex CLI IDs are accepted on read; all new configuration uses App-Server. */
export function canonicalExecutionEngineId(id: string): string {
  return id.trim().toLowerCase() === "codex" ? "codex-rpc" : id.trim();
}
export function executionEngineDisplayName(id: string): string {
  const engine = canonicalExecutionEngineId(id);
  return engine === "codex-rpc" ? "codex" : engine;
}
export function executionEngineSelectOptions(ids: readonly string[]) {
  return Array.from(new Set(ids.map(canonicalExecutionEngineId))).map((value) => ({ value, label: executionEngineDisplayName(value) }));
}
