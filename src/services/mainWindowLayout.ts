import { LogicalSize, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/dpi";
import { invoke } from "@tauri-apps/api/core";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import {
  clampMinWindowWidthToMonitor,
  computeMainWindowMinLogicalWidth,
  computePaneSwitchWindowWidth,
  computeDualPaneTargetCenterLogical,
  computeMultiPaneTargetCenterLogical,
  MAIN_LAYOUT_DUAL_EXPAND_INNER_WIDTH_BUFFER_PX,
  MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX,
  MAIN_LAYOUT_MULTI_PANE_EXPAND_BUFFER_PX,
  MAIN_LAYOUT_RESIZE_HANDLE_PX,
  MAIN_LAYOUT_RIGHT_SIDER_WIDTH_PX,
  MAIN_WINDOW_SMALL_SCREEN_DEFAULT_HEIGHT_PX,
  MAIN_WINDOW_SMALL_SCREEN_DEFAULT_WIDTH_PX,
  MAIN_WINDOW_SMALL_SCREEN_MIN_HEIGHT_PX,
  MAIN_WINDOW_SMALL_SCREEN_MIN_WIDTH_PX,
  MAIN_WINDOW_SMALL_SCREEN_THRESHOLD_PX,
  type PaneCount,
} from "../constants/mainLayoutWidths";

/** 显式增加分屏列数时扩展窗口，返回实际增加的逻辑宽度供退出时恢复。 */
export async function expandMainWindowOnPaneSwitch(currentCount: PaneCount, targetCount: PaneCount): Promise<number> {
  try {
    const win = getCurrentWindow();
    if (await win.isMaximized() || await win.isFullscreen()) return 0;
    const monitorWidth = await readCurrentMonitorLogicalWidth();
    if (monitorWidth == null) return 0;
    const before = (await win.innerSize()).toLogical(await win.scaleFactor());
    const targetWidth = computePaneSwitchWindowWidth(currentCount, targetCount, before.width, monitorWidth);
    if (targetWidth <= before.width) return 0;
    await setMainWindowLogicalInnerSize(targetWidth, before.height);
    const after = (await win.innerSize()).toLogical(await win.scaleFactor());
    return Math.max(0, after.width - before.width);
  } catch {
    return 0;
  }
}

/** 等待布局提交后再量 DOM（双栏切换、挂载后需要多帧）。 */
export function waitLayoutFrames(count: number): Promise<void> {
  let chain = Promise.resolve();
  for (let i = 0; i < count; i += 1) {
    chain = chain.then(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve());
        }),
    );
  }
  return chain;
}

/**
 * 读取主窗口内尺寸（物理像素）。非 Tauri 环境会抛错，由调用方 catch。
 */
export async function readMainWindowInnerSize(): Promise<{ width: number; height: number }> {
  const win = getCurrentWindow();
  const s = await win.innerSize();
  return { width: s.width, height: s.height };
}

/**
 * 读取当前窗口所在屏幕的逻辑宽度（物理尺寸 / scaleFactor）。
 * 非 Tauri 或取不到时返回 null，由调用方回退到不 clamp 的原行为。
 */
export async function readCurrentMonitorLogicalWidth(): Promise<number | null> {
  try {
    const monitor = await currentMonitor();
    if (!monitor) return null;
    const scaleFactor = monitor.scaleFactor || 1;
    const logicalWidth = monitor.size.width / scaleFactor;
    return Number.isFinite(logicalWidth) && logicalWidth > 0 ? logicalWidth : null;
  } catch {
    return null;
  }
}

/**
 * 设置主窗口内尺寸（物理像素）。
 */
export async function setMainWindowInnerSize(width: number, height: number): Promise<void> {
  const win = getCurrentWindow();
  await win.setSize(new PhysicalSize(Math.round(width), Math.round(height)));
}

export interface HorizontalWindowFrameInput {
  currentX: number;
  currentInnerWidth: number;
  currentOuterWidth: number;
  targetInnerWidth: number;
  minInnerWidth: number;
  workAreaLeft: number;
  workAreaWidth: number;
  preferredXShift?: number;
}

export interface HorizontalWindowFrameResult {
  nextX: number;
  nextInnerWidth: number;
  actualWidthDelta: number;
  actualXShift: number;
}

