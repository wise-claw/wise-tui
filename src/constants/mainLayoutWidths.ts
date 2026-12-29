import type { SessionExecutionEngine } from "./sessionExecutionEngine";
import type { PaneClaudeProxyRoute, PaneRuntimeOverride } from "../types/paneRuntimeOverride";

/** 与 `LeftSidebar` 中 `Layout.Sider` 的 `width` 一致。 */
export const MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX = 260;

/** 工作台配置（Author）左侧导航栏宽度，为图标、中文标签和留白预留空间。 */
export const AUTHOR_CONFIG_NAV_SIDER_WIDTH_PX = 240;

/** 历史左栏默认宽度；持久化值与之相同时归一化为 {@link MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX}。 */
const MAIN_LAYOUT_LEFT_SIDER_PRIOR_DEFAULT_WIDTHS_PX: readonly number[] = [300, 280, 270];

/** 与 `CockpitInspector` 中 `Layout.Sider` 的 `width` 一致。 */
export const MAIN_LAYOUT_RIGHT_SIDER_WIDTH_PX = 300;

/** 主三栏之间分隔线的占位宽度；拖动命中区覆盖相邻边缘，不额外占位。 */
export const MAIN_LAYOUT_RESIZE_HANDLE_PX = 1;

/** 左栏可拖动宽度范围。 */
export const MAIN_LAYOUT_LEFT_SIDER_MIN_WIDTH_PX = 160;
export const MAIN_LAYOUT_LEFT_SIDER_MAX_WIDTH_PX = 480;

/** @deprecated 仅用于读取旧版 localStorage 并迁移到 v2。 */
export const MAIN_LAYOUT_LEFT_SIDER_WIDTH_STORAGE_KEY_LEGACY = "wise.mainLayout.leftSiderWidthPx";

export const MAIN_LAYOUT_LEFT_SIDER_WIDTH_STORAGE_KEY = "wise.mainLayout.leftSiderWidthPx.v2";

/**
 * 读取持久化左栏宽度：无记录或旧版偏窄（小于当前默认）时用默认宽度；
 * v2 起用户主动拖窄的值会原样保留。
 */
export function resolvePersistedLeftSiderWidthPx(
  stored: number | null | undefined,
  fallback: number = MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX,
): number {
  if (stored == null || !Number.isFinite(stored)) {
    return fallback;
  }
  return normalizePersistedLeftSiderWidthPx(stored);
}

function normalizePersistedLeftSiderWidthPx(width: number): number {
  if (MAIN_LAYOUT_LEFT_SIDER_PRIOR_DEFAULT_WIDTHS_PX.includes(width)) {
    return MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX;
  }
  if (width < MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX) {
    return MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX;
  }
  return width;
}

import {
  readWindowScopedUiStorage,
  writeWindowScopedUiStorage,
} from "../utils/windowScopedStorage";

export function readPersistedLeftSiderWidthFromStorage(): number {
  if (typeof window === "undefined") {
    return MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX;
  }
  try {
    const v2Raw = readWindowScopedUiStorage(MAIN_LAYOUT_LEFT_SIDER_WIDTH_STORAGE_KEY);
    if (v2Raw != null) {
      const v2 = Number(v2Raw);
      return resolvePersistedLeftSiderWidthPx(Number.isFinite(v2) ? v2 : null);
    }
    const legacyRaw = readWindowScopedUiStorage(MAIN_LAYOUT_LEFT_SIDER_WIDTH_STORAGE_KEY_LEGACY);
    if (legacyRaw == null) {
      return MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX;
    }
    const legacy = Number(legacyRaw);
    if (!Number.isFinite(legacy)) {
      return MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX;
    }
    return normalizePersistedLeftSiderWidthPx(legacy);
  } catch {
    return MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX;
  }
}

