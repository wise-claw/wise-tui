/**
 * Antigravity CLI（`agy -p`）启动默认权限/沙箱设置的纯逻辑工具。
 *
 * 与 Rust 侧 `AntigravityDefaultSettings`（camelCase serde）对应：
 * - `auto`：`--mode auto` + 默认 `--sandbox`（终端沙箱内自动放行）
 * - `accept-edits`：`--mode accept-edits`（自动批准工作区编辑，命令遵循 CLI 规则）
 * - `plan`：`--mode plan`（只读规划，不直接改仓库）
 * - `full`：`--dangerously-skip-permissions`（完全访问；与未设置时后端默认一致）
 * - `custom`：不注入模式参数，完全遵循 `~/.gemini/antigravity-cli/settings.json`
 */

export const ANTIGRAVITY_PERMISSION_MODES = [
  "auto",
  "accept-edits",
  "plan",
  "full",
  "custom",
] as const;

export type AntigravityPermissionMode = (typeof ANTIGRAVITY_PERMISSION_MODES)[number];

const MODE_SET = new Set<string>(ANTIGRAVITY_PERMISSION_MODES);

export function parseAntigravityDefaultSettings(text: string): Record<string, unknown> | null {
  const t = text.trim();
  if (!t) return {};
  let obj: unknown;
  try {
    obj = JSON.parse(t);
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return null;
  return obj as Record<string, unknown>;
}

export function extractAntigravityPermissionMode(text: string): AntigravityPermissionMode | null {
  const obj = parseAntigravityDefaultSettings(text);
  if (!obj) return null;
  const v = obj["permissionMode"];
  return typeof v === "string" && MODE_SET.has(v) ? (v as AntigravityPermissionMode) : null;
}

/** 未显式配置时默认 `full`，与后端非交互 `-p` 历史行为保持一致。 */
export function resolveEffectiveAntigravityPermissionMode(text: string): AntigravityPermissionMode {
  return extractAntigravityPermissionMode(text) ?? "full";
}

export function extractAntigravitySandbox(text: string): boolean | null {
  const obj = parseAntigravityDefaultSettings(text);
  if (!obj) return null;
  const v = obj["sandbox"];
  return typeof v === "boolean" ? v : null;
}

/** `auto` 模式默认启用终端沙箱；其余模式默认关闭，除非用户显式开启。 */
export function resolveEffectiveAntigravitySandbox(text: string): boolean {
  const explicit = extractAntigravitySandbox(text);
  if (explicit !== null) return explicit;
  return resolveEffectiveAntigravityPermissionMode(text) === "auto";
}

export function serializeAntigravityDefaultSettings(
  permissionMode: AntigravityPermissionMode | null,
  sandbox: boolean | null,
): string {
  const obj: Record<string, unknown> = {};
  if (permissionMode && MODE_SET.has(permissionMode)) {
    obj["permissionMode"] = permissionMode;
  }
  if (typeof sandbox === "boolean") {
    obj["sandbox"] = sandbox;
  }
  if (Object.keys(obj).length === 0) return "";
  return JSON.stringify(obj, null, 2);
}

/** 切换权限模式：切入 `auto` 时默认开启沙箱，切离 `auto` 时保留用户显式设置或交由模式默认。 */
export function setAntigravityPermissionModeInSettings(
  text: string,
  mode: AntigravityPermissionMode,
): string {
  const currentSandbox = extractAntigravitySandbox(text);
  const nextSandbox = mode === "auto" ? true : currentSandbox;
  return serializeAntigravityDefaultSettings(mode, nextSandbox);
}

export function setAntigravitySandboxInSettings(text: string, enabled: boolean): string {
  const mode = resolveEffectiveAntigravityPermissionMode(text);
  return serializeAntigravityDefaultSettings(mode, enabled);
}
