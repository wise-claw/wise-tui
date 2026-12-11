import type { MenuProps } from "antd";
import { Dropdown, type DropdownProps } from "antd";
import { useCallback, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { isKeyboardMenuClick, withPointerActivateMenuItems, type SidebarMenuKey } from "./menuPointerActivate";

type MenuInfo = Parameters<NonNullable<MenuProps["onClick"]>>[0];

type SidebarMoreMenuDropdownProps = Omit<DropdownProps, "menu" | "rootClassName" | "getPopupContainer"> & {
  items: MenuProps["items"];
  onMenuClick: NonNullable<MenuProps["onClick"]>;
  children: ReactElement;
};

/** 侧栏工作区/仓库「更多」菜单：挂 body、独立滚动、阻断 wheel 穿透侧栏列表。 */
export function SidebarMoreMenuDropdown({
  items,
  onMenuClick,
  children,
  open: controlledOpen,
  onOpenChange,
  ...dropdownProps
}: SidebarMoreMenuDropdownProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const handleOpenChange = useCallback(
    (nextOpen: boolean, info?: { source: "trigger" | "menu" }) => {
      if (!isControlled) setUncontrolledOpen(nextOpen);
      onOpenChange?.(nextOpen, info ?? { source: "menu" });
    },
    [isControlled, onOpenChange],
  );
  const activate = useCallback((key: SidebarMenuKey) => {
    onMenuClick({ key } as MenuInfo);
    handleOpenChange(false, { source: "menu" });
  }, [onMenuClick, handleOpenChange]);
  const pointerItems = useMemo(
    () => withPointerActivateMenuItems(items, activate),
    [items, activate],
  );
  const menu = useMemo(
    (): MenuProps => ({
      className: "app-sidebar-more-menu-inner",
      items: pointerItems,
      onClick: (info) => {
        info.domEvent.stopPropagation();
        if (!isKeyboardMenuClick(info.domEvent)) return;
        onMenuClick(info);
        handleOpenChange(false, { source: "menu" });
      },
    }),
    [pointerItems, onMenuClick, handleOpenChange],
  );

  const dropdownRender = useCallback((originNode: ReactNode) => {
    return (
      <div
        className="app-sidebar-more-menu-scroll-shell"
        onWheel={(event) => {
          event.stopPropagation();
        }}
      >
        {originNode}
      </div>
    );
  }, []);

  return (
    <Dropdown
      {...dropdownProps}
      rootClassName="app-sidebar-more-menu-dropdown"
      getPopupContainer={() => document.body}
      popupRender={dropdownRender}
      menu={menu}
      open={open}
      onOpenChange={handleOpenChange}
    >
      {children}
    </Dropdown>
  );
}