export interface MainWindowWidthAdjustmentResult {
  widthDelta: number;
  xShift: number;
}

/**
 * 计算水平调整窗口宽度后的目标位置与内宽（同一坐标系，物理或逻辑像素均可）：
 * - 目标外宽不超过当前屏幕工作区宽度；
 * - 若右边缘会超出工作区右边界，则向左平移窗口使其右边缘贴齐工作区右边界，避免撑出屏幕；
 * - 若向左平移后左边缘超出工作区左边界，则钳制到工作区左边界。
 */
export function computeClampedHorizontalWindowFrame(
  input: HorizontalWindowFrameInput,
): HorizontalWindowFrameResult {
  const {
    currentX,
    currentInnerWidth,
    currentOuterWidth,
    targetInnerWidth,
    minInnerWidth,
    workAreaLeft,
    workAreaWidth,
    preferredXShift = 0,
  } = input;

  const frameWidth = Math.max(0, currentOuterWidth - currentInnerWidth);
  const maxInnerWidth = Math.max(minInnerWidth, Math.floor(workAreaWidth - frameWidth));
  const desiredInnerWidth = Math.max(minInnerWidth, Math.round(targetInnerWidth));
  const nextInnerWidth =
    workAreaWidth > 0 ? Math.min(desiredInnerWidth, maxInnerWidth) : desiredInnerWidth;
  const nextOuterWidth = nextInnerWidth + frameWidth;

  const workAreaRight = workAreaLeft + workAreaWidth;
  const candidateX = Math.round(currentX + preferredXShift);
  let nextX = candidateX;

  if (workAreaWidth > 0) {
    if (nextX + nextOuterWidth > workAreaRight) {
      nextX = Math.max(workAreaLeft, Math.floor(workAreaRight - nextOuterWidth));
    } else if (preferredXShift < 0 && nextX < workAreaLeft) {
      nextX = workAreaLeft;
    }
  }

  return {
    nextX,
    nextInnerWidth,
    actualWidthDelta: nextInnerWidth - currentInnerWidth,
    actualXShift: nextX - currentX,
  };
}

/**
 * 按逻辑像素设置主窗口 **inner** 尺寸（与 `window.innerWidth` / `innerHeight` 一致）。
 * 若新宽度在当前窗口位置下会撑出所在屏幕工作区右侧，则自动向左平移并钳制到屏幕工作区宽度内。
 */
export async function setMainWindowLogicalInnerSize(
  width: number,
  height: number,
  options?: { preferredXShiftLogical?: number; minLogicalWidth?: number },
): Promise<MainWindowWidthAdjustmentResult> {
  const win = getCurrentWindow();
  const preferredXShiftLogical = options?.preferredXShiftLogical ?? 0;
  const minLogicalWidth = options?.minLogicalWidth ?? 320;
  const targetHeight = Math.round(height);
  const fallbackTargetWidth = Math.max(minLogicalWidth, Math.round(width));

  try {
    const [monitor, scaleFactor, outerPos, outerSize, innerSize] = await Promise.all([
      currentMonitor(),
      win.scaleFactor(),
      win.outerPosition(),
      win.outerSize(),
      win.innerSize(),
    ]);
    const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
    const workArea =
      monitor?.workArea ?? (monitor ? { position: monitor.position, size: monitor.size } : null);

    if (workArea && workArea.size.width > 0) {
      const frame = computeClampedHorizontalWindowFrame({
        currentX: outerPos.x,
        currentInnerWidth: innerSize.width,
        currentOuterWidth: outerSize.width,
        targetInnerWidth: width * scale,
        minInnerWidth: Math.round(minLogicalWidth * scale),
        workAreaLeft: workArea.position.x,
        workAreaWidth: workArea.size.width,
        preferredXShift: preferredXShiftLogical * scale,
      });

      const targetPhysicalHeight = Math.round(height * scale);
      const needsMove = frame.nextX !== outerPos.x;
      const needsResize =
        frame.nextInnerWidth !== innerSize.width || targetPhysicalHeight !== innerSize.height;

      // 变宽且左移时先移位再扩宽，避免扩宽瞬间撑出屏幕右侧；
      // 变窄且右移时先缩窄再移位，避免右移瞬间撑出屏幕右侧。
      if (needsMove && frame.nextX < outerPos.x) {
        await win.setPosition(new PhysicalPosition(frame.nextX, outerPos.y));
        if (needsResize) {
          await win.setSize(new PhysicalSize(frame.nextInnerWidth, targetPhysicalHeight));
        }
      } else {
        if (needsResize) {
          await win.setSize(new PhysicalSize(frame.nextInnerWidth, targetPhysicalHeight));
        }
        if (needsMove) {
          await win.setPosition(new PhysicalPosition(frame.nextX, outerPos.y));
        }
      }

      return {
        widthDelta: frame.actualWidthDelta / scale,
        xShift: frame.actualXShift / scale,
      };
    }
  } catch {
    /* 探测屏幕/位置失败时回退到直接 setSize */
  }

  const beforeLogicalWidth = typeof window !== "undefined" ? window.innerWidth : fallbackTargetWidth;
  await win.setSize(new LogicalSize(fallbackTargetWidth, targetHeight));
  return {
    widthDelta: fallbackTargetWidth - beforeLogicalWidth,
    xShift: 0,
  };
}

