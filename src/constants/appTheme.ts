/**
 * 应用外观（浅色 / 深色 / 跟随系统）的纯常量与解析helpers。
 *
 * 只负责「模式 → 是否深色」的解析和 localStorage 读写；订阅与副作用在
 * `src/stores/appThemeStore.ts`，AntD token 生成在 `appThemeTokens.ts`。
 */

export type WiseThemeMode = "light" | "dark" | "system";

export const WISE_THEME_MODES: readonly WiseThemeMode[] = ["light", "dark", "system"] as const;

export const WISE_THEME_MODE_STORAGE_KEY = "wise.appearance.themeMode.v1";

/**
 * 挂在 `<html>` 上，供 CSS 侧 `:root[data-wise-theme="dark"]` 覆盖自定义变量。
 * AntD 自身的 `--ant-color-*` 由 ConfigProvider algorithm 注入，不走这个属性。
 */
export const WISE_THEME_DOM_ATTRIBUTE = "data-wise-theme";

export type WiseThemeSkin = "default" | "spring" | "summer" | "autumn" | "winter";

export const WISE_THEME_SKINS: readonly WiseThemeSkin[] = [
  "default",
  "spring",
  "summer",
  "autumn",
  "winter",
] as const;

export const WISE_THEME_SKIN_STORAGE_KEY = "wise.appearance.themeSkin.v1";

/** 挂在 `<html>` 上，供 CSS 侧 `:root[data-wise-skin="spring|summer|autumn|winter"]` 注入电影氛围令牌。 */
export const WISE_THEME_SKIN_DOM_ATTRIBUTE = "data-wise-skin";

export interface WiseThemeSkinMeta {
  readonly id: WiseThemeSkin;
  readonly label: string;
  readonly shortLabel: string;
  readonly filmStock: string;
  readonly description: string;
  readonly swatches: readonly [string, string, string];
  readonly darkSwatches: readonly [string, string, string];
}

export const WISE_THEME_SKIN_META: Readonly<Record<WiseThemeSkin, WiseThemeSkinMeta>> = {
  default: {
    id: "default",
    label: "默认 · 极简中性",
    shortLabel: "默认",
    filmStock: "标准中性",
    description: "干净通透的默认工作台配色，明快皇家蓝焦点与中性灰阶。",
    swatches: ["#f6f7f9", "#2f5ef5", "#111827"],
    darkSwatches: ["#15181f", "#6c92ff", "#222630"],
  },
  spring: {
    id: "spring",
    label: "春 · 樱雾胶片",
    shortLabel: "春 · 樱雾",
    filmStock: "Kodak Portra 400",
    description: "暖宣纸微粉底色与暮樱玫瑰主色，糅合嫩苔青微光，呈现日系胶片柔雾呼吸感。",
    swatches: ["#f8eff1", "#c25175", "#5a8a78"],
    darkSwatches: ["#1c161b", "#e888a6", "#6fb09a"],
  },
  summer: {
    id: "summer",
    label: "夏 · 盛夏海盐",
    shortLabel: "夏 · 海盐",
    filmStock: "Fuji Superia 400",
    description: "清透海盐青白与盛夏钴青高光，点缀柑橘暖光，还原海街夏日的通透电影空气感。",
    swatches: ["#ebf4f6", "#0e7c8c", "#df7a3a"],
    darkSwatches: ["#111c23", "#3cc8d8", "#f09958"],
  },
  autumn: {
    id: "autumn",
    label: "秋 · 琥珀黄昏",
    shortLabel: "秋 · 琥珀",
    filmStock: "Kodak Gold 200",
    description: "温润羊皮纸与焦糖琥珀光影，融合红茶赭石与深焙墨色，勾勒午后斜阳的胶片温度。",
    swatches: ["#f4ece0", "#b85d19", "#9b3f2d"],
    darkSwatches: ["#1d1712", "#e59a46", "#c9684e"],
  },
  winter: {
    id: "winter",
    label: "冬 · 雪夜蓝调",
    shortLabel: "冬 · 雪夜",
    filmStock: "CineStill 800T",
    description: "初雪霜蓝与冷杉钢蓝主调，收束清冽冰川银灰与微光钨丝轮廓，静谧克制的电影夜色。",
    swatches: ["#eaf0f7", "#345995", "#5d82a8"],
    darkSwatches: ["#111824", "#7caae8", "#93b8d9"],
  },
};

export const WISE_THEME_SKIN_LABELS: Readonly<Record<WiseThemeSkin, string>> = {
  default: WISE_THEME_SKIN_META.default.label,
  spring: WISE_THEME_SKIN_META.spring.label,
  summer: WISE_THEME_SKIN_META.summer.label,
  autumn: WISE_THEME_SKIN_META.autumn.label,
  winter: WISE_THEME_SKIN_META.winter.label,
};

export const WISE_THEME_MODE_LABELS: Readonly<Record<WiseThemeMode, string>> = {
  light: "浅色",
  dark: "深色",
  system: "跟随系统",
};

export function isWiseThemeMode(value: unknown): value is WiseThemeMode {
  return value === "light" || value === "dark" || value === "system";
}

export function isWiseThemeSkin(value: unknown): value is WiseThemeSkin {
  return (
    value === "default" ||
    value === "spring" ||
    value === "summer" ||
    value === "autumn" ||
    value === "winter"
  );
}

/** 未知/损坏的持久化值回落到跟随系统，而不是硬钉浅色。 */
export function parseWiseThemeMode(raw: unknown): WiseThemeMode {
  return isWiseThemeMode(raw) ? raw : "system";
}

/** 未知/损坏的皮肤持久化值回落到默认。 */
export function parseWiseThemeSkin(raw: unknown): WiseThemeSkin {
  return isWiseThemeSkin(raw) ? raw : "default";
}

export function resolveThemeDark(mode: WiseThemeMode, systemPrefersDark: boolean): boolean {
  if (mode === "dark") return true;
  if (mode === "light") return false;
  return systemPrefersDark;
}

/** 「切换」语义：跟随系统时按当前实际呈现取反，落到显式模式。 */
export function nextThemeModeOnToggle(mode: WiseThemeMode, systemPrefersDark: boolean): WiseThemeMode {
  return resolveThemeDark(mode, systemPrefersDark) ? "light" : "dark";
}

export function readThemeModeFromStorage(): WiseThemeMode {
  if (typeof window === "undefined") return "system";
  try {
    return parseWiseThemeMode(window.localStorage.getItem(WISE_THEME_MODE_STORAGE_KEY));
  } catch {
    return "system";
  }
}

export function writeThemeModeToStorage(mode: WiseThemeMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(WISE_THEME_MODE_STORAGE_KEY, mode);
  } catch {
    /* ignore quota / private mode */
  }
}

export function readThemeSkinFromStorage(): WiseThemeSkin {
  if (typeof window === "undefined") return "default";
  try {
    return parseWiseThemeSkin(window.localStorage.getItem(WISE_THEME_SKIN_STORAGE_KEY));
  } catch {
    return "default";
  }
}

export function writeThemeSkinToStorage(skin: WiseThemeSkin): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(WISE_THEME_SKIN_STORAGE_KEY, skin);
  } catch {
    /* ignore quota / private mode */
  }
}

export function readSystemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}
