/** 左栏 AI 工作台快捷入口（与 Cockpit / Author 页面对应）。 */
export type LeftSidebarHubQuickEntryId =
  | "mcp"
  | "skills"
  | "automation"
  | "assistants"
  | "claude-plugins";

/** 侧栏展示顺序（固定）。 */
export const LEFT_SIDEBAR_HUB_QUICK_ENTRY_ORDER: readonly LeftSidebarHubQuickEntryId[] = [
  "mcp",
  "skills",
  "automation",
  "assistants",
  "claude-plugins",
] as const;

/** 默认隐藏，用户可在配置中按需启用快捷入口。 */
export const DEFAULT_LEFT_SIDEBAR_HUB_QUICK_ENTRIES: readonly LeftSidebarHubQuickEntryId[] = [];

export const LEFT_SIDEBAR_HUB_QUICK_ENTRY_LABELS: Record<LeftSidebarHubQuickEntryId, string> = {
  mcp: "MCP",
  skills: "技能",
  automation: "自动化",
  assistants: "协作智能体",
  "claude-plugins": "插件",
};

const ALLOWED = new Set<string>(LEFT_SIDEBAR_HUB_QUICK_ENTRY_ORDER);

export function isLeftSidebarHubQuickEntryId(value: string): value is LeftSidebarHubQuickEntryId {
  return ALLOWED.has(value);
}

export function normalizeLeftSidebarHubQuickEntries(raw: unknown): LeftSidebarHubQuickEntryId[] {
  if (!Array.isArray(raw)) {
    return [...DEFAULT_LEFT_SIDEBAR_HUB_QUICK_ENTRIES];
  }
  const seen = new Set<LeftSidebarHubQuickEntryId>();
  for (const item of raw) {
    if (typeof item === "string" && isLeftSidebarHubQuickEntryId(item)) {
      seen.add(item);
    }
  }
  return LEFT_SIDEBAR_HUB_QUICK_ENTRY_ORDER.filter((id) => seen.has(id));
}

/** 迁移旧版自动保存的四个默认入口；新版本明确启用后不再覆盖。 */
export function resolveSavedLeftSidebarHubQuickEntries(raw: unknown, configured: boolean): LeftSidebarHubQuickEntryId[] {
  const entries = normalizeLeftSidebarHubQuickEntries(raw);
  const legacyDefault = ["mcp", "skills", "automation", "assistants"];
  if (!configured && entries.length === legacyDefault.length && entries.every((entry, index) => entry === legacyDefault[index])) return [];
  return entries;
}