/** 按当前三栏布局同步主窗口逻辑最小尺寸（宽度由布局决定，并 clamp 到屏幕可用宽度内）。 */
export async function syncMainWindowMinLogicalSize(options: {
  paneCount: PaneCount;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  leftWidthPx: number;
  rightWidthPx: number;
}): Promise<void> {
  const theoreticalMin = computeMainWindowMinLogicalWidth(options);
  // 多屏时理论最小宽度可能超过屏幕（如 8 屏需 2253px），clamp 到屏幕可用宽度，
  // 保证用户总能把窗口缩回屏幕内（pane 随之变窄，优于窗口超出屏幕且被 OS 锁死缩不回）。
  const monitorWidth = await readCurrentMonitorLogicalWidth();
  const clampedToMonitor = clampMinWindowWidthToMonitor(theoreticalMin, monitorWidth);
  // 不要再把 OS 最小宽度抬到当前窗口宽度之上：挂载竞态、侧栏展开等布局状态变化时，
  // 若理论最小宽度大于当前 inner 宽度，setMinSize 会把用户已缩小的窗口重新撑大。
  // 同时上限钳制到小屏模式最小宽度，确保左栏展开时用户也能拖窄跨过阈值触发自动收起。
  const currentInnerWidth = typeof window !== "undefined" ? window.innerWidth : null;
  const smallScreenCap = Math.min(clampedToMonitor, MAIN_WINDOW_SMALL_SCREEN_MIN_WIDTH_PX);
  const minWidth =
    currentInnerWidth != null && Number.isFinite(currentInnerWidth) && currentInnerWidth > 0
      ? Math.min(smallScreenCap, Math.max(320, currentInnerWidth))
      : smallScreenCap;
  try {
    await getCurrentWindow().setMinSize(
      new LogicalSize(minWidth, MAIN_WINDOW_SMALL_SCREEN_MIN_HEIGHT_PX),
    );
  } catch {
    /* 浏览器 dev / 非 Tauri */
  }
}

/** 进入小屏模式前保存的逻辑窗口内尺寸快照。 */
export interface MainWindowLogicalSizeSnapshot {
  width: number;
  height: number;
}

/** 快捷键进入小屏模式：缩窄到小屏默认宽度并限制高度上限，返回进入前的逻辑尺寸快照。 */
export async function enterMainWindowSmallScreenSize(): Promise<MainWindowLogicalSizeSnapshot | null> {
  try {
    const win = getCurrentWindow();
    const [innerSize, scaleFactor] = await Promise.all([win.innerSize(), win.scaleFactor()]);
    const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
    const before: MainWindowLogicalSizeSnapshot = {
      width: Math.round(innerSize.width / scale),
      height: Math.round(innerSize.height / scale),
    };
    if (await win.isFullscreen()) {
      try {
        await win.setFullscreen(false);
      } catch {
        await toggleMainWindowFullscreen();
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 180));
    }
    if (await win.isMaximized()) {
      await win.unmaximize().catch(() => {});
    }
    const targetWidth = MAIN_WINDOW_SMALL_SCREEN_DEFAULT_WIDTH_PX;
    const targetHeight = Math.max(
      MAIN_WINDOW_SMALL_SCREEN_MIN_HEIGHT_PX,
      Math.min(before.height, MAIN_WINDOW_SMALL_SCREEN_DEFAULT_HEIGHT_PX),
    );
    await setMainWindowLogicalInnerSize(targetWidth, targetHeight, {
      minLogicalWidth: MAIN_WINDOW_SMALL_SCREEN_MIN_WIDTH_PX,
    });
    return before;
  } catch {
    return null;
  }
}

