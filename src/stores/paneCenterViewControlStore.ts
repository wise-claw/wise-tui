/**
 * 中栏「消息/文件/需求/快捷操作/终端」视图（CenterView）的 per-pane 控制通道。
 *
 * 背景：`useCenterView`（claudeChatHelpers）的 effect 仅在「下方面板有无」布尔翻转时
 * 自动切视图；同为挂载态时 ReactNode identity 变化不会打断用户当前的「消息」视图。
 * 因此「编辑器已挂载、用户从消息视图再次打开/切换文件」时不会自动切回「文件」——
 * 这是「消息/文件 tab 同显时点文件树/git 打开文件不切到文件 tab」的根因。
 *
 * 五态语义：
 * - "messages"：消息列表占中栏（默认；无其它 slot 时唯一选项）。
 * - "files"：editor 占中栏；`panelBelowMessages` 有节点时可选。
 * - "requirements"：需求管理中栏面板；`panelBelowRequirements` 有节点时可选。
 * - "quickActions"：快捷操作中栏面板；`panelBelowQuickActions` 有节点时可选。
 * - "terminal"：内置终端占中栏；`panelBelowTerminal` 有节点时可选。
 *
 * 各 slot 在 DOM 中可并存、由 `centerView` 互斥显隐——避免「打开终端/需求/快捷操作时
 * 把其它 tab 挤掉」的回归。
 *
 * 本 store 提供跨层命令通道：持有 `requestCenterView` 的 pane 组件（单屏
 * `AppWorkspaceLayout` / 多屏 `ClaudeMultiPaneGrid` 各 pane cell）mount 时注册
 * setter；`useRepositoryFileEditor.openRepositoryFile` 在打开编辑器内容时按 `paneIndex`
 * 请求切到「文件」视图；`openTerminalCenterPanel` / 需求 / 快捷操作同理。用模块级
 * 单例（参考 `activePaneIndexStore`），绕开 `PaneEditorHost` 运行在
 * `CenterViewControlContext.Provider` 外、无法经 context 拿到 setter 的限制。
 *
 * 注册的必须是 `requestCenterView`（非顶栏 `setCenterView`）：后者会置位 userChosen
 * 闩；若 editor 尚未挂载，fallback 会把视图打回 messages 且再也无法自动跟随。
 *
 * 安全性：「切到某 slot 但对应 panel 未挂载」无害——ClaudeChat 渲染守卫会回退到
 * 可用视图，不会空白。
 *
 * 单/多屏切换：单屏由 `AppWorkspaceLayout` 注册 pane 0（门控 paneCount<=1）；多屏由
 * `MultiPanePrimaryCell`（pane 0）/ `MultiPaneExtraPaneCell`（pane>=1）注册。多屏下
 * `AppWorkspaceLayout` 的 `useCenterView` 是「死 setter」（其 Provider 被 pane cell 内
 * Provider 遮蔽、Topbar 不渲染），故必须门控跳过，否则会抢占 pane 0。
 */
export type CenterView =
  | "messages"
  | "files"
  | "requirements"
  | "quickActions"
  | "todos"
  | "terminal";

type CenterViewSetter = (view: CenterView) => void;

const setters = new Map<number, CenterViewSetter>();
/** 用户级 setter（顶栏 Segmented 点击同源）：置位 userChosen 闩并处理终端 uncollapse。 */
const chooseSetters = new Map<number, CenterViewSetter>();
/** 各 pane 最近一次已知的 centerView（request / sync），供终端快捷键判断「已在终端则收起」。 */
const currentViews = new Map<number, CenterView>();
/** 各 pane 顶栏切换器当前可见的 tab 顺序，供快捷键循环切换。 */
const paneOptions = new Map<number, CenterView[]>();

function normalizePaneIndex(paneIndex: number): number {
  if (!Number.isFinite(paneIndex) || paneIndex < 0) return 0;
  return Math.floor(paneIndex);
}

/**
 * 注册某 pane 的 centerView setter。setter 为 null 时注销（pane 卸载或单/多屏切换）。
 * 后注册者覆盖同 paneIndex 的旧 setter；React passive effect 保证切换时 cleanup 先于
 * setup 执行，不会出现死 setter 残留。
 */
export function registerPaneCenterViewSetter(
  paneIndex: number,
  setter: CenterViewSetter | null,
  chooseSetter?: CenterViewSetter | null,
): void {
  const index = normalizePaneIndex(paneIndex);
  if (setter) {
    setters.set(index, setter);
    if (chooseSetter) chooseSetters.set(index, chooseSetter);
    else chooseSetters.delete(index);
  } else {
    setters.delete(index);
    chooseSetters.delete(index);
    currentViews.delete(index);
    paneOptions.delete(index);
  }
}

/** 同步某 pane 顶栏切换器的可见 tab 顺序（与 Segmented options 同源）。 */
export function syncPaneCenterViewOptions(paneIndex: number, views: readonly CenterView[]): void {
  paneOptions.set(normalizePaneIndex(paneIndex), [...views]);
}

/** 同步 pane 当前 centerView（顶栏 Segmented / effect 回退时调用）。 */
export function syncPaneCenterView(paneIndex: number, view: CenterView): void {
  currentViews.set(normalizePaneIndex(paneIndex), view);
}

export function getPaneCenterView(paneIndex: number): CenterView | null {
  return currentViews.get(normalizePaneIndex(paneIndex)) ?? null;
}

/**
 * 请求某 pane 切到指定视图。目标 pane 未注册 setter 时 no-op（如 host 还在 mount 的
 * 时序窗口期）；此时文件加载完成后 `editorVisible` 翻转，`useCenterView` 的 effect
 * 会自动切到「文件」，故无需重试。
 */
export function requestPaneCenterView(paneIndex: number, view: CenterView): void {
  const index = normalizePaneIndex(paneIndex);
  currentViews.set(index, view);
  setters.get(index)?.(view);
}

/** 循环切换的纯解析：当前视图不在 options 中时按「消息」位（-1 → 首/尾）起步。 */
export function resolveCycledCenterView(
  options: readonly CenterView[],
  current: CenterView,
  direction: 1 | -1,
): CenterView | null {
  if (options.length < 2) return null;
  const currentIndex = options.indexOf(current);
  const baseIndex = currentIndex >= 0 ? currentIndex : direction === 1 ? -1 : 0;
  const next = options[(baseIndex + direction + options.length) % options.length];
  return next === current ? null : next;
}

/**
 * 快捷键一键循环切换某 pane 的顶栏 tab（消息 → 文件 → 需求 → …）。
 * 走用户级 setter（与点击 Segmented 同源）：置位 userChosen 闩、终端 tab 自动 uncollapse。
 * 只有一个 tab 或 pane 未注册时 no-op，返回是否发生了切换。
 */
export function cyclePaneCenterView(paneIndex: number, direction: 1 | -1): boolean {
  const index = normalizePaneIndex(paneIndex);
  const options = paneOptions.get(index);
  if (!options) return false;
  const next = resolveCycledCenterView(options, currentViews.get(index) ?? "messages", direction);
  if (next == null) return false;
  const setter = chooseSetters.get(index) ?? setters.get(index);
  if (!setter) return false;
  currentViews.set(index, next);
  setter(next);
  return true;
}