export function writePersistedLeftSiderWidthToStorage(widthPx: number): void {
  if (typeof window === "undefined") return;
  writeWindowScopedUiStorage(MAIN_LAYOUT_LEFT_SIDER_WIDTH_STORAGE_KEY, String(widthPx));
}

/** 右栏可拖动宽度范围。 */
export const MAIN_LAYOUT_RIGHT_SIDER_MIN_WIDTH_PX = 160;
export const MAIN_LAYOUT_RIGHT_SIDER_MAX_WIDTH_PX = 640;

/** 拖动时中栏至少保留的逻辑宽度，避免三栏挤死。 */
export const MAIN_LAYOUT_CENTER_MIN_WIDTH_WHILE_RESIZE_PX = 240;

export interface MainLayoutSiderClampContext {
  innerWidth: number;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  /** 调左栏宽度时传入当前右栏宽度 */
  peerRightWidthPx: number;
  /** 调右栏宽度时传入当前左栏宽度 */
  peerLeftWidthPx: number;
}

function resizeHandleGutterPx(leftCollapsed: boolean, rightCollapsed: boolean): number {
  return (
    (!leftCollapsed ? MAIN_LAYOUT_RESIZE_HANDLE_PX : 0) +
    (!rightCollapsed ? MAIN_LAYOUT_RESIZE_HANDLE_PX : 0)
  );
}

/** 将左栏宽度限制在配置范围与当前视口可容范围内。 */
export function clampMainLayoutLeftWidthPx(width: number, ctx: MainLayoutSiderClampContext): number {
  if (ctx.leftCollapsed) {
    return Math.min(
      MAIN_LAYOUT_LEFT_SIDER_MAX_WIDTH_PX,
      Math.max(MAIN_LAYOUT_LEFT_SIDER_MIN_WIDTH_PX, Math.round(width)),
    );
  }
  const maxByViewport =
    ctx.innerWidth -
    resizeHandleGutterPx(ctx.leftCollapsed, ctx.rightCollapsed) -
    MAIN_LAYOUT_CENTER_MIN_WIDTH_WHILE_RESIZE_PX -
    (ctx.rightCollapsed ? 0 : ctx.peerRightWidthPx);
  const upper = Math.max(MAIN_LAYOUT_LEFT_SIDER_MIN_WIDTH_PX, Math.floor(maxByViewport));
  return Math.min(
    MAIN_LAYOUT_LEFT_SIDER_MAX_WIDTH_PX,
    Math.max(MAIN_LAYOUT_LEFT_SIDER_MIN_WIDTH_PX, Math.min(upper, Math.round(width))),
  );
}

/** 将右栏宽度限制在配置范围与当前视口可容范围内。 */
export function clampMainLayoutRightWidthPx(width: number, ctx: MainLayoutSiderClampContext): number {
  if (ctx.rightCollapsed) {
    return Math.min(
      MAIN_LAYOUT_RIGHT_SIDER_MAX_WIDTH_PX,
      Math.max(MAIN_LAYOUT_RIGHT_SIDER_MIN_WIDTH_PX, Math.round(width)),
    );
  }
  const maxByViewport =
    ctx.innerWidth -
    resizeHandleGutterPx(ctx.leftCollapsed, ctx.rightCollapsed) -
    MAIN_LAYOUT_CENTER_MIN_WIDTH_WHILE_RESIZE_PX -
    (ctx.leftCollapsed ? 0 : ctx.peerLeftWidthPx);
  const upper = Math.max(MAIN_LAYOUT_RIGHT_SIDER_MIN_WIDTH_PX, Math.floor(maxByViewport));
  return Math.min(
    MAIN_LAYOUT_RIGHT_SIDER_MAX_WIDTH_PX,
    Math.max(MAIN_LAYOUT_RIGHT_SIDER_MIN_WIDTH_PX, Math.min(upper, Math.round(width))),
  );
}

// ── Multi-pane (2/4/6/8) ──

/** 中栏多屏模式可选的屏数。1 表示单屏（关闭多屏）。 */
export type PaneCount = 1 | 2 | 4 | 6 | 8;