/** 退出小屏模式：若有大于阈值的进入前快照则恢复，否则回到默认窗口尺寸。 */
export async function exitMainWindowSmallScreenSize(
  previousSize?: MainWindowLogicalSizeSnapshot | null,
): Promise<void> {
  if (
    previousSize &&
    Number.isFinite(previousSize.width) &&
    Number.isFinite(previousSize.height) &&
    previousSize.width > MAIN_WINDOW_SMALL_SCREEN_THRESHOLD_PX
  ) {
    try {
      await setMainWindowLogicalInnerSize(previousSize.width, previousSize.height);
      return;
    } catch {
      /* 非 Tauri / 回退默认尺寸 */
    }
  }
  await restoreMainWindowDefaultSize();
}

/** 主窗口默认逻辑尺寸（与 `src-tauri/tauri.conf.json` main window 保持一致）。 */
export const DEFAULT_MAIN_WINDOW_LOGICAL_WIDTH = 1200;
export const DEFAULT_MAIN_WINDOW_LOGICAL_HEIGHT = 800;

/** ⌘⇧0 / Ctrl+Shift+0：恢复主窗口到原始默认尺寸（1200×800），并在当前屏幕工作区内居中。 */
export async function restoreMainWindowDefaultSize(): Promise<void> {
  try {
    const win = getCurrentWindow();
    if (await win.isFullscreen()) {
      try {
        await win.setFullscreen(false);
      } catch {
        await toggleMainWindowFullscreen();
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 180));
    }
    if (await win.isMaximized()) {
      await win.unmaximize().catch(() => {});
    }

    const [monitor, scaleFactor, outerSize, innerSize] = await Promise.all([
      currentMonitor(),
      win.scaleFactor(),
      win.outerSize(),
      win.innerSize(),
    ]);
    const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
    const workArea =
      monitor?.workArea ?? (monitor ? { position: monitor.position, size: monitor.size } : null);

    if (workArea && workArea.size.width > 0 && workArea.size.height > 0) {
      const frameW = Math.max(0, outerSize.width - innerSize.width);
      const frameH = Math.max(0, outerSize.height - innerSize.height);
      const targetInnerW = Math.min(
        Math.round(DEFAULT_MAIN_WINDOW_LOGICAL_WIDTH * scale),
        Math.max(Math.round(320 * scale), workArea.size.width - frameW),
      );
      const targetInnerH = Math.min(
        Math.round(DEFAULT_MAIN_WINDOW_LOGICAL_HEIGHT * scale),
        Math.max(Math.round(480 * scale), workArea.size.height - frameH),
      );
      const targetOuterW = targetInnerW + frameW;
      const targetOuterH = targetInnerH + frameH;
      const nextX = workArea.position.x + Math.max(0, Math.round((workArea.size.width - targetOuterW) / 2));
      const nextY = workArea.position.y + Math.max(0, Math.round((workArea.size.height - targetOuterH) / 2));

      await win.setSize(new PhysicalSize(targetInnerW, targetInnerH));
      await win.setPosition(new PhysicalPosition(nextX, nextY));
      return;
    }

    await win.setSize(
      new LogicalSize(DEFAULT_MAIN_WINDOW_LOGICAL_WIDTH, DEFAULT_MAIN_WINDOW_LOGICAL_HEIGHT),
    );
  } catch {
    /* 浏览器 dev / 非 Tauri */
  }
}

/** ⌘Enter / Ctrl+Enter：来回切换当前窗口全屏。
 * 走 Rust 命令：macOS 退出全屏后 WKWebView 会丢 first responder 导致快捷键失效，
 * 由后端在过渡后恢复；浏览器 dev 下回退到 DOM 全屏。 */
