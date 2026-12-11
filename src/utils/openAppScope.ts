import { createElement, type ReactNode } from "react";
import { CodeOutlined, GlobalOutlined } from "@ant-design/icons";
import type { MenuProps } from "antd";
import { DEFAULT_OPEN_APP_ID, DEFAULT_OPEN_APP_TARGETS } from "../components/OpenAppMenu/constants";
import { getKnownOpenAppIcon } from "../components/OpenAppMenu/openAppIcons";
import { isTerminalOpenAppId } from "../services/macosTerminal";
import { getOpenAppPreferenceSync } from "../services/openAppPreference";
import type { OpenAppTarget } from "../types";

/** 仅保留 IDE 目标（排除文件管理器与外部终端）。 */
export function getIdeOpenAppTargets(
  openTargets: readonly OpenAppTarget[] = DEFAULT_OPEN_APP_TARGETS,
): OpenAppTarget[] {
  return openTargets.filter((target) => target.kind !== "finder" && !isTerminalOpenAppId(target.id));
}

/** 解析作用域覆盖后的有效 openApp id（null/空 = 跟随全局）。 */
export function resolveEffectiveOpenAppId(scopeOpenAppId?: string | null): string {
  const scoped = scopeOpenAppId?.trim();
  if (scoped) return scoped;
  return getOpenAppPreferenceSync().trim() || DEFAULT_OPEN_APP_ID;
}

export function resolveOpenAppTargetById(
  openAppId: string | undefined | null,
  openTargets: readonly OpenAppTarget[] = DEFAULT_OPEN_APP_TARGETS,
): OpenAppTarget | null {
  const effectiveId = resolveEffectiveOpenAppId(openAppId);
  return openTargets.find((item) => item.id === effectiveId) ?? openTargets[0] ?? null;
}

export function repositoryEditorOpenMenuLabel(scopeOpenAppId?: string | null): string {
  const target = resolveOpenAppTargetById(scopeOpenAppId);
  return target ? `在 ${target.label} 中打开` : "编辑器打开";
}

export const OPEN_APP_MENU_KEY_PREFIX = "open-app-";
export const OPEN_APP_MENU_KEY_DEFAULT = "open-app-default";
export const GLOBAL_OPEN_APP_MENU_KEY_PREFIX = "global-open-app-";

/** 解析「配置打开方式」子菜单 key；`default` 表示清除覆盖。 */
export function parseOpenAppConfigureMenuKey(key: string): string | null | undefined {
  if (key === OPEN_APP_MENU_KEY_DEFAULT) return null;
  if (!key.startsWith(OPEN_APP_MENU_KEY_PREFIX)) return undefined;
  const id = key.slice(OPEN_APP_MENU_KEY_PREFIX.length).trim();
  return id || null;
}

/** 解析「设为全局默认 IDE」子菜单 key。 */
export function parseGlobalOpenAppMenuKey(key: string): string | undefined {
  if (!key.startsWith(GLOBAL_OPEN_APP_MENU_KEY_PREFIX)) return undefined;
  const id = key.slice(GLOBAL_OPEN_APP_MENU_KEY_PREFIX.length).trim();
  return id || undefined;
}

function createOpenAppMenuIcon(targetId: string): ReactNode {
  const iconSrc = getKnownOpenAppIcon(targetId);
  return iconSrc
    ? createElement("img", {
        src: iconSrc,
        alt: "",
        "aria-hidden": true,
        style: { width: 12, height: 12, objectFit: "contain", verticalAlign: "middle" },
      })
    : createElement(CodeOutlined, { style: { fontSize: 12 } });
}

export function buildOpenAppConfigureMenuChildren(
  scopeOpenAppId?: string | null,
  openTargets: readonly OpenAppTarget[] = DEFAULT_OPEN_APP_TARGETS,
): Array<{ key: string; label: string; icon: ReactNode }> {
  const scoped = scopeOpenAppId?.trim() || null;
  const globalId = getOpenAppPreferenceSync().trim() || DEFAULT_OPEN_APP_ID;
  const followGlobalSelected = !scoped;
  const children: Array<{ key: string; label: string; icon: ReactNode }> = [
    {
      key: OPEN_APP_MENU_KEY_DEFAULT,
      label: followGlobalSelected ? "✓ 跟随全局默认" : "跟随全局默认",
      icon: createElement(GlobalOutlined, { style: { fontSize: 12 } }),
    },
  ];
  for (const target of openTargets) {
    const selected = scoped ? scoped === target.id : target.id === globalId;
    children.push({
      key: `${OPEN_APP_MENU_KEY_PREFIX}${target.id}`,
      label: selected ? `✓ ${target.label}` : target.label,
      icon: createOpenAppMenuIcon(target.id),
    });
  }
  return children;
}

/** 构建 IDE 图标右键切换菜单项（支持单仓覆盖、跟随全局、以及修改全局默认 IDE）。 */
export function buildEditorContextMenuItems(
  scopeOpenAppId?: string | null,
  options?: {
    openTargets?: readonly OpenAppTarget[];
    includeGlobalDefault?: boolean;
  },
): NonNullable<MenuProps["items"]> {
  const ideTargets = getIdeOpenAppTargets(options?.openTargets);
  const scoped = scopeOpenAppId?.trim() || null;
  const globalId = getOpenAppPreferenceSync().trim() || DEFAULT_OPEN_APP_ID;
  const globalTarget = resolveOpenAppTargetById(null, options?.openTargets);
  const followGlobalBase = globalTarget ? `跟随全局默认（${globalTarget.label}）` : "跟随全局默认";
  const items: NonNullable<MenuProps["items"]> = [
    {
      key: OPEN_APP_MENU_KEY_DEFAULT,
      label: !scoped ? `✓ ${followGlobalBase}` : followGlobalBase,
      icon: createElement(GlobalOutlined, { style: { fontSize: 12 } }),
    },
    { type: "divider" },
    ...ideTargets.map((target) => {
      const selected = scoped ? scoped === target.id : target.id === globalId;
      return {
        key: `${OPEN_APP_MENU_KEY_PREFIX}${target.id}`,
        label: selected ? `✓ ${target.label}` : target.label,
        icon: createOpenAppMenuIcon(target.id),
      };
    }),
  ];

  if (options?.includeGlobalDefault !== false && ideTargets.length > 0) {
    items.push(
      { type: "divider" },
      {
        key: "global-open-app-submenu",
        label: "设为全局默认 IDE",
        popupClassName: "app-sidebar-more-menu-submenu",
        children: ideTargets.map((target) => ({
          key: `${GLOBAL_OPEN_APP_MENU_KEY_PREFIX}${target.id}`,
          label: target.id === globalId ? `✓ ${target.label}` : target.label,
          icon: createOpenAppMenuIcon(target.id),
        })),
      },
    );
  }

  return items;
}
