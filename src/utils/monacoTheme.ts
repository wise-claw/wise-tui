import { WISE_THEME_SKINS, type WiseThemeSkin } from "../constants/appTheme";
import { appThemePalette } from "../constants/appThemeTokens";

export const WISE_MONACO_THEME_LIGHT = "wise-light";
export const WISE_MONACO_THEME_DARK = "wise-dark";

export interface MonacoThemeDefinition {
  base: "vs" | "vs-dark";
  inherit: true;
  rules: Array<{ token: string; foreground?: string; fontStyle?: string }>;
  colors: Record<string, string>;
}

interface MonacoThemeRegistrar {
  editor?: {
    defineTheme?: (themeName: string, themeData: MonacoThemeDefinition) => void;
  };
}

const registeredMonacoInstances = new WeakSet<object>();

export function wiseMonacoThemeName(dark: boolean, skin: WiseThemeSkin = "default"): string {
  const base = dark ? WISE_MONACO_THEME_DARK : WISE_MONACO_THEME_LIGHT;
  return skin === "default" ? base : `${base}-${skin}`;
}

/**
 * 与全窗护眼纸感 / 深炭色板及春夏秋冬电影皮肤保持一致的 Monaco 主题定义：
 * 切「画布 ↔ 源码」或看 Git Diff 时不闪纯白或冷蓝黑。
 */
export function buildWiseMonacoThemeData(
  dark: boolean,
  skin: WiseThemeSkin = "default",
): MonacoThemeDefinition {
  const palette = appThemePalette(dark, skin);
  if (dark) {
    return {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "tag.sfc.vue", foreground: "569cd6", fontStyle: "bold" },
        { token: "type.identifier.tag.vue", foreground: "4ec9b0" },
        { token: "keyword.directive.vue", foreground: "c586c0" },
        { token: "keyword.directive.event.vue", foreground: "dcdcaa" },
        { token: "keyword.directive.bind.vue", foreground: "9cdcfe" },
        { token: "keyword.directive.slot.vue", foreground: "c586c0" },
        { token: "delimiter.mustache.vue", foreground: "ffd700" },
      ],
      colors: {
        "editor.background": palette.bgContainer,
        "editor.foreground": "#eef0f4",
        "editorGutter.background": skin === "default" ? "#18191d" : palette.siderBg,
        "editor.lineHighlightBackground": skin === "default" ? "#23252b" : palette.bgElevated,
        "editor.lineHighlightBorder": "#00000000",
        "editorLineNumber.foreground": "#6c7380",
        "editorLineNumber.activeForeground": "#b2b8c4",
        "editor.selectionBackground": `${palette.primary}38`,
        "editor.inactiveSelectionBackground": `${palette.primary}20`,
        "editorWidget.background": palette.bgElevated,
        "editorWidget.border": palette.border,
        "editorIndentGuide.background1": palette.borderSecondary,
        "editorIndentGuide.activeBackground1": palette.border,
        "scrollbarSlider.background": "#eef0f41f",
        "scrollbarSlider.hoverBackground": "#eef0f433",
        "scrollbarSlider.activeBackground": "#eef0f444",
      },
    };
  }
  return {
    base: "vs",
    inherit: true,
    rules: [
      { token: "tag.sfc.vue", foreground: "005cc5", fontStyle: "bold" },
      { token: "type.identifier.tag.vue", foreground: "136f63", fontStyle: "bold" },
      { token: "keyword.directive.vue", foreground: "8b3dff" },
      { token: "keyword.directive.event.vue", foreground: "9a4b00" },
      { token: "keyword.directive.bind.vue", foreground: "0b5394" },
      { token: "keyword.directive.slot.vue", foreground: "7c3aed" },
      { token: "delimiter.mustache.vue", foreground: "b45309", fontStyle: "bold" },
    ],
    colors: {
      "editor.background": palette.bgContainer,
      "editor.foreground": palette.text,
      "editorGutter.background": skin === "default" ? "#f8f9fa" : palette.bgLayout,
      "editor.lineHighlightBackground": skin === "default" ? "#f5f6f8" : palette.bgLayout,
      "editor.lineHighlightBorder": "#00000000",
      "editorLineNumber.foreground": "#9aa2ac",
      "editorLineNumber.activeForeground": "#57606a",
      "editor.selectionBackground": `${palette.primary}24`,
      "editor.inactiveSelectionBackground": `${palette.primary}12`,
      "editorWidget.background": palette.bgElevated,
      "editorWidget.border": palette.border,
      "editorIndentGuide.background1": palette.borderSecondary,
      "editorIndentGuide.activeBackground1": palette.border,
      "scrollbarSlider.background": "#1f23281c",
      "scrollbarSlider.hoverBackground": "#1f232830",
      "scrollbarSlider.activeBackground": "#1f232842",
    },
  };
}

export function ensureWiseMonacoThemes(monaco: unknown): void {
  if (!monaco || typeof monaco !== "object") return;
  if (registeredMonacoInstances.has(monaco)) return;
  const defineTheme = (monaco as MonacoThemeRegistrar).editor?.defineTheme;
  if (typeof defineTheme !== "function") return;

  for (const skin of WISE_THEME_SKINS) {
    defineTheme(wiseMonacoThemeName(false, skin), buildWiseMonacoThemeData(false, skin));
    defineTheme(wiseMonacoThemeName(true, skin), buildWiseMonacoThemeData(true, skin));
  }
  registeredMonacoInstances.add(monaco);
}