export async function toggleMainWindowFullscreen(): Promise<void> {
  try {
    await invoke("wise_toggle_window_fullscreen");
    // TODO(debug): 临时诊断，验证后移除。
    void invoke("wise_fs_debug_log", { msg: "toggle invoke ok" }).catch(() => {});
    return;
  } catch (error) {
    // TODO(debug): 临时诊断，验证后移除。
    void invoke("wise_fs_debug_log", { msg: `toggle invoke failed: ${String(error)}` }).catch(() => {});
    /* 非 Tauri 环境，走 DOM 全屏 */
  }
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch {
    /* 浏览器拒绝全屏（如非用户手势）时静默 */
  }
}

/** 在保持高度的前提下，按逻辑像素增减主窗口 inner 宽度（用于侧栏收起/展开时由窗口承接宽度变化），并保证不撑出当前屏幕右侧。 */
export async function adjustMainWindowLogicalWidthByDelta(
  deltaLogical: number,
  options?: { preferredXShiftLogical?: number },
): Promise<MainWindowWidthAdjustmentResult> {
  const preferredXShiftLogical = options?.preferredXShiftLogical ?? 0;
  if (deltaLogical === 0 && preferredXShiftLogical === 0) {
    return { widthDelta: 0, xShift: 0 };
  }
  if (typeof window === "undefined") {
    return { widthDelta: 0, xShift: 0 };
  }
  try {
    const win = getCurrentWindow();
    if ((await win.isMaximized()) || (await win.isFullscreen())) {
      return { widthDelta: 0, xShift: 0 };
    }
    const [scaleFactor, inner] = await Promise.all([win.scaleFactor(), win.innerSize()]);
    const scale = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
    const currentLogicalWidth = inner.width / scale;
    const currentLogicalHeight = inner.height / scale;
    return await setMainWindowLogicalInnerSize(
      Math.max(320, currentLogicalWidth + deltaLogical),
      currentLogicalHeight,
      { preferredXShiftLogical },
    );
  } catch {
    /* 浏览器 dev / 非 Tauri */
    return { widthDelta: 0, xShift: 0 };
  }
}

/**
 * 测量主内容区（`Layout.Content`）逻辑宽度；若 ant-layout `width:0` 导致为 0，则回退到子节点或 `innerWidth − 侧栏`。
 */
export function measureMainLayoutContentWidthPx(
  mainContentEl: HTMLElement | null,
  options: {
    leftCollapsed: boolean;
    rightCollapsed: boolean;
    leftWidthPx?: number;
    rightWidthPx?: number;
  },
): number {
  const fromContent = mainContentEl?.getBoundingClientRect().width ?? 0;
  if (fromContent > 16) return fromContent;
  const fromSessions = mainContentEl?.querySelector(".app-claude-sessions")?.getBoundingClientRect().width ?? 0;
  if (fromSessions > 16) return fromSessions;
  if (typeof window === "undefined") return 0;
  const leftW = options.leftCollapsed ? 0 : (options.leftWidthPx ?? MAIN_LAYOUT_LEFT_SIDER_WIDTH_PX);
  const rightW = options.rightCollapsed ? 0 : (options.rightWidthPx ?? MAIN_LAYOUT_RIGHT_SIDER_WIDTH_PX);
  const handleGutter =
    (!options.leftCollapsed ? MAIN_LAYOUT_RESIZE_HANDLE_PX : 0) +
    (!options.rightCollapsed ? MAIN_LAYOUT_RESIZE_HANDLE_PX : 0);
  return Math.max(0, window.innerWidth - leftW - rightW - handleGutter);
}

/**
 * 若根文档横向溢出，则把主窗口加宽约等于溢出量，避免出现整窗横向滚动条（双栏 460+460 等）。
 */
export async function expandMainWindowToRemoveHorizontalOverflow(): Promise<void> {
  await waitLayoutFrames(2);
  const root = document.documentElement;
  const overflow = Math.ceil(root.scrollWidth - window.innerWidth);
  if (overflow <= 0) return;
  try {
    const cur = await readMainWindowInnerSize();
    await setMainWindowInnerSize(cur.width + overflow, cur.height);
  } catch {
    /* 浏览器 dev / 非 Tauri */
  }
}

