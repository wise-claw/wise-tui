/** Composer 默认：Gemini CLI 智能路由（Auto）。 */
export const GEMINI_DEFAULT_MODEL = "auto";

export interface GeminiModelRef {
  id: string;
  displayName?: string;
}

/** Gemini CLI 内置模型选项；未登录或离线时也可正常切换。 */
export const GEMINI_BUILTIN_MODELS: ReadonlyArray<GeminiModelRef> = [
  { id: "auto", displayName: "智能路由（Auto）" },
  { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro" },
  { id: "gemini-2.5-flash", displayName: "Gemini 2.5 Flash" },
  { id: "gemini-2.5-flash-lite", displayName: "Gemini 2.5 Flash-Lite" },
  { id: "gemini-3-pro-preview", displayName: "Gemini 3 Pro Preview" },
  { id: "gemini-3-flash-preview", displayName: "Gemini 3 Flash Preview" },
];

const GEMINI_BUILTIN_IDS = new Set(GEMINI_BUILTIN_MODELS.map((item) => item.id));
const GEMINI_ALIAS_IDS = new Set(["pro", "flash", "flash-lite"]);

export function isGeminiAutoModelId(raw: string | null | undefined): boolean {
  const normalized = raw?.trim().toLowerCase() ?? "";
  return !normalized || normalized === "auto" || normalized === "default";
}

/** 判断是否可作为 `gemini --model` 传入的模型 id。 */
export function isGeminiModelId(
  raw: string | null | undefined,
  knownModels?: readonly GeminiModelRef[],
): boolean {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return false;
  const normalized = trimmed.toLowerCase();
  if (
    isGeminiAutoModelId(normalized) ||
    GEMINI_BUILTIN_IDS.has(normalized) ||
    GEMINI_ALIAS_IDS.has(normalized)
  ) {
    return true;
  }
  if (knownModels && knownModels.length > 0) {
    return knownModels.some((item) => item.id === trimmed || item.id.toLowerCase() === normalized);
  }
  // 拒绝明显属于 Claude / Codex / Cursor 档案的 id，避免跨引擎切换残留错误模型。
  if (
    /^(claude-|sonnet|opus|haiku|gpt-|o1|o3|o4|composer-)/i.test(trimmed) ||
    trimmed.includes("/")
  ) {
    return false;
  }
  return /^gemini-[A-Za-z0-9._-]{1,120}$/i.test(trimmed);
}

export function formatGeminiModelLabel(modelId: string, displayName?: string | null): string {
  const v = modelId.trim();
  if (!v || isGeminiAutoModelId(v)) {
    return GEMINI_BUILTIN_MODELS[0]?.displayName ?? "智能路由（Auto）";
  }
  const label = displayName?.replace(/\s+/g, " ").trim();
  if (label && label !== v) return label;
  const builtin = GEMINI_BUILTIN_MODELS.find((item) => item.id === v.toLowerCase());
  if (builtin?.displayName) return builtin.displayName;
  return v;
}

export function buildGeminiModelPickerOptions(
  models: ReadonlyArray<{ id: string; displayName?: string | null }>,
): Array<{ value: string; label: string }> {
  const seen = new Set<string>();
  const opts: Array<{ value: string; label: string }> = [];
  const push = (id: string, displayName?: string | null) => {
    const value = id.trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    opts.push({ value, label: formatGeminiModelLabel(value, displayName) });
  };
  for (const item of GEMINI_BUILTIN_MODELS) {
    push(item.id, item.displayName);
  }
  for (const item of models) {
    if (isGeminiAutoModelId(item.id) || GEMINI_BUILTIN_IDS.has(item.id.trim().toLowerCase())) continue;
    push(item.id, item.displayName);
  }
  return opts;
}

/** Composer 模型下拉过滤：匹配 id 与展示名（大小写不敏感）。 */
export function matchesGeminiModelPickerFilter(
  query: string,
  option: { value: string; label: string },
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return (
    option.value.toLowerCase().includes(needle) ||
    option.label.toLowerCase().includes(needle)
  );
}

/** 解析传给 `gemini --model` 的值；auto/default/空则不传。 */
export function resolveGeminiExecModelId(sessionModel?: string | null): string | undefined {
  const session = sessionModel?.trim();
  if (!session || isGeminiAutoModelId(session)) return undefined;
  return session;
}