/** 多屏模式下额外窗格槽位（Pane 0 始终是 activeSession，不在数组中）。 */
export interface PaneSlot {
  /** 唯一槽位 id，用于 React key 和稳定引用。 */
  slotId: string;
  /** 该窗格绑定的 session id；null 表示空屏。 */
  sessionId: string | null;
  /** 该窗格绑定的 repository id；null 表示未选择。 */
  repositoryId: number | null;
  /** 窗格级执行引擎覆盖（多屏并发时与侧栏仓库配置解耦）。 */
  executionEngine?: SessionExecutionEngine;
  /** Claude 专用：是否经 Wise 内置代理路由。 */
  claudeProxyRoute?: PaneClaudeProxyRoute;
}

export function paneSlotRuntimeOverride(slot: PaneRuntimeOverride | null | undefined): PaneRuntimeOverride | null {
  if (!slot) return null;
  const out: PaneRuntimeOverride = {};
  if (slot.executionEngine) out.executionEngine = slot.executionEngine;
  if (slot.claudeProxyRoute) out.claudeProxyRoute = slot.claudeProxyRoute;
  return Object.keys(out).length > 0 ? out : null;
}

/** 多屏模式下的有效屏数列表（用于 UI 枚举）。 */
export const PANE_COUNT_OPTIONS: readonly PaneCount[] = [1, 2, 4, 6, 8] as const;

/** 多屏循环切换顺序（Alt+K）：1→2→4→6→8→1。 */
export const PANE_COUNT_CYCLE_ORDER: readonly PaneCount[] = [1, 2, 4, 6, 8] as const;

/** 多屏模式下每个窗格的最小宽度（与 CSS --app-multi-pane-min-width 一致）。 */
export const MAIN_LAYOUT_MULTI_PANE_MIN_WIDTH_PX = 420;

/** 窗格之间的分隔间距（与 `index.css` 中 `.app-claude-sessions__multi-panes` 的 `gap: 2px` 一致）。 */
export const MAIN_LAYOUT_MULTI_PANE_GAP_PX = 2;

/** 每增加一列时窗口宽度增量（min-width + gap）。 */
export const MAIN_LAYOUT_MULTI_PANE_UNIT_PX =
  MAIN_LAYOUT_MULTI_PANE_MIN_WIDTH_PX + MAIN_LAYOUT_MULTI_PANE_GAP_PX;

/** 窗口展开时，在理论最小宽度上预留的缓冲（边框/舍入误差）。 */
export const MAIN_LAYOUT_MULTI_PANE_EXPAND_BUFFER_PX = 8;

/** 多屏网格维度：行数 × 列数。2→1×2, 4→2×2, 6→2×3, 8→2×4。 */
export function paneGridDimensions(count: PaneCount): { rows: number; cols: number } {
  if (count <= 1) return { rows: 1, cols: 1 };
  if (count === 2) return { rows: 1, cols: 2 };
  return { rows: 2, cols: count / 2 };
}

/** 指定屏数时主内容区（Layout.Content）所需最小逻辑宽度。 */
export function computeMinLogicalCenterWidthForPaneCount(count: PaneCount): number {
  const { cols } = paneGridDimensions(count);
  return MAIN_LAYOUT_MULTI_PANE_MIN_WIDTH_PX * cols + MAIN_LAYOUT_MULTI_PANE_GAP_PX * Math.max(0, cols - 1);
}

/**
 * 窗口宽度距屏幕边缘的留白：窗口阴影/边框/DPI 抖动，避免多屏扩展时窗口恰好顶满或超出屏幕。
 * 用于把目标窗口宽度与 OS 级最小尺寸都 clamp 到屏幕可用宽度内。
 */
export const MAIN_LAYOUT_MONITOR_WIDTH_MARGIN_PX = 16;