/**
 * 按「双栏后主内容区目标逻辑宽度 − 当前中栏逻辑宽度」得到逻辑增量，加到 `window.innerWidth` 对应的 inner 宽度上。
 * 返回该逻辑增量，关闭双栏时用 {@link shrinkMainWindowByDualPaneDelta} 减去同一值。
 * 使用 {@link LogicalSize}，与 Webview 视口一致；需在 capability 中启用 `core:window:allow-set-size`。
 */
export async function expandMainWindowByDualPaneCenterDelta(
  centerBeforeLogical: number,
  options?: { shouldAbort?: () => boolean },
): Promise<number> {
  await waitLayoutFrames(1);
  if (options?.shouldAbort?.()) return 0;
  if (centerBeforeLogical <= 0) return 0;
  const centerAfter =
    computeDualPaneTargetCenterLogical(centerBeforeLogical) + MAIN_LAYOUT_DUAL_EXPAND_INNER_WIDTH_BUFFER_PX;
  const deltaLogical = Math.max(0, Math.ceil(centerAfter - centerBeforeLogical));
  if (deltaLogical <= 0) return 0;
  try {
    if (options?.shouldAbort?.()) return 0;
    if (typeof window === "undefined") return 0;
    const nextW = window.innerWidth + deltaLogical;
    const nextH = window.innerHeight;
    if (options?.shouldAbort?.()) return 0;
    await setMainWindowLogicalInnerSize(nextW, nextH);
    return deltaLogical;
  } catch {
    return 0;
  }
}

/**
 * 多屏模式通用窗口展开：根据目标屏数计算主内容区目标宽度并调整窗口。
 * 返回逻辑增量（关闭/切换时用于缩回）。
 */
export async function expandMainWindowForPaneCount(
  count: PaneCount,
  centerBeforeLogical: number,
  options?: { shouldAbort?: () => boolean },
): Promise<number> {
  await waitLayoutFrames(1);
  if (options?.shouldAbort?.()) return 0;
  if (centerBeforeLogical <= 0 || count <= 1) return 0;
  const centerAfter =
    computeMultiPaneTargetCenterLogical(count, centerBeforeLogical) + MAIN_LAYOUT_MULTI_PANE_EXPAND_BUFFER_PX;
  const deltaLogical = Math.max(0, Math.ceil(centerAfter - centerBeforeLogical));
  if (deltaLogical <= 0) return 0;
  try {
    if (options?.shouldAbort?.()) return 0;
    if (typeof window === "undefined") return 0;
    const nextW = window.innerWidth + deltaLogical;
    const nextH = window.innerHeight;
    if (options?.shouldAbort?.()) return 0;
    await setMainWindowLogicalInnerSize(nextW, nextH);
    return deltaLogical;
  } catch {
    return 0;
  }
}

export async function shrinkMainWindowByDualPaneDelta(deltaLogical: number): Promise<void> {
  if (deltaLogical <= 0) return;
  try {
    if (typeof window === "undefined") return;
    await setMainWindowLogicalInnerSize(Math.max(320, window.innerWidth - deltaLogical), window.innerHeight);
  } catch {
    /* 浏览器 dev / 非 Tauri */
  }
}

export async function restoreMainWindowInnerSnapshot(
  snapshot: { width: number; height: number } | null,
): Promise<void> {
  if (!snapshot) return;
  try {
    await setMainWindowInnerSize(snapshot.width, snapshot.height);
  } catch {
    /* ignore */
  }
}

/**
 * 单列布局下若视口比文档内容更宽，则收窄主窗口，与 `expandMainWindowToRemoveHorizontalOverflow` 对称。
 * 用于关闭双栏后消除「多出来的窗口宽度」。
 */
export async function shrinkMainWindowToRemoveHorizontalSlack(minSlackPx = 8): Promise<void> {
  await waitLayoutFrames(2);
  const root = document.documentElement;
  const slack = Math.floor(window.innerWidth - root.scrollWidth);
  if (slack <= minSlackPx) return;
  try {
    const cur = await readMainWindowInnerSize();
    const nextW = Math.max(320, cur.width - slack);
    await setMainWindowInnerSize(nextW, cur.height);
  } catch {
    /* 浏览器 dev / 非 Tauri */
  }
}
