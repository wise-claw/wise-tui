import type { MenuProps } from "antd";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";

type MenuItems = NonNullable<MenuProps["items"]>;
type MenuItem = MenuItems[number];
export type SidebarMenuKey = string | number | bigint;

/**
 * 侧栏「更多」菜单里的按钮在 Composer 持有焦点时，首次 click 常被失焦/重渲吞掉，
 * 需要点两次才生效（与行激活曾经的问题一致）。这里把动作提前到 pointerdown 触发。
 *
 * 用一个透明覆盖层接住整项的 pointerdown（图标和文字都在覆盖范围内），
 * 再让 antd Menu 的 onClick 仅服务键盘激活，避免鼠标一次点击执行两次。
 */
export function withPointerActivateMenuItems(
  items: MenuProps["items"],
  onActivate: (key: SidebarMenuKey) => void,
): MenuProps["items"] {
  if (!items) return items;
  const decorate = (item: MenuItem): MenuItem => {
    if (!item || item.type === "divider") return item;
    const source = item as unknown as Record<string, unknown>;
    if (Array.isArray(source.children)) {
      return {
        ...item,
        children: (source.children as MenuItems).map(decorate),
      } as MenuItem;
    }
    if (source.key == null || source.label == null) return item;
    const key = source.key as SidebarMenuKey;
    return {
      ...item,
      className: [source.className, "app-sidebar-menu-pointer-item"].filter(Boolean).join(" "),
      label: (
        <>
          <span
            className="app-sidebar-menu-pointer-hit"
            aria-hidden="true"
            onPointerDown={(event: ReactPointerEvent<HTMLSpanElement>) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.stopPropagation();
              onActivate(key);
            }}
          />
          {source.label as ReactNode}
        </>
      ),
    } as MenuItem;
  };
  return items.map(decorate);
}

/** 鼠标 click 已由 pointerdown 执行；键盘触发的 Menu click 没有有效 detail，留给 onClick 兜底。 */
export function isKeyboardMenuClick(domEvent: { detail?: number }): boolean {
  return !domEvent?.detail || domEvent.detail === 0;
}
