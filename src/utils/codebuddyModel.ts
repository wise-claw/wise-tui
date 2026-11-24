/** Composer 默认：留空表示沿用 codebuddy 当前账号默认模型（不显式下发 model 配置项）。 */
export const CODEBUDDY_DEFAULT_MODEL = "";

export interface CodeBuddyModelRef {
  id: string;
  displayName?: string | null;
  description?: string | null;
}

export function isCodeBuddyAutoModelId(raw: string | null | undefined): boolean {
  const normalized = raw?.trim().toLowerCase() ?? "";
  return !normalized || normalized === "auto" || normalized === "default";
}

const PLAIN_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._+/-]{0,191}$/;

export function isCodeBuddyModelId(
  raw: string | null | undefined,
  knownModels?: readonly CodeBuddyModelRef[],
): boolean {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return false;
  if (isCodeBuddyAutoModelId(trimmed)) return true;
  if (knownModels && knownModels.length > 0) {
    const lower = trimmed.toLowerCase();
    return knownModels.some(
      (item) => item.id === trimmed || item.id.toLowerCase() === lower,
    );
  }
  return PLAIN_MODEL_ID_RE.test(trimmed);
}

/** 选中模型 → `session/set_config_option("model", …)` 的入参；空表示交给 CodeBuddy 默认。 */
export function resolveCodebuddyExecModelId(model: string | null | undefined): string | undefined {
  const trimmed = model?.trim() ?? "";
  if (isCodeBuddyAutoModelId(trimmed)) return undefined;
  return isCodeBuddyModelId(trimmed) ? trimmed : undefined;
}

export function formatCodeBuddyModelLabel(
  modelId: string | null | undefined,
  displayName?: string | null,
  description?: string | null,
): string {
  const v = modelId?.trim() ?? "";
  if (!v) return "默认模型（CodeBuddy 配置）";
  const label = displayName?.replace(/\s+/g, " ").trim();
  const base = label && label !== v ? label : v;
  const desc = description?.replace(/\s+/g, " ").trim();
  if (desc && !base.includes(desc)) {
    return `${base} (${desc})`;
  }
  return base;
}

export function buildCodeBuddyModelPickerOptions(
  models: ReadonlyArray<CodeBuddyModelRef>,
): Array<{ value: string; label: string }> {
  return models.map((item) => ({
    value: item.id,
    label: formatCodeBuddyModelLabel(item.id, item.displayName, item.description),
  }));
}
