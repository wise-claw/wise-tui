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

export function wiseMonacoThemeName(dark: boolean): string {
  return dark ? WISE_MONACO_THEME_DARK : WISE_MONACO_THEME_LIGHT;
}

/**
 * 与全窗护眼纸感 / 深炭色板保持一致的 Monaco 主题定义：
 * 切「画布 ↔ 源码」或看 Git Diff 时不闪纯白或冷蓝黑。
 */
export function buildWiseMonacoThemeData(dark: boolean): MonacoThemeDefinition {
  const palette = appThemePalette(dark);
  if (dark) {
    return {
      base: "vs-dark",
      inherit: true,
      rules: [],
      colors: {
        "editor.background": palette.bgContainer,
        "editor.foreground": "#eef0f4",
        "editorGutter.background": "#18191d",
        "editor.lineHighlightBackground": "#23252b",
        "editor.lineHighlightBorder": "#00000000",
        "editorLineNumber.foreground": "#6c7380",
        "editorLineNumber.activeForeground": "#b2b8c4",
        "editor.selectionBackground": "#6c9ef038",
        "editor.inactiveSelectionBackground": "#6c9ef020",
        "editorWidget.background": palette.bgElevated,
        "editorWidget.border": palette.border,
        "editorIndentGuide.background1": "#292c34",
        "editorIndentGuide.activeBackground1": "#404552",
        "scrollbarSlider.background": "#eef0f41f",
        "scrollbarSlider.hoverBackground": "#eef0f433",
        "scrollbarSlider.activeBackground": "#eef0f444",
      },
    };
  }
  return {
    base: "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": palette.bgContainer,
      "editor.foreground": palette.text,
      "editorGutter.background": "#f8f9fa",
      "editor.lineHighlightBackground": "#f5f6f8",
      "editor.lineHighlightBorder": "#00000000",
      "editorLineNumber.foreground": "#9aa2ac",
      "editorLineNumber.activeForeground": "#57606a",
      "editor.selectionBackground": "#2b64c924",
      "editor.inactiveSelectionBackground": "#2b64c912",
      "editorWidget.background": palette.bgElevated,
      "editorWidget.border": palette.border,
      "editorIndentGuide.background1": "#eceef1",
      "editorIndentGuide.activeBackground1": "#d2d6dc",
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

  defineTheme(WISE_MONACO_THEME_LIGHT, buildWiseMonacoThemeData(false));
  defineTheme(WISE_MONACO_THEME_DARK, buildWiseMonacoThemeData(true));
  registeredMonacoInstances.add(monaco);
}
