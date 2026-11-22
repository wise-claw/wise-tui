/** Composer 默认：Antigravity CLI 自动选择模型。 */
export const ANTIGRAVITY_DEFAULT_MODEL = "auto";

export interface AntigravityModelRef {
  id: string;
  displayName?: string;
}

/** 文档内置常用模型；CLI 未登录或离线时也能切换。 */
export const ANTIGRAVITY_BUILTIN_MODELS: ReadonlyArray<AntigravityModelRef> = [
  { id: "auto", displayName: "默认模型（Auto）" },
  { id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)" },
  { id: "gemini-4-carbon-high", displayName: "Gemini 4 Carbon (High)" },
  { id: "gemini-3.8-flash-high", displayName: "Gemini 3.8 Flash (High)" },
  { id: "gemini-3.1-pro-high", displayName: "Gemini 3.1 Pro (High)" },
];

const ANTIGRAVITY_BUILTIN_IDS = new Set(ANTIGRAVITY_BUILTIN_MODELS.map((item) => item.id));

export function isAntigravityAutoModelId(raw: string | null | undefined): boolean {
  const normalized = raw?.trim().toLowerCase() ?? "";
  return !normalized || normalized === "auto" || normalized === "default";
}

/** 判断是否可作为 `agy --model` 传入的模型 id。 */
export function isAntigravityModelId(
  raw: string | null | undefined,
  knownModels?: readonly AntigravityModelRef[],
): boolean {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return false;
  const normalized = trimmed.toLowerCase();
  if (isAntigravityAutoModelId(normalized) || ANTIGRAVITY_BUILTIN_IDS.has(normalized)) return true;
  if (knownModels && knownModels.length > 0) {
    return knownModels.some((item) => item.id === trimmed || item.id.toLowerCase() === normalized);
  }
  if (
    /^(claude-|sonnet|opus|haiku|gpt-|o1|o3|o4|composer-)/i.test(trimmed) ||
    trimmed.includes("/")
  ) {
    return false;
  }
  return /^[A-Za-z0-9][A-Za-z0-9._+-]{1,127}$/.test(trimmed);
}

export function formatAntigravityModelLabel(modelId: string, displayName?: string | null): string {
  const v = modelId.trim();
  if (!v || isAntigravityAutoModelId(v)) {
    return ANTIGRAVITY_BUILTIN_MODELS[0]?.displayName ?? "默认模型（Auto）";
  }
  const label = displayName?.replace(/\s+/g, " ").trim();
  if (label && label !== v) return label;
  const builtin = ANTIGRAVITY_BUILTIN_MODELS.find((item) => item.id === v.toLowerCase());
  if (builtin?.displayName) return builtin.displayName;
  return v;
}

export function buildAntigravityModelPickerOptions(
  models: ReadonlyArray<{ id: string; displayName?: string | null }>,
): Array<{ value: string; label: string }> {
  const seen = new Set<string>();
  const opts: Array<{ value: string; label: string }> = [];
  const push = (id: string, displayName?: string | null) => {
    const value = id.trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    opts.push({ value, label: formatAntigravityModelLabel(value, displayName) });
  };
  for (const preset of ANTIGRAVITY_BUILTIN_MODELS) {
    push(preset.id, preset.displayName);
  }
  for (const item of models) {
    if (isAntigravityAutoModelId(item.id) || ANTIGRAVITY_BUILTIN_IDS.has(item.id.trim().toLowerCase())) {
      continue;
    }
    push(item.id, item.displayName);
  }
  return opts;
}

/** Composer 模型下拉过滤：匹配 id 与展示名（大小写不敏感）。 */
export function matchesAntigravityModelPickerFilter(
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

/** 解析传给 `agy --model` 的值；auto/default/空则不传。 */
export function resolveAntigravityExecModelId(sessionModel?: string | null): string | undefined {
  const session = sessionModel?.trim();
  if (!session || isAntigravityAutoModelId(session)) return undefined;
  return session;
}
