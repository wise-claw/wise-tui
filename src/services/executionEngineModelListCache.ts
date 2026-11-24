import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { ClaudeModelPickerOptions } from "./claude";
import type { CodexModelListItem } from "./codex";
import type { CursorModelListItem } from "./cursorAgent";
import type { OpencodeModelListItem } from "./opencode";
import type { GeminiModelListItem } from "./gemini";
import type { QoderModelListItem } from "./qoder";
import type { AntigravityModelListItem } from "./antigravity";
import type { DeepSeekModelListItem } from "./deepseek";
import type { CodeBuddyModelListItem } from "./codebuddy";
import { createLocalModelPreferenceCache } from "./localModelPreferenceCache";

/**
 * 各执行环境的模型列表缓存。先显示本地缓存，再后台拉取并按差异更新。
 */
export const WISE_EXECUTION_ENGINE_MODEL_LISTS_KEY =
  "wise.executionEngineModelLists.v1";

export type ExecutionEngineModelListKind =
  | "cursor"
  | "codex"
  | "opencode"
  | "gemini"
  | "qoder"
  | "antigravity"
  | "deepseek"
  | "codebuddy"
  | "claude";

const MAX_LIST_ITEMS = 500;
const MAX_CLAUDE_MODELS = 200;
const MAX_ALIASES = 20;
const MAX_TEXT = 512;

export interface ExecutionEngineModelLists {
  cursor?: CursorModelListItem[];
  codex?: CodexModelListItem[];
  opencode?: OpencodeModelListItem[];
  gemini?: GeminiModelListItem[];
  qoder?: QoderModelListItem[];
  antigravity?: AntigravityModelListItem[];
  deepseek?: DeepSeekModelListItem[];
  codebuddy?: CodeBuddyModelListItem[];
  claude?: ClaudeModelPickerOptions;
}

export function executionEngineModelListKind(
  engine: SessionExecutionEngine,
): ExecutionEngineModelListKind | null {
  if (engine === "cursor") return "cursor";
  if (engine === "codex" || engine === "codex-rpc") return "codex";
  if (engine === "opencode") return "opencode";
  if (engine === "gemini") return "gemini";
  if (engine === "qoder") return "qoder";
  if (engine === "antigravity") return "antigravity";
  if (engine === "deepseek") return "deepseek";
  if (engine === "codebuddy") return "codebuddy";
  if (engine === "claude") return "claude";
  return null;
}

function normalizeText(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text && text.length <= max ? text : null;
}

function parseStringArray(value: unknown, maxItems: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const next: string[] = [];
  for (const item of value) {
    if (next.length >= maxItems) break;
    const text = normalizeText(item);
    if (text) next.push(text);
  }
  return next.length > 0 ? next : undefined;
}

function parseModelListItem(raw: unknown): {
  id: string;
  displayName: string;
  description?: string | null;
  aliases?: string[];
  provider?: string | null;
  providerId?: string;
  providerName?: string | null;
} | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = normalizeText(rec.id);
  if (!id) return null;
  const displayName = normalizeText(rec.displayName) ?? id;
  const item: {
    id: string;
    displayName: string;
    description?: string | null;
    aliases?: string[];
    provider?: string | null;
    providerId?: string;
    providerName?: string | null;
  } = { id, displayName };
  if ("description" in rec) {
    const description = normalizeText(rec.description);
    item.description = description;
  }
  const aliases = parseStringArray(rec.aliases, MAX_ALIASES);
  if (aliases) item.aliases = aliases;
  if ("provider" in rec) item.provider = normalizeText(rec.provider);
  const providerId = normalizeText(rec.providerId);
  if (providerId) item.providerId = providerId;
  if ("providerName" in rec) item.providerName = normalizeText(rec.providerName);
  return item;
}

function parseModelList(raw: unknown): ReturnType<typeof parseModelListItem>[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const next: NonNullable<ReturnType<typeof parseModelListItem>>[] = [];
  for (const item of raw) {
    if (next.length >= MAX_LIST_ITEMS) break;
    const parsed = parseModelListItem(item);
    if (parsed) next.push(parsed);
  }
  return next.length > 0 ? next : undefined;
}

function parseClaudePicker(raw: unknown): ClaudeModelPickerOptions | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const defaultModel = normalizeText(rec.defaultModel);
  const availableModels = parseStringArray(rec.availableModels, MAX_CLAUDE_MODELS) ?? [];
  if (!defaultModel && availableModels.length === 0) return undefined;
  return { defaultModel: defaultModel ?? null, availableModels };
}

function parseLists(raw: string | null): ExecutionEngineModelLists {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    const next: ExecutionEngineModelLists = {};
    const cursor = parseModelList(rec.cursor) as CursorModelListItem[] | undefined;
    if (cursor) next.cursor = cursor;
    const codex = parseModelList(rec.codex) as CodexModelListItem[] | undefined;
    if (codex) next.codex = codex;
    const opencode = parseModelList(rec.opencode) as OpencodeModelListItem[] | undefined;
    if (opencode) next.opencode = opencode;
    const gemini = parseModelList(rec.gemini) as GeminiModelListItem[] | undefined;
    if (gemini) next.gemini = gemini;
    const qoder = parseModelList(rec.qoder) as QoderModelListItem[] | undefined;
    if (qoder) next.qoder = qoder;
    const antigravity = parseModelList(rec.antigravity) as AntigravityModelListItem[] | undefined;
    if (antigravity) next.antigravity = antigravity;
    const deepseek = parseModelList(rec.deepseek) as DeepSeekModelListItem[] | undefined;
    if (deepseek) next.deepseek = deepseek;
    const codebuddy = parseModelList(rec.codebuddy) as CodeBuddyModelListItem[] | undefined;
    if (codebuddy) next.codebuddy = codebuddy;
    const claude = parseClaudePicker(rec.claude);
    if (claude) next.claude = claude;
    return next;
  } catch {
    return {};
  }
}