/**
 * 多屏切换时把「理想窗口宽度」clamp 到屏幕可用宽度内。
 *
 * - `idealWidth` 由调用方按 `currentInnerWidth + colDelta × UNIT` 算出（每列 +MIN_WIDTH+GAP）。
 * - 屏幕够宽（`idealWidth ≤ maxByMonitor`）时按理想值扩展，`clampedByMonitor=false`。
 * - 屏幕不够时压到屏幕上限（不小于当前窗口宽度，即只扩不缩），`clampedByMonitor=true`，
 *   pane 在窗口内分屏自动变窄，但窗口不会超出屏幕。
 * - `monitorLogicalWidth` 为 null（非 Tauri / 取不到）时不 clamp，回退到原行为。
 */
export function computeMultiPaneTargetWindowWidth(options: {
  currentInnerWidth: number;
  idealWidth: number;
  monitorLogicalWidth: number | null;
}): { targetWidth: number; clampedByMonitor: boolean } {
  const { currentInnerWidth, idealWidth, monitorLogicalWidth } = options;
  if (monitorLogicalWidth == null) {
    return { targetWidth: Math.max(currentInnerWidth, idealWidth), clampedByMonitor: false };
  }
  const maxByMonitor = Math.max(320, monitorLogicalWidth - MAIN_LAYOUT_MONITOR_WIDTH_MARGIN_PX);
  if (idealWidth <= maxByMonitor) {
    return { targetWidth: Math.max(currentInnerWidth, idealWidth), clampedByMonitor: false };
  }
  return { targetWidth: Math.max(currentInnerWidth, maxByMonitor), clampedByMonitor: true };
}

/** 每增加一列适度扩展阅读空间；同列数切换不重复放大窗口。 */
export function computePaneSwitchWindowWidth(
  currentCount: PaneCount,
  targetCount: PaneCount,
  currentInnerWidth: number,
  monitorLogicalWidth: number | null,
): number {
  const addedColumns = Math.max(0, paneGridDimensions(targetCount).cols - paneGridDimensions(currentCount).cols);
  return computeMultiPaneTargetWindowWidth({
    currentInnerWidth,
    idealWidth: currentInnerWidth + addedColumns * 280,
    monitorLogicalWidth,
  }).targetWidth;
}

/**
 * 把理论最小窗口宽度 clamp 到屏幕可用宽度内，保证用户总能把窗口缩回屏幕。
 * `monitorLogicalWidth` 为 null 时原样返回（非 Tauri 回退）。
 */
export function clampMinWindowWidthToMonitor(
  minWidth: number,
  monitorLogicalWidth: number | null,
  marginPx: number = MAIN_LAYOUT_MONITOR_WIDTH_MARGIN_PX,
): number {
  if (monitorLogicalWidth == null) return minWidth;
  const maxByMonitor = Math.max(320, monitorLogicalWidth - marginPx);
  return Math.min(minWidth, maxByMonitor);
}

/** 开启多屏后主内容区目标逻辑宽度：取当前中栏宽度与最小宽度的较大值。 */
export function computeMultiPaneTargetCenterLogical(
  count: PaneCount,
  centerBeforeLogical: number,
): number {
  const minTotal = computeMinLogicalCenterWidthForPaneCount(count);
  return Math.max(minTotal, centerBeforeLogical);
}

export function computeMinLogicalInnerWidthForMultiPaneLayout(
  count: PaneCount,
  options: {
    leftCollapsed: boolean;
    rightCollapsed: boolean;
    leftWidthPx?: number;
    rightWidthPx?: number;
  },
): number {
  const left = options.leftCollapsed
    ? 0
    : (options.leftWidthPx ?? MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX);
  const right = options.rightCollapsed
    ? 0
    : (options.rightWidthPx ?? MAIN_LAYOUT_RIGHT_SIDER_WIDTH_PX);
  const handleGutter =
    (!options.leftCollapsed ? MAIN_LAYOUT_RESIZE_HANDLE_PX : 0) +
    (!options.rightCollapsed ? MAIN_LAYOUT_RESIZE_HANDLE_PX : 0);
  const center = computeMinLogicalCenterWidthForPaneCount(count);
  return left + center + right + handleGutter;
}

