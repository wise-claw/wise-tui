/** 拖动模块上边界：向上移动增加高度，并限制在可用空间内。 */
export function resizeSidebarSectionHeight(startHeight: number, deltaY: number, availableHeight: number): number {
  const maximum = Math.max(52, availableHeight);
  return Math.round(Math.min(maximum, Math.max(52, startHeight - deltaY)));
}