function cloneLists(lists: ExecutionEngineModelLists): ExecutionEngineModelLists {
  return {
    ...(lists.cursor ? { cursor: lists.cursor.slice() } : {}),
    ...(lists.codex ? { codex: lists.codex.slice() } : {}),
    ...(lists.opencode ? { opencode: lists.opencode.slice() } : {}),
    ...(lists.gemini ? { gemini: lists.gemini.slice() } : {}),
    ...(lists.qoder ? { qoder: lists.qoder.slice() } : {}),
    ...(lists.antigravity ? { antigravity: lists.antigravity.slice() } : {}),
    ...(lists.deepseek ? { deepseek: lists.deepseek.slice() } : {}),
    ...(lists.codebuddy ? { codebuddy: lists.codebuddy.slice() } : {}),
    ...(lists.claude
      ? {
          claude: {
            defaultModel: lists.claude.defaultModel,
            availableModels: lists.claude.availableModels.slice(),
          },
        }
      : {}),
  };
}

const lists = createLocalModelPreferenceCache(WISE_EXECUTION_ENGINE_MODEL_LISTS_KEY, parseLists);

export async function loadExecutionEngineModelLists(): Promise<ExecutionEngineModelLists> {
  return cloneLists(await lists.load());
}

export function resetExecutionEngineModelListsForTests(): void {
  lists.reset();
}

export function getCachedCursorModels(): CursorModelListItem[] | null {
  const cachedLists = lists.read();
  return cachedLists.cursor?.length ? cachedLists.cursor.slice() : null;
}

export function getCachedCodexModels(): CodexModelListItem[] | null {
  const cachedLists = lists.read();
  return cachedLists.codex?.length ? cachedLists.codex.slice() : null;
}

export function getCachedOpencodeModels(): OpencodeModelListItem[] | null {
  const cachedLists = lists.read();
  return cachedLists.opencode?.length ? cachedLists.opencode.slice() : null;
}

export function getCachedGeminiModels(): GeminiModelListItem[] | null {
  const cachedLists = lists.read();
  return cachedLists.gemini?.length ? cachedLists.gemini.slice() : null;
}

export function getCachedQoderModels(): QoderModelListItem[] | null {
  const cachedLists = lists.read();
  return cachedLists.qoder?.length ? cachedLists.qoder.slice() : null;
}

export function getCachedAntigravityModels(): AntigravityModelListItem[] | null {
  const cachedLists = lists.read();
  return cachedLists.antigravity?.length ? cachedLists.antigravity.slice() : null;
}

export function getCachedDeepseekModels(): DeepSeekModelListItem[] | null {
  const cachedLists = lists.read();
  return cachedLists.deepseek?.length ? cachedLists.deepseek.slice() : null;
}

export function getCachedCodebuddyModels(): CodeBuddyModelListItem[] | null {
  const cachedLists = lists.read();
  return cachedLists.codebuddy?.length ? cachedLists.codebuddy.slice() : null;
}

export function getCachedClaudeModelPickerOptions(): ClaudeModelPickerOptions | null {
  const cachedLists = lists.read();
  return cachedLists.claude
    ? {
        defaultModel: cachedLists.claude.defaultModel,
        availableModels: cachedLists.claude.availableModels.slice(),
      }
    : null;
}

/** 空列表视为拉取失败，保留已有缓存，避免把可用模型冲掉。 */
export async function saveCachedCursorModels(items: CursorModelListItem[]): Promise<void> {
  const parsed = parseModelList(items) as CursorModelListItem[] | undefined;
  if (!parsed) return;
  await lists.update("cursor", parsed);
}

export async function saveCachedCodexModels(items: CodexModelListItem[]): Promise<void> {
  const parsed = parseModelList(items) as CodexModelListItem[] | undefined;
  if (!parsed) return;
  await lists.update("codex", parsed);
}

export async function saveCachedOpencodeModels(items: OpencodeModelListItem[]): Promise<void> {
  const parsed = parseModelList(items) as OpencodeModelListItem[] | undefined;
  if (!parsed) return;
  await lists.update("opencode", parsed);
}

export async function saveCachedGeminiModels(items: GeminiModelListItem[]): Promise<void> {
  const parsed = parseModelList(items) as GeminiModelListItem[] | undefined;
  if (!parsed) return;
  await lists.update("gemini", parsed);
}

export async function saveCachedQoderModels(items: QoderModelListItem[]): Promise<void> {
  const parsed = parseModelList(items) as QoderModelListItem[] | undefined;
  if (!parsed) return;
  await lists.update("qoder", parsed);
}

export async function saveCachedAntigravityModels(items: AntigravityModelListItem[]): Promise<void> {
  const parsed = parseModelList(items) as AntigravityModelListItem[] | undefined;
  if (!parsed) return;
  await lists.update("antigravity", parsed);
}

export async function saveCachedDeepseekModels(items: DeepSeekModelListItem[]): Promise<void> {
  const parsed = parseModelList(items) as DeepSeekModelListItem[] | undefined;
  if (!parsed) return;
  await lists.update("deepseek", parsed);
}

export async function saveCachedCodebuddyModels(items: CodeBuddyModelListItem[]): Promise<void> {
  const parsed = parseModelList(items) as CodeBuddyModelListItem[] | undefined;
  if (!parsed) return;
  await lists.update("codebuddy", parsed);
}

export async function saveCachedClaudeModelPickerOptions(
  options: ClaudeModelPickerOptions,
): Promise<void> {
  const parsed = parseClaudePicker(options);
  if (!parsed) return;
  await lists.update("claude", parsed);
}