/**
 * 主窗口逻辑最小宽度：左/右栏当前宽度（收起为 0）+ 中栏最小宽度 + 拖动手柄。
 *
 * 中栏下限固定为单屏 resize 最小值，不随多屏列数抬升——否则 `setMinSize` 会在切换多屏时
 * 把原生窗口撑宽。多屏网格在当前窗口内分栏变窄（CSS `min-width: 0`）。
 */
export function computeMainWindowMinLogicalWidth(options: {
  paneCount: PaneCount;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  leftWidthPx?: number;
  rightWidthPx?: number;
}): number {
  void options.paneCount;
  const left = options.leftCollapsed
    ? 0
    : (options.leftWidthPx ?? MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX);
  const right = options.rightCollapsed
    ? 0
    : (options.rightWidthPx ?? MAIN_LAYOUT_RIGHT_SIDER_WIDTH_PX);
  const handleGutter =
    (!options.leftCollapsed ? MAIN_LAYOUT_RESIZE_HANDLE_PX : 0) +
    (!options.rightCollapsed ? MAIN_LAYOUT_RESIZE_HANDLE_PX : 0);
  return left + MAIN_LAYOUT_CENTER_MIN_WIDTH_WHILE_RESIZE_PX + right + handleGutter;
}

/** 根据当前屏数计算下一个循环屏数（Alt+K）。 */
export function nextPaneCountInCycle(current: PaneCount): PaneCount {
  const idx = PANE_COUNT_CYCLE_ORDER.indexOf(current);
  const nextIdx = (idx + 1) % PANE_COUNT_CYCLE_ORDER.length;
  return PANE_COUNT_CYCLE_ORDER[nextIdx];
}

/** 根据当前屏数计算上一个更小的屏数（单屏关闭按钮：8→6→4→2→1）。 */
export function previousPaneCountInCycle(current: PaneCount): PaneCount {
  const idx = PANE_COUNT_CYCLE_ORDER.indexOf(current);
  if (idx <= 0) return 1;
  return PANE_COUNT_CYCLE_ORDER[idx - 1];
}

export function isPaneCount(value: unknown): value is PaneCount {
  return value === 1 || value === 2 || value === 4 || value === 6 || value === 8;
}

/** 多屏网格列数。 */
export function columnCountForPaneCount(count: PaneCount): number {
  return paneGridDimensions(count).cols;
}

/** 持久化恢复多屏时，侧栏/手柄占用的逻辑宽度估算（与 useMainLayoutModes 一致）。 */
export const MAIN_LAYOUT_MULTI_PANE_RESTORE_SIDE_GUTTER_PX = 600;

/**
 * 持久化恢复多屏后，若当前 inner 宽度不足以容纳网格 min-width，返回目标逻辑宽度；否则 null。
 */
export function computeRestoreMultiPaneLogicalWidth(
  paneCount: PaneCount,
  currentInnerWidth: number,
  sideGutterPx: number = MAIN_LAYOUT_MULTI_PANE_RESTORE_SIDE_GUTTER_PX,
  monitorLogicalWidth: number | null = null,
): number | null {
  if (paneCount <= 1) return null;
  const minCenter = computeMinLogicalCenterWidthForPaneCount(paneCount);
  const cols = columnCountForPaneCount(paneCount);
  const expandPx = Math.max(0, (cols - 1) * MAIN_LAYOUT_MULTI_PANE_UNIT_PX);
  const neededWidth = minCenter + sideGutterPx;
  if (expandPx <= 0 || currentInnerWidth >= neededWidth) return null;
  const target = Math.max(neededWidth, currentInnerWidth + expandPx);
  if (monitorLogicalWidth == null) return target;
  const maxByMonitor = Math.max(320, monitorLogicalWidth - MAIN_LAYOUT_MONITOR_WIDTH_MARGIN_PX);
  return Math.min(target, maxByMonitor);
}

// ── Dual-pane aliases (backward compat) ──

/** @deprecated 使用 {@link MAIN_LAYOUT_MULTI_PANE_MIN_WIDTH_PX} */
export const MAIN_LAYOUT_DUAL_SESSION_MIN_WIDTH_PX = MAIN_LAYOUT_MULTI_PANE_MIN_WIDTH_PX;

/** @deprecated 使用 {@link MAIN_LAYOUT_MULTI_PANE_GAP_PX} */
export const MAIN_LAYOUT_DUAL_PANES_DIVIDER_PX = MAIN_LAYOUT_MULTI_PANE_GAP_PX;

/** @deprecated 使用 {@link MAIN_LAYOUT_MULTI_PANE_EXPAND_BUFFER_PX} */
export const MAIN_LAYOUT_DUAL_EXPAND_INNER_WIDTH_BUFFER_PX = MAIN_LAYOUT_MULTI_PANE_EXPAND_BUFFER_PX;

/** @deprecated 使用 {@link computeMinLogicalCenterWidthForPaneCount}(2) */
export function computeMinLogicalCenterWidthForDualPane(): number {
  return computeMinLogicalCenterWidthForPaneCount(2);
}

/** @deprecated 使用 {@link computeMultiPaneTargetCenterLogical}(2, centerBeforeLogical) */
export function computeDualPaneTargetCenterLogical(centerBeforeLogical: number): number {
  return computeMultiPaneTargetCenterLogical(2, centerBeforeLogical);
}

/** @deprecated 使用 {@link computeMinLogicalInnerWidthForMultiPaneLayout}(2, options) */
export function computeMinLogicalInnerWidthForDualPaneLayout(options: {
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  leftWidthPx?: number;
  rightWidthPx?: number;
}): number {
  return computeMinLogicalInnerWidthForMultiPaneLayout(2, options);
}

// ── Small-screen mode ──

/** 主窗口逻辑宽度 <= 该阈值时自动收起左栏并进入小屏模式。 */
export const MAIN_WINDOW_SMALL_SCREEN_THRESHOLD_PX = 900;

/** OS 允许主窗口缩窄到的最小逻辑宽度（需小于小屏阈值，保证左栏展开时也能拖窄进入小屏）。 */
export const MAIN_WINDOW_SMALL_SCREEN_MIN_WIDTH_PX = 420;

/** OS 允许主窗口缩窄到的最小逻辑高度。 */
export const MAIN_WINDOW_SMALL_SCREEN_MIN_HEIGHT_PX = 420;

/** 快捷键进入小屏模式时的目标逻辑宽度。 */
export const MAIN_WINDOW_SMALL_SCREEN_DEFAULT_WIDTH_PX = 660;

/** 快捷键进入小屏模式时的默认逻辑高度上限。 */
export const MAIN_WINDOW_SMALL_SCREEN_DEFAULT_HEIGHT_PX = 520;

/** 判断逻辑内宽是否处于小屏模式阈值内。 */
export function isSmallScreenLogicalWidth(widthPx: number): boolean {
  return (
    Number.isFinite(widthPx) &&
    widthPx > 0 &&
    widthPx <= MAIN_WINDOW_SMALL_SCREEN_THRESHOLD_PX
  );
}

/** 窗口启动时根据 URL 查询参数与初始内宽判断是否以小屏模式初始化。 */
export function resolveInitialSmallScreenMode(input: {
  innerWidth: number;
  search: string;
}): boolean {
  try {
    if (new URLSearchParams(input.search).get("smallScreen") === "1") {
      return true;
    }
  } catch {
    /* ignore malformed search */
  }
  return isSmallScreenLogicalWidth(input.innerWidth);
}
